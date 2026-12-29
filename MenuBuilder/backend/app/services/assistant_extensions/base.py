from datetime import date
from typing import ClassVar

from etranprocessing_db.assistant import AssistantTurn
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.models import Org, Terminal
from app.models_l4desk import L4DeskTerminal


class Arguments(BaseModel):
    model_config = ConfigDict(extra="forbid")


COMMON = {
    "certificate": (
        Arguments,
        "Срок действия сертификата выбранного устройства по данным портала.",
    ),
    "disk": (Arguments, "Предложить оператору проверку дисков и памяти Windows."),
}


def classic_allowed(user: dict, org: Org) -> bool:
    return (
        user.get("ai_profile") == "classic"
        and user["role_id"] in (1, 3)
        and user.get("role") != "l4desk_owner"
        and org.site_mode in ("classic", "both")
        and (not settings.product_scope_split_enabled or org.site_mode == "classic")
    )


async def device(
    db: AsyncSession, org: int, number: int, lock: bool = False
) -> Terminal:
    if not 1 <= number <= 2147483647:
        raise HTTPException(404, "Устройство недоступно")
    disabled = (
        select(L4DeskTerminal.terminal_id)
        .where(
            L4DeskTerminal.tenant_id == org,
            (L4DeskTerminal.terminal_id == Terminal.id)
            | (L4DeskTerminal.runtime_terminal_id == Terminal.id),
            (L4DeskTerminal.deleted_at.is_not(None))
            | (L4DeskTerminal.user_disabled_at.is_not(None)),
        )
        .exists()
    )
    query = select(Terminal).where(
        ~disabled,
        Terminal.org_id == org,
        Terminal.device_id == number,
        Terminal.is_active.is_(True),
    )
    found = await db.scalar(query.with_for_update(of=Terminal) if lock else query)
    if not found:
        raise HTTPException(404, "Устройство недоступно")
    return found


class Extension:
    """Trusted modules registered by the portal, never loaded from request data."""

    id: str
    version: int
    title: str
    description: str
    instructions: str
    examples: tuple[str, ...] = ()
    functions: ClassVar[dict[str, tuple[type[Arguments], str]]] = {}
    repeatable: frozenset[str] = frozenset()

    def denial(self, user: dict, org: Org) -> str | None:
        return None

    def matches(self, question: str) -> bool:
        return False

    def history_answer(self, turn: AssistantTurn) -> str:
        return turn.answer

    def local_call(
        self, question: str, today: date, previous: AssistantTurn | None
    ) -> tuple[str, dict] | str | None:
        """A deterministic read, a clarification, or None for model routing."""
        return None

    def prepare(self, turn: AssistantTurn, calls: list[tuple[str, dict]]) -> str | None:
        return None

    async def execute(
        self,
        db: AsyncSession,
        user: dict,
        org: Org,
        term: Terminal,
        turn: AssistantTurn,
        name: str,
        args: Arguments,
    ) -> tuple[dict, dict]:
        raise HTTPException(403, "Функция недоступна")

    def render(self, question: str, results: list[dict]) -> str | None:
        return None
