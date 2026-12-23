"""Soft L4Desk allowance. Session evidence and payments are never modified."""

from datetime import UTC, datetime, timedelta, timezone

from etranprocessing_db.file_manager import FileManagerOperation as Files
from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import case, func, select, union_all
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Org, Terminal, User
from app.models_l4desk import L4DeskAuditEvent
from app.models_l4desk import L4DeskRemoteSession as Remote
from app.services.subscriptions import pilot_enabled

MSK = timezone(timedelta(hours=3))
SECONDS = 30 * 60
EXTEND = "pilot.time_extended"


class Allowance(BaseModel):
    remaining: int
    active: int
    day_ends_in: int
    period: str


def day_start(at: datetime) -> datetime:
    return at.astimezone(MSK).replace(hour=0, minute=0, second=0, microsecond=0)


def usage_statement(uid: int, owner: str, since: datetime, now: datetime):
    # A missing STOP must not keep consuming tomorrow's budget. Use a bounded
    # tail after the latest technical checkpoint or confirmed file renewal.
    remote_end = func.coalesce(
        Remote.closed_at,
        func.to_timestamp(Remote.last_cursor + 300),
    )
    file_end = case(
        (Files.state == "active", Files.updated_at + timedelta(seconds=90)),
        else_=Files.updated_at,
    )
    # The unified API preserves client operation IDs and an exclusive lease.
    # Its indexed audit correlation identifies the source without guessing.
    legacy_screen = (
        select(L4DeskAuditEvent.id)
        .where(
            L4DeskAuditEvent.correlation_id == Remote.correlation_id,
            L4DeskAuditEvent.tenant_id == Remote.tenant_id,
            L4DeskAuditEvent.operation_id == Remote.operation_id,
            L4DeskAuditEvent.event_type == "remote_video_session_started",
            L4DeskAuditEvent.details["mode"].as_string() == "desktop",
        )
        .exists()
    )
    # Only actual PC channels. Technical Classic rows, cameras, file listings,
    # transfers and control scope changes never create additional intervals.
    intervals = union_all(
        select(
            Remote.active_at.label("started"),
            remote_end.label("ended"),
            Remote.closed_at.is_(None).label("live"),
        )
        .join(Org, Org.org_id == Remote.tenant_id)
        .where(
            Org.site_mode == "l4desk",
            Remote.requested_by_user_id == uid,
            (Remote.media_channel == "desktop")
            | (
                (Remote.media_channel == "exclusive")
                & (
                    Remote.operation_id.startswith("op-stream-v2-desktop-")
                    | Remote.operation_id.startswith("op-stream-desktop-")
                    | ((Remote.session_type == "video") & legacy_screen)
                )
            )
            | (
                (Remote.session_type == "console")
                & ~Remote.operation_id.startswith("op-console-journal-")
            ),
            Remote.active_at.is_not(None),
            remote_end > since,
        ),
        select(Files.created_at, file_end, Files.state == "active")
        .join(Org, Org.org_id == Files.tenant_id)
        .where(
            Org.site_mode == "l4desk",
            Files.owner_user_id == owner,
            Files.kind == "session",
            Files.data["applied_expires_at"].astext.is_not(None),
            file_end > since,
        ),
    ).subquery()
    seconds = func.extract(
        "epoch",
        func.least(intervals.c.ended, now) - func.greatest(intervals.c.started, since),
    )
    return select(
        func.coalesce(func.sum(func.greatest(seconds, 0)), 0),
        func.count().filter(intervals.c.live, intervals.c.ended > now),
    )


async def allowance(
    db: AsyncSession, user: dict, *, renew: str | None = None
) -> Allowance:
    uid = int(user.get("user_id") or user.get("id") or 0)
    tenant = int(user.get("org_id") or 0)
    if (
        not uid
        or not tenant
        or user.get("role_id") == 3
        or not await pilot_enabled(db, tenant)
    ):
        raise HTTPException(403, "Доступно только в пилоте L4Desk")
    return await _read_allowance(db, user, uid, tenant, renew)


async def _read_allowance(
    db: AsyncSession, user: dict, uid: int, tenant: int, renew: str | None
) -> Allowance:
    if renew is not None:
        # Serialize simultaneous clicks from different tabs on this account.
        await db.execute(select(User.id).where(User.id == uid).with_for_update())
    now = datetime.now(UTC)
    midnight = day_start(now)
    key = f"pilot:{uid}:{midnight.date()}"
    last = await db.scalar(
        select(func.max(L4DeskAuditEvent.occurred_at)).where(
            L4DeskAuditEvent.correlation_id == key,
            L4DeskAuditEvent.event_type == EXTEND,
        )
    )
    since = last or midnight
    owner = str(user.get("sub") or user.get("username") or uid)
    used, active = (await db.execute(usage_statement(uid, owner, since, now))).one()
    remaining = max(0, SECONDS - int(used))
    if renew == since.isoformat() and not remaining:
        db.add(
            L4DeskAuditEvent(
                tenant_id=tenant,
                actor=str(uid),
                event_type=EXTEND,
                subject_type="user",
                subject_id=str(uid),
                correlation_id=key,
                outcome="applied",
                occurred_at=now,
                details={"seconds": int(used)},
            )
        )
        await db.commit()
        since, remaining = now, SECONDS
    return Allowance(
        remaining=remaining,
        active=active,
        period=since.isoformat(),
        day_ends_in=max(1, int((midnight + timedelta(days=1) - now).total_seconds())),
    )


async def require_pc_time(db: AsyncSession, user: dict, terminal: Terminal) -> None:
    if user.get("role_id") == 3 or not (user.get("user_id") or user.get("id")):
        return
    if terminal.org_id != user.get("org_id") or not await pilot_enabled(
        db, terminal.org_id
    ):
        return
    uid = int(user.get("user_id") or user["id"])
    status = await _read_allowance(db, user, uid, terminal.org_id, None)
    if not status.remaining:
        raise HTTPException(
            409,
            detail={
                "code": "pilot_time_exhausted",
                "message": "Нажмите «Продлить», чтобы продолжить бесплатно.",
            },
        )
