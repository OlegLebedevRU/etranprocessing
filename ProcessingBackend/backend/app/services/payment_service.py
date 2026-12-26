"""Payment flow service - handles business logic for payment processing."""

import base64
import hashlib
from datetime import UTC, datetime, tzinfo

from sqlalchemy import and_, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    BalanceTerminalTsp,
    Group,
    MenuVariant,
    MenuVariantSnapshot,
    Org,
    Payment,
    PaymentParam,
    ServiceMenu,
    Terminal,
    TerminalMenuBinding,
    Tsp,
    TspParameterCode,
)
from app.utils.timezone import get_local_int_day, resolve_tz


class PaymentService:
    """Service for handling payment flow operations."""

    def __init__(self, db: AsyncSession):
        self.db = db

    async def get_tsp_by_code(self, tsp_code: int) -> Tsp | None:
        """Get TSP by tsp_code."""
        result = await self.db.execute(select(Tsp).where(Tsp.tsp_code == tsp_code))
        return result.scalar_one_or_none()

    async def get_prototypenumber_by_tsp_code(self, tsp_code: int) -> int:
        """Get prototypenumber from services table by tsp_code. Default 99000 if not found."""
        result = await self.db.execute(
            select(ServiceMenu.protypenumber)
            .where(ServiceMenu.tsp_code == tsp_code)
            .limit(1)
        )
        row = result.scalar_one_or_none()
        return row if row is not None else 99000

    async def get_param_id(
        self, prototypenumber: int, parameter_code: int
    ) -> int | None:
        """Get param_id from tsp_parameter_codes by prototypenumber and parameter_code."""
        result = await self.db.execute(
            select(TspParameterCode.param_id).where(
                and_(
                    TspParameterCode.prototypenumber == prototypenumber,
                    TspParameterCode.parameter_code == parameter_code,
                )
            )
        )
        return result.scalar_one_or_none()

    async def create_param_code(self, prototypenumber: int, parameter_code: int) -> int:
        """Create new parameter code if not exists (like legacy AModule_AddPaymentParam)."""
        param = TspParameterCode(
            prototypenumber=prototypenumber,
            parameter_code=parameter_code,
            code_description=f"Рекв{parameter_code}",
        )
        self.db.add(param)
        await self.db.flush()
        return param.param_id

    async def get_payment_by_ext_id(self, paym_ext_id: str) -> Payment | None:
        """Get existing payment by external ID (for idempotency)."""
        result = await self.db.execute(
            select(Payment).where(Payment.paym_ext_id == paym_ext_id)
        )
        return result.scalar_one_or_none()

    async def get_effective_timezone(self, terminal: Terminal) -> tzinfo:
        """Resolve terminal-local diagnostic timezone: terminal.timezone -> org.timezone -> default.

        This is a diagnostic/display context only (e.g. interpreting terminal wall-clock
        fields). It MUST NOT be used for TSP accounting/business-day calculations - use
        `get_org_accounting_timezone` for that.
        """
        if terminal.timezone:
            return resolve_tz(terminal.timezone)
        return await self.get_org_accounting_timezone(terminal.org_id)

    async def get_org_accounting_timezone(self, org_id: int | None) -> tzinfo:
        """Resolve the org's accounting timezone: Org.timezone -> default (Europe/Moscow).

        This is the single source of truth for TSP accounting/business-day calculations.
        Terminal.timezone MUST NOT override it (no terminal override in accounting path).
        """
        if org_id:
            result = await self.db.execute(
                select(Org.timezone).where(Org.org_id == org_id)
            )
            org_tz = result.scalar_one_or_none()
            if org_tz:
                return resolve_tz(org_tz)
        return resolve_tz("Europe/Moscow")

    async def create_snapshot_for_variant(
        self, variant_id: int, version: int
    ) -> MenuVariantSnapshot | None:
        """Create and persist a snapshot for a given variant and version."""
        variant = await self.db.get(MenuVariant, variant_id)
        if not variant:
            return None

        groups_result = await self.db.execute(
            select(Group)
            .where(Group.menu_variant_id == variant.id)
            .order_by(Group.number)
        )
        groups_list = groups_result.scalars().all()

        group_ids = [g.id for g in groups_list]
        services_list = []
        if group_ids:
            services_result = await self.db.execute(
                select(ServiceMenu)
                .where(ServiceMenu.group_id.in_(group_ids))
                .order_by(ServiceMenu.tsp_code)
            )
            services_list = services_result.scalars().all()

        groups_by_parent: dict[int | None, list[Group]] = {}
        for g in groups_list:
            groups_by_parent.setdefault(g.parent_id, []).append(g)

        services_by_group: dict[int, list[ServiceMenu]] = {}
        for s in services_list:
            services_by_group.setdefault(s.group_id, []).append(s)

        def build_tree(parent_id: int | None):
            items = []
            for g in sorted(
                groups_by_parent.get(parent_id, []), key=lambda x: x.number
            ):
                node: dict[str, object] = {"name": g.name}
                child_items = build_tree(g.id)
                for s in sorted(
                    services_by_group.get(g.id, []), key=lambda x: x.tsp_code
                ):
                    svc = {
                        "name": s.name,
                        "code": s.tsp_code,
                        "prototypeid": s.protypenumber,
                    }
                    if s.printname:
                        svc["printname"] = s.printname
                    if s.price:
                        svc["price"] = str(s.price)
                    child_items.append(svc)
                node["items"] = child_items if child_items else []
                items.append(node)
            return items

        menu_data = {"name": "root", "items": build_tree(None)}

        snapshot = MenuVariantSnapshot(
            menu_variant_id=variant.id,
            version=version,
            snapshot_data={
                "menu_variant_id": variant.id,
                "version": version,
                "tree": menu_data,
                "services_by_tsp": {
                    str(s.tsp_code): {
                        "name": s.name,
                        "printname": s.printname,
                        "price": s.price,
                        "protypenumber": s.protypenumber,
                    }
                    for s in services_list
                },
            },
        )
        self.db.add(snapshot)
        await self.db.flush()
        return snapshot

    async def create_payment(
        self,
        terminal: Terminal,
        tsp_code: int,
        amount: int,
        paym_ext_id: str,
        params: dict[int, str],
        pay_type_id: int = 0,
        payment_datetime: datetime | None = None,
    ) -> Payment:
        """
        Create payment with params and update balance.
        Idempotent: if payment with same paym_ext_id exists, return it.

        Args:
            terminal: Terminal object from auth
            tsp_code: TSP code (PaymSubjTp)
            amount: Amount in kopeks
            paym_ext_id: External payment ID from terminal
            params: Dict of {parameter_code: param_value}
            pay_type_id: Payment type (1=cash, 2=card, 3=SBP, 4=combo, ...)
            payment_datetime: Optional specific UTC/aware timestamp for the payment

        Returns:
            Created or existing Payment object
        """
        # The external ID index is not unique. Take the transaction lock BEFORE
        # the separate READ COMMITTED lookup so a racing retry sees the winner.
        await self.db.scalar(
            select(func.pg_advisory_xact_lock(func.hashtextextended(paym_ext_id, 0)))
        )
        existing = await self.get_payment_by_ext_id(paym_ext_id)
        if existing:
            if (
                existing.org_id != terminal.org_id
                or existing.terminal_id != terminal.id
            ):
                raise ValueError("Payment belongs to another terminal identity")
            if (existing.paym_amount, existing.paym_tsp_code, existing.pay_type_id) != (
                amount,
                tsp_code,
                pay_type_id,
            ):
                raise ValueError("Payment details do not match external ID")
            return existing

        # Queued, distinct payments may update the same daily balance. The
        # two-int advisory key space is separate from the external ID above.
        await self.db.scalar(select(func.pg_advisory_xact_lock(0x504159, terminal.id)))

        # Get TSP
        tsp = await self.get_tsp_by_code(tsp_code)
        if not tsp:
            raise ValueError(f"TSP not found for code {tsp_code}")

        # Get prototypenumber for parameter lookup (default 99000)
        prototypenumber = await self.get_prototypenumber_by_tsp_code(tsp_code)

        # Look up terminal's menu binding to get the snapshot A{x}
        binding = await self.db.scalar(
            select(TerminalMenuBinding).where(
                TerminalMenuBinding.device_id == terminal.device_id
            )
        )
        variant = None
        if binding:
            variant = await self.db.get(MenuVariant, binding.menu_variant_id)
        if not variant and terminal.org_id:
            variant = await self.db.scalar(
                select(MenuVariant)
                .where(MenuVariant.org_id == terminal.org_id)
                .order_by(MenuVariant.id)
            )

        menu_version: int | None = None
        if binding and binding.loaded_version is not None:
            menu_version = binding.loaded_version
        elif variant:
            menu_version = variant.version
        else:
            menu_version = 1

        menu_snapshot_id: int | None = None
        if variant and menu_version:
            snap = await self.db.scalar(
                select(MenuVariantSnapshot).where(
                    MenuVariantSnapshot.menu_variant_id == variant.id,
                    MenuVariantSnapshot.version == menu_version,
                )
            )
            if not snap:
                snap = await self.create_snapshot_for_variant(variant.id, menu_version)
            if snap:
                menu_snapshot_id = snap.id

        # Create payment record
        payment = Payment(
            paym_amount=amount,
            paym_ext_id=paym_ext_id,
            paym_tsp_code=tsp_code,
            terminal_id=terminal.id,
            org_id=terminal.org_id,
            paym_state=2,  # Always accepted
            pay_type_id=pay_type_id,
            menu_snapshot_id=menu_snapshot_id,
            menu_version=menu_version,
        )
        if payment_datetime is not None:
            payment.paym_datetime = payment_datetime
        self.db.add(payment)
        await self.db.flush()  # Get paym_id

        # Create payment params
        for param_code, param_value in params.items():
            # Get or create param_id
            param_id = await self.get_param_id(prototypenumber, param_code)
            if not param_id:
                param_id = await self.create_param_code(prototypenumber, param_code)

            payment_param = PaymentParam(
                paym_id=payment.paym_id, param_id=param_id, param_value=param_value
            )
            self.db.add(payment_param)

        # Update balance
        await self._update_balance(
            terminal,
            tsp.tsp_id,
            amount,
            menu_version=menu_version,
            menu_snapshot_id=menu_snapshot_id,
            payment_datetime=payment_datetime,
        )

        # The caller commits payment, balance and gauge together.
        return payment

    async def _update_balance(
        self,
        terminal: Terminal,
        tsp_id: int,
        amount: int,
        menu_version: int | None = None,
        menu_snapshot_id: int | None = None,
        payment_datetime: datetime | None = None,
    ):
        """Update balance_terminal_tsp with upsert pattern using the org accounting timezone.

        Terminal.timezone is intentionally ignored here: TSP accounting day is determined
        exclusively by Org.timezone, never by terminal override.
        """
        tz = await self.get_org_accounting_timezone(terminal.org_id)
        int_day = get_local_int_day(payment_datetime or datetime.now(UTC), tz=tz)

        # Check if record exists
        if menu_version is not None:
            cond = and_(
                BalanceTerminalTsp.int_day == int_day,
                BalanceTerminalTsp.org_id == terminal.org_id,
                BalanceTerminalTsp.terminal_id == terminal.id,
                BalanceTerminalTsp.tsp_id == tsp_id,
                BalanceTerminalTsp.menu_version == menu_version,
            )
        else:
            cond = and_(
                BalanceTerminalTsp.int_day == int_day,
                BalanceTerminalTsp.org_id == terminal.org_id,
                BalanceTerminalTsp.terminal_id == terminal.id,
                BalanceTerminalTsp.tsp_id == tsp_id,
                BalanceTerminalTsp.menu_version.is_(None),
            )

        result = await self.db.execute(select(BalanceTerminalTsp).where(cond))
        balance = result.scalar_one_or_none()

        if balance:
            # Update existing record
            balance.amount += amount
            balance.count += 1
            if menu_snapshot_id is not None and balance.menu_snapshot_id is None:
                balance.menu_snapshot_id = menu_snapshot_id
        else:
            # Create new record
            balance = BalanceTerminalTsp(
                int_day=int_day,
                org_id=terminal.org_id,
                terminal_id=terminal.id,
                tsp_id=tsp_id,
                menu_version=menu_version,
                menu_snapshot_id=menu_snapshot_id,
                amount=amount,
                count=1,
            )
            self.db.add(balance)


def parse_params_string(params_str: str | None) -> dict[int, str]:
    """
    Parse params string from terminal request.

    Format: "1 value1;2 value2;3 value3"
    Returns: {1: "value1", 2: "value2", 3: "value3"}
    """
    params = {}
    if not params_str:
        return params

    for param in params_str.split(";"):
        param = param.strip()
        if not param:
            continue

        # Find separator (space or =)
        sep_idx = min(
            (
                position
                for position in (param.find("="), param.find(" "))
                if position >= 0
            ),
            default=-1,
        )

        if sep_idx > 0:
            key = param[:sep_idx].strip()
            value = param[sep_idx + 1 :].strip()
            try:
                params[int(key)] = value
            except ValueError:
                continue

    return params


def verify_signature(signature: str, sign_key: str, cn: str) -> bool:
    """
    Verify payment signature.

    Algorithm: base64_decode(signature) + sign_key -> MD5 -> compare with CN
    """
    if not signature or signature == "EMPTY":
        return True  # No signature required

    try:
        decoded = base64.b64decode(signature).decode("utf-8")
        to_hash = decoded + sign_key
        md5_hash = hashlib.md5(to_hash.encode("utf-8")).hexdigest().upper()
        return md5_hash == cn.upper()
    except ValueError, UnicodeDecodeError:
        return False
