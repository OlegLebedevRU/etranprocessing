"""Device-scoped AI chat. The admission transaction ends before contacting Yandex."""

import asyncio
import logging
import re
from datetime import UTC, datetime, timedelta
from typing import Literal
from uuid import UUID

from etranprocessing_db.assistant import AssistantTurn as Turn
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import require_superuser, require_tenant_context, resolve_org_id
from app.config import settings
from app.database import async_session
from app.models import Org, TerminalMenuBinding
from app.routers.menu_variants import copy_variant
from app.schemas import MenuVariantDuplicate
from app.services.ai_assistant import (
    classic_allowed,
    configured,
    device,
    menu_info,
    respond,
)
from app.utils.timezone import resolve_tz

router = APIRouter(prefix="/api/ai", tags=["AI Assistant"])
log = logging.getLogger(__name__)


class Ask(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    id: UUID
    thread: UUID
    sn: str = Field(min_length=1, max_length=100)
    prompt: str = Field(min_length=1, max_length=2000, pattern=r"^[^\x00]+$")


class Confirm(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=160)
    assign: bool = False


async def actor(
    org_id: int,
    user: dict = Depends(require_tenant_context),
    profile: Literal["classic", "l4desk"] = "l4desk",
) -> dict:
    resolve_org_id(user, org_id)
    if (
        user.get("role_id") not in (1, 3, 5)
        or not user.get("user_id")
        or user.get("token_type") == "api_token"
    ):
        raise HTTPException(403, "Нет доступа к ассистенту")
    # A browser preference can narrow the role and tenant policy, never expand it.
    return {**user, "ai_profile": profile}


async def scope(db: AsyncSession, user: dict, number: int):
    org_id = resolve_org_id(user)
    term = await device(db, org_id, number)
    org = await db.get(Org, org_id)
    if not org or not org.is_active:
        raise HTTPException(403, "Организация недоступна")
    owned = select(Turn).where(
        Turn.org_id == org_id,
        Turn.user_id == user["user_id"],
        Turn.classic == classic_allowed(user, org),
        Turn.terminal_id == term.id,
        Turn.device_id == number,
        Turn.sn == term.sn,
    )
    return term, org, owned


def view(row: Turn) -> dict:
    return {
        "id": row.id,
        "thread": row.thread,
        "prompt": row.prompt,
        "answer": row.answer,
        "started": row.started.replace(tzinfo=UTC),
        "status": row.status,
        "actions": row.actions if row.status == "done" else [],
    }


@router.get("/devices/{number}")
async def history(number: int, user: dict = Depends(actor)):
    async with async_session() as db:
        _, org, owned = await scope(db, user, number)
        rows = await db.scalars(
            owned.where(Turn.status == "done").order_by(Turn.started.desc()).limit(60)
        )
        return {
            "enabled": configured(org.org_id),
            "classic": classic_allowed(user, org),
            "turns": [
                view(row) for row in reversed(rows.all()) if row.status == "done"
            ],
        }


@router.get("/devices/{number}/config-access")
async def config_access(number: int, user: dict = Depends(actor)):
    async with async_session() as db:
        term, org, _ = await scope(db, user, number)
        if not classic_allowed(user, org):
            raise HTTPException(403, "Просмотр конфигурации доступен только в Classic")
        return {"sn": term.sn}


async def admit(db: AsyncSession, user: dict, now: datetime) -> None:
    # Called under a transaction-scoped lock shared by every ASGI worker.
    uid, org = user["user_id"], user["org_id"]
    active = (Turn.status == "running") & (Turn.started >= now - timedelta(seconds=90))
    counts = (
        await db.execute(
            select(
                func.count().filter(active),
                func.count().filter(active, Turn.org_id == org),
                func.count().filter(active, Turn.user_id == uid),
                func.count().filter(
                    Turn.user_id == uid, Turn.started >= now - timedelta(minutes=1)
                ),
                func.count().filter(
                    Turn.user_id == uid, Turn.started >= now - timedelta(hours=1)
                ),
                func.count().filter(Turn.user_id == uid),
            ).where(Turn.started >= now - timedelta(days=1))
        )
    ).one()
    limits = (
        settings.ai_global_parallel,
        settings.ai_tenant_parallel,
        1,
        settings.ai_messages_per_minute,
        settings.ai_messages_per_hour,
        settings.ai_messages_per_day,
    )
    for count, limit, label in zip(
        counts,
        limits,
        (
            "сервиса",
            "организации",
            "одновременных запросов",
            "за минуту",
            "за час",
            "за сутки",
        ),
        strict=True,
    ):
        if count >= limit:
            raise HTTPException(429, f"Достигнут лимит {label}. Попробуйте позже.")


@router.post("/devices/{number}")
async def ask(number: int, body: Ask, user: dict = Depends(actor)):
    if re.search(
        r"(?i)(?:password|пароль|api.?key|token|secret|authorization|connectionstring)\s*[:=]|-----BEGIN .*?PRIVATE KEY|bearer\s+\S+|://[^/\s]+@",
        body.prompt,
    ):
        raise HTTPException(422, "Удалите секреты и строки подключения из сообщения")
    if not configured(resolve_org_id(user)):
        raise HTTPException(503, "Облачная модель не подключена для этой организации")
    async with async_session() as db:
        term, org, owned = await scope(db, user, number)
        if body.sn != term.sn:
            raise HTTPException(409, "Изменилось устройство. Обновите список.")
        if db.get_bind().dialect.name == "postgresql":
            await db.execute(text("SELECT pg_advisory_xact_lock(404001)"))
        previous = await db.get(Turn, body.id)
        if previous:
            if (
                previous.status == "done"
                and previous.prompt == body.prompt
                and previous.thread == body.thread
                and await db.scalar(owned.where(Turn.id == body.id))
            ):
                return view(previous)
            raise HTTPException(409, "Этот запрос уже принят")
        now = datetime.now(UTC)
        await admit(db, user, now)
        classic = classic_allowed(user, org)
        today = now.astimezone(resolve_tz(org.timezone)).date()
        recent = await db.scalars(
            owned.where(Turn.thread == body.thread, Turn.status == "done")
            .order_by(Turn.started.desc())
            .limit(3)
        )
        context = []
        for item in reversed(recent.all()):
            context.extend(
                [
                    {"role": "user", "content": item.prompt[:500]},
                    {"role": "assistant", "content": item.answer[:900]},
                ]
            )
        turn = Turn(
            id=body.id,
            classic=classic,
            thread=body.thread,
            prompt=body.prompt,
            org_id=org.org_id,
            user_id=user["user_id"],
            terminal_id=term.id,
            device_id=number,
            sn=term.sn,
            started=now,
            status="running",
            model=settings.yandex_ai_model,
        )
        db.add(turn)
        await db.commit()
    try:
        async with asyncio.timeout(60):
            await respond(turn, user, classic, today, context)
        turn.status = "done"
    except HTTPException:
        turn.status = "rejected"
        raise
    except Exception as exc:  # noqa: BLE001 - shield SDK error bodies from client and logs
        turn.status = "error"
        log.warning("AI request %s failed (%s)", turn.id, type(exc).__name__)
        raise HTTPException(
            502, "Ассистент не получил корректный ответ. Попробуйте уточнить вопрос."
        ) from None
    finally:
        if turn.status == "running":
            turn.status = "cancelled"
        async with async_session() as db:
            db.add(turn)
            await db.commit()
    return view(turn)


@router.post("/devices/{number}/clone/{turn_id}")
async def confirm(
    number: int, turn_id: UUID, body: Confirm, user: dict = Depends(actor)
):
    async with async_session() as db:
        _, org, owned = await scope(db, user, number)
        if not classic_allowed(user, org) or not configured(org.org_id):
            raise HTTPException(403, "Нет доступа к меню")
        turn = await db.scalar(
            owned.where(Turn.id == turn_id, Turn.status == "done").with_for_update()
        )
        action = (
            next((a for a in turn.actions if a["kind"] == "clone"), None)
            if turn
            else None
        )
        if not turn or not action:
            raise HTTPException(404, "Предложение не найдено")
        if action.get("created"):
            return view(turn)
        if datetime.now(UTC) - turn.started.replace(tzinfo=UTC) > timedelta(minutes=15):
            raise HTTPException(409, "Запросите новую копию в чате")
        # Revalidate and lock both identities before changing the binding.
        for terminal_number in sorted({number, action["device"]}):
            locked = await device(db, org.org_id, terminal_number, lock=True)
            if terminal_number == number and (
                locked.id != turn.terminal_id or locked.sn != turn.sn
            ):
                raise HTTPException(409, "Терминал изменился. Обновите список.")
        current = await menu_info(db, org.org_id, action["device"], lock=True)
        if current != {
            k: v for k, v in action.items() if k not in ("kind", "previous_variant")
        }:
            raise HTTPException(409, "Исходное меню изменилось. Повторите запрос")
        try:
            clone = await copy_variant(
                db,
                org.org_id,
                MenuVariantDuplicate(
                    source_variant_id=current["variant"], new_name=body.name
                ),
            )
            if body.assign:
                binding = await db.scalar(
                    select(TerminalMenuBinding)
                    .where(TerminalMenuBinding.device_id == number)
                    .with_for_update()
                )
                if (binding.menu_variant_id if binding else None) != action[
                    "previous_variant"
                ]:
                    raise HTTPException(
                        409, "Назначение меню изменилось. Повторите запрос"
                    )
                if not binding:
                    binding = TerminalMenuBinding(device_id=number)
                    db.add(binding)
                binding.menu_variant_id = clone.id
                binding.loaded_version = None
                binding.loaded_at = None
            turn.actions = [
                {
                    **a,
                    "created": clone.id,
                    "created_name": clone.name,
                    "assigned": body.assign,
                }
                if a is action
                else a
                for a in turn.actions
            ]
            await db.commit()
        except IntegrityError:
            raise HTTPException(409, "Имя занято или меню уже изменено") from None
        return view(turn)


@router.get("/usage")
async def usage(org_id: int, days: int = 1, user: dict = Depends(require_superuser)):
    resolve_org_id(user, org_id)
    if not 1 <= days <= 31:
        raise HTTPException(422, "Период от 1 до 31 дня")
    totals: dict[str, dict] = {}
    async with async_session() as db:
        rows = await db.stream(
            select(Turn.model, Turn.status, Turn.usage).where(
                Turn.org_id == org_id,
                Turn.started >= datetime.now(UTC) - timedelta(days=days),
            )
        )
        async for model, status, calls in rows:
            entry = totals.setdefault(
                model,
                {
                    "messages": 0,
                    "done": 0,
                    "attempts": 0,
                    "unknown": 0,
                    "input": 0,
                    "output": 0,
                },
            )
            entry["messages"] += 1
            entry["done"] += int(status == "done")
            for c in calls:
                entry["attempts"] += 1
                entry["unknown"] += int(c["input"] is None)
                entry["input"] += c["input"] or 0
                entry["output"] += c["output"] or 0
    return totals
