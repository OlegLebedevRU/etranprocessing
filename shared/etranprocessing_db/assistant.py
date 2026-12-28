"""One user turn, including provider usage and any pending confirmation."""

from datetime import datetime
from uuid import UUID

from sqlalchemy import JSON, DateTime, Index, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from etranprocessing_db.base import Base


class AssistantTurn(Base):
    __tablename__ = "ai_assistant_turns"
    __table_args__ = (
        Index("ix_ai_owner", "org_id", "user_id", "terminal_id", "started"),
        Index("ix_ai_started", "started"),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True)
    thread: Mapped[UUID]
    org_id: Mapped[int]
    user_id: Mapped[int]
    classic: Mapped[bool]
    terminal_id: Mapped[int]
    device_id: Mapped[int]
    sn: Mapped[str] = mapped_column(String(255))
    started: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    status: Mapped[str] = mapped_column(String(16))
    prompt: Mapped[str] = mapped_column(Text)
    answer: Mapped[str] = mapped_column(Text, default="")
    model: Mapped[str] = mapped_column(String(255))
    usage: Mapped[list[dict]] = mapped_column(JSON, default=list)
    actions: Mapped[list[dict]] = mapped_column(JSON, default=list)
