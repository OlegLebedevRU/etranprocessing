"""Terminal subscriptions. Session durations never affect entitlement or price."""

import calendar
from datetime import UTC, datetime, timedelta
from typing import Literal

from etranprocessing_access import subscription_allowed, subscription_state
from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.models import Org, Terminal
from app.models_l4desk import L4DeskAuditEvent, L4DeskTenantProfile, L4DeskTerminal
from app.services.resource_time import resolve_timezone

PILOT_DEVICE_LIMIT = 10


async def pilot_enabled(db: AsyncSession, tenant_id: int) -> bool:
    # Explicit product ownership only. A technical profile can also exist in Classic.
    return (
        settings.l4desk_pilot_enabled
        and getattr(await db.get(Org, tenant_id), "site_mode", None) == "l4desk"
    )


class TerminalSubscription(BaseModel):
    terminal_id: int
    device_id: int | None = None
    name: str
    state: Literal[
        "free",
        "active",
        "grace",
        "unpaid",
        "expired",
        "payments_disabled",
        "admin_disabled",
        "deleted",
    ]
    allowed: bool
    paid_until: datetime | None = None
    grace_until: datetime | None = None
    reason: str
    action: str | None = None
    is_free: bool = False
    user_disabled: bool = False


def add_months(at: datetime, months: int, timezone: str) -> datetime:
    if months not in (1, 3, 6, 12):
        raise ValueError("Choose 1, 3, 6 or 12 months")
    local = at.astimezone(resolve_timezone(timezone))
    year, month = divmod(local.year * 12 + local.month - 1 + months, 12)
    return local.replace(
        year=year,
        month=month + 1,
        day=min(local.day, calendar.monthrange(year, month + 1)[1]),
    ).astimezone(UTC)


def subscription_status(
    terminal: L4DeskTerminal,
    runtime: Terminal,
    *,
    free_id: int | None,
    timezone: str,
    enabled: bool,
    now: datetime | None = None,
    terms: dict | None = None,
    pilot: bool = False,
) -> TerminalSubscription:
    at = now or datetime.now(UTC)
    paid = terminal.paid_until
    if paid is not None and paid.tzinfo is None:
        paid = paid.replace(tzinfo=UTC)
    grace = (
        (paid.astimezone(resolve_timezone(timezone)) + timedelta(days=3)).astimezone(
            UTC
        )
        if paid
        else None
    )
    is_free = terminal.terminal_id == free_id
    if paid and terms and terms.get("paid_until") == paid.isoformat():
        grace = datetime.fromisoformat(terms["grace_until"])
    state = subscription_state(
        deleted=terminal.deleted_at is not None,
        admin_active=runtime.is_active,
        is_free=is_free,
        payments_enabled=enabled,
        paid_until=paid,
        grace_until=grace,
        now=at,
    )
    reason, action = {
        "deleted": ("Терминал удалён", None),
        "admin_disabled": (
            "Отключён администратором. Оплата не отменяет отключение.",
            None,
        ),
        "free": ("Бесплатно, без ограничения времени", None),
        "payments_disabled": ("Платные подключения пока недоступны", None),
        "unpaid": ("Требуется подписка", "Подключить"),
        "active": ("Подписка оплачена", "Продлить"),
        "grace": ("Продлите подписку, чтобы сохранить доступ", "Продлить"),
        "expired": ("Подписка закончилась", "Восстановить доступ"),
    }[state]
    user_disabled = terminal.user_disabled_at is not None
    allowed = subscription_allowed(state) and not user_disabled
    if pilot and state not in ("admin_disabled", "deleted"):
        allowed = not user_disabled
        reason = "Пилот L4Desk · подключение бесплатно"
        action = None
    if user_disabled:
        reason = "Отключён от L4Desk. Новые использования запрещены; оплаченный срок продолжает истекать."
    return TerminalSubscription(
        terminal_id=terminal.terminal_id,
        device_id=runtime.device_id,
        name=runtime.note or runtime.sn,
        state=state,
        allowed=allowed,
        paid_until=paid,
        grace_until=grace,
        reason=reason,
        action=action,
        is_free=is_free,
        user_disabled=user_disabled,
    )


async def lock_tenant(db: AsyncSession, tenant_id: int) -> None:
    if (
        await db.scalar(
            select(Org.org_id).where(Org.org_id == tenant_id).with_for_update()
        )
        is None
    ):
        raise HTTPException(404, "Организация не найдена")


async def subscription_context(
    db: AsyncSession, tenant_id: int
) -> tuple[L4DeskTenantProfile | None, int | None]:
    profile = await db.get(L4DeskTenantProfile, tenant_id)
    if profile is None:
        return None, None
    stmt = (
        select(L4DeskTerminal.terminal_id)
        .where(
            L4DeskTerminal.tenant_id == tenant_id,
            L4DeskTerminal.deleted_at.is_(None),
        )
        .order_by(L4DeskTerminal.ordinal)
        .limit(1)
    )
    if settings.product_scope_split_enabled:
        stmt = stmt.join(
            Terminal, Terminal.id == L4DeskTerminal.runtime_terminal_id
        ).where(
            Terminal.org_id == tenant_id,
            Terminal.l4desk_subscription_enabled.is_(True),
        )
    free_id = await db.scalar(stmt)
    return profile, free_id


async def list_subscriptions(
    db: AsyncSession, tenant_id: int, *, include_deleted: bool = False
) -> list[TerminalSubscription]:
    profile, free_id = await subscription_context(db, tenant_id)
    if profile is None:
        raise HTTPException(403, "Подписки доступны организациям L4Desk")
    stmt = (
        select(L4DeskTerminal, Terminal)
        .join(Terminal, Terminal.id == L4DeskTerminal.runtime_terminal_id)
        .where(L4DeskTerminal.tenant_id == tenant_id)
        .order_by(L4DeskTerminal.ordinal)
    )
    if not include_deleted:
        stmt = stmt.where(L4DeskTerminal.deleted_at.is_(None))
    if settings.product_scope_split_enabled:
        stmt = stmt.where(
            Terminal.org_id == tenant_id,
            Terminal.l4desk_subscription_enabled.is_(True),
        )
    rows = (await db.execute(stmt)).all()
    terms = await subscription_terms(db, tenant_id)
    pilot = await pilot_enabled(db, tenant_id)
    return [
        subscription_status(
            t,
            r,
            free_id=free_id,
            timezone=profile.timezone,
            enabled=settings.is_yookassa_enabled,
            terms=terms.get(t.terminal_id),
            pilot=pilot,
        )
        for t, r in rows
    ]


async def check_terminal(
    db: AsyncSession, tenant_id: int, runtime: Terminal
) -> TerminalSubscription | None:
    if runtime.org_id != tenant_id:
        raise HTTPException(403, "Терминал принадлежит другой организации")
    if settings.product_scope_split_enabled and not runtime.l4desk_subscription_enabled:
        return None
    profile, free_id = await subscription_context(db, tenant_id)
    if profile is None:
        if settings.product_scope_split_enabled:
            raise HTTPException(403, "Не настроен профиль подписки терминала L4Desk")
        return (
            None  # Classic technical session records do not opt a tenant into billing.
        )
    terminal = await db.scalar(
        select(L4DeskTerminal).where(
            L4DeskTerminal.tenant_id == tenant_id,
            L4DeskTerminal.terminal_id == runtime.id,
        )
    )
    if terminal is None:
        raise HTTPException(403, "Терминал не подключён к организации L4Desk")
    return subscription_status(
        terminal,
        runtime,
        free_id=free_id,
        timezone=profile.timezone,
        enabled=settings.is_yookassa_enabled,
        pilot=await pilot_enabled(db, tenant_id),
        terms=(await subscription_terms(db, tenant_id, terminal.terminal_id)).get(
            terminal.terminal_id
        ),
    )


async def subscription_terms(
    db: AsyncSession, tenant_id: int, terminal_id: int | None = None
) -> dict[int, dict]:
    """Keep the paid period's calendar grace stable when the tenant timezone changes."""
    stmt = (
        select(L4DeskAuditEvent)
        .where(
            L4DeskAuditEvent.tenant_id == tenant_id,
            L4DeskAuditEvent.event_type == "subscription.terms",
        )
        .order_by(L4DeskAuditEvent.id.desc())
    )
    if terminal_id is not None:
        stmt = stmt.where(L4DeskAuditEvent.subject_id == str(terminal_id)).limit(1)
    result = {}
    for event in await db.scalars(stmt):
        result.setdefault(int(event.subject_id), event.details or {})
    return result


def record_terms(
    db: AsyncSession,
    terminal: L4DeskTerminal,
    *,
    timezone: str,
    actor: str,
    operation_id: str,
    reason: str = "",
) -> dict:
    paid = terminal.paid_until
    grace = (
        (paid.astimezone(resolve_timezone(timezone)) + timedelta(days=3)).astimezone(
            UTC
        )
        if paid
        else None
    )
    details = {
        "paid_until": paid.isoformat() if paid else None,
        "grace_until": grace.isoformat() if grace else None,
        "timezone": timezone,
        "reason": reason,
    }
    db.add(
        L4DeskAuditEvent(
            tenant_id=terminal.tenant_id,
            actor=actor,
            event_type="subscription.terms",
            subject_type="terminal",
            subject_id=str(terminal.terminal_id),
            operation_id=operation_id,
            correlation_id=operation_id,
            outcome="applied",
            details=details,
        )
    )
    return details


async def can_create_terminal(
    db: AsyncSession,
    tenant_id: int,
    pilot: bool,
    items: list[TerminalSubscription] | None = None,
) -> bool:
    if pilot:
        # Count pending registrations too, even before a subscription row exists.
        deleted = (
            select(L4DeskTerminal.terminal_id)
            .where(
                L4DeskTerminal.terminal_id == Terminal.id,
                L4DeskTerminal.tenant_id == tenant_id,
                L4DeskTerminal.deleted_at.is_not(None),
            )
            .exists()
        )
        stmt = select(Terminal.id).where(Terminal.org_id == tenant_id, ~deleted)
        if settings.product_scope_split_enabled:
            stmt = stmt.where(Terminal.l4desk_subscription_enabled.is_(True))
        return await db.scalar(stmt.offset(PILOT_DEVICE_LIMIT - 1).limit(1)) is None
    if items is None:
        items = await list_subscriptions(db, tenant_id)
    return len(items) < 3 or any(t.state == "active" and not t.is_free for t in items)


async def check_creation_limit(db: AsyncSession, tenant_id: int) -> None:
    if settings.product_scope_split_enabled:
        from app.services.product_scope import tenant_product

        if await tenant_product(db, tenant_id) == "classic":
            return
    pilot = await pilot_enabled(db, tenant_id)
    if not pilot and await db.get(L4DeskTenantProfile, tenant_id) is None:
        return
    await lock_tenant(db, tenant_id)
    if not await can_create_terminal(db, tenant_id, pilot):
        raise HTTPException(
            409,
            detail={
                "code": "pilot_device_limit" if pilot else "terminal_limit_reached",
                "message": f"В пилоте можно подключить до {PILOT_DEVICE_LIMIT} ПК. Удалите ненужный ПК, чтобы освободить место."
                if pilot
                else "Без активной подписки можно создать три терминала: один бесплатный и два для подготовки.",
            },
        )
