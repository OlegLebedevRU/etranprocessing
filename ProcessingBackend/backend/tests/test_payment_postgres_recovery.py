"""Opt in with PB_TEST_PG_PORT pointing at a disposable loopback PostgreSQL."""

import asyncio
import os
from datetime import UTC
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from sqlalchemy import URL, func, select, text
from sqlalchemy.exc import TimeoutError as PoolTimeout
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.schema import CreateSchema, CreateTable, DropSchema

from app import database
from app.models import (
    BalanceTerminalTsp,
    MenuVariant,
    Payment,
    Terminal,
    TerminalGaugeState,
    TerminalMenuBinding,
    Tsp,
)
from app.routers.payment import _handle_payment
from app.services.payment_service import PaymentService

PORT = os.environ.get("PB_TEST_PG_PORT")
pytestmark = pytest.mark.skipif(
    not PORT, reason="requires disposable loopback PostgreSQL"
)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.anyio
async def test_pool_exhaustion_and_slow_command_recover(monkeypatch):
    url = URL.create(
        "postgresql+asyncpg",
        username="postgres",
        host="127.0.0.1",
        port=int(PORT or 0),
        database="postgres",
    )
    monkeypatch.setattr(database, "_DSN", str(url.set(drivername="postgresql")))
    monkeypatch.setattr(database.settings, "db_command_timeout_seconds", 0.25)
    engine = create_async_engine(
        url,
        poolclass=database.TimedPool,
        pool_pre_ping=True,
        async_creator=database._connect,
        pool_size=1,
        max_overflow=0,
        pool_timeout=0.1,
    )
    try:
        async with engine.connect() as busy:
            with pytest.raises(PoolTimeout):
                async with engine.connect():
                    pytest.fail("single connection already in use")
            with pytest.raises(TimeoutError):
                await busy.execute(text("SELECT pg_sleep(2)"))
        async with engine.connect() as recovered:
            assert await recovered.scalar(text("SELECT 1")) == 1
            await recovered.invalidate()
        async with engine.connect() as replacement:
            assert await replacement.scalar(text("SELECT 1")) == 1
    finally:
        await engine.dispose()


@pytest.mark.anyio
async def test_parallel_replay_and_lost_commit_response(monkeypatch):
    schema = "pb_test_" + uuid4().hex
    url = URL.create(
        "postgresql+asyncpg",
        username="postgres",
        host="127.0.0.1",
        port=int(PORT or 0),
        database="postgres",
    )
    engine = create_async_engine(url, poolclass=database.TimedPool, pool_pre_ping=True)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    terminal = Terminal(id=1, org_id=1, device_id=1, sn="fixture")
    monkeypatch.setattr(
        PaymentService, "get_tsp_by_code", AsyncMock(return_value=Tsp(tsp_id=1))
    )
    monkeypatch.setattr(
        PaymentService, "get_prototypenumber_by_tsp_code", AsyncMock(return_value=1)
    )
    monkeypatch.setattr(
        PaymentService, "get_org_accounting_timezone", AsyncMock(return_value=UTC)
    )

    async def submit(ext_id, *, lose_reply=False, fail_before_commit=False):
        async with sessions() as session:
            await session.execute(text(f"SET LOCAL search_path TO {schema}"))
            commit = session.commit

            async def interrupted():
                if lose_reply:
                    await commit()
                raise ConnectionResetError

            if lose_reply or fail_before_commit:
                monkeypatch.setattr(session, "commit", interrupted)
            response = await _handle_payment(
                {"PaymExtId": ext_id, "PaymSubjTp": "1", "Amount": "100"},
                terminal,
                session,
            )
            assert b"<Result>OK</Result>" in bytes(response.body)
            return bytes(response.body)

    try:
        async with engine.begin() as conn:
            await conn.execute(CreateSchema(schema))
            await conn.execute(text(f"SET LOCAL search_path TO {schema}"))
            for model in (
                Payment,
                BalanceTerminalTsp,
                TerminalGaugeState,
                TerminalMenuBinding,
                MenuVariant,
            ):
                await conn.execute(
                    CreateTable(model.__table__, include_foreign_key_constraints=[])
                )
        with pytest.raises(database.DatabaseUnavailable):
            await submit("fixture-a", fail_before_commit=True)
        async with engine.connect() as conn:
            await conn.execute(text(f"SET LOCAL search_path TO {schema}"))
            assert await conn.scalar(select(func.count()).select_from(Payment)) == 0
        replies = await asyncio.gather(*(submit("fixture-a") for _ in range(8)))
        assert len(set(replies)) == 1
        with pytest.raises(database.DatabaseUnavailable):
            await submit("fixture-b", lose_reply=True)
        await submit("fixture-b")
        await asyncio.gather(submit("fixture-c"), submit("fixture-d"))
        assert await submit("fixture-a") == replies[0]
        async with engine.connect() as conn:
            await conn.execute(text(f"SET LOCAL search_path TO {schema}"))
            assert await conn.scalar(select(func.count()).select_from(Payment)) == 4
            assert (
                await conn.execute(
                    select(BalanceTerminalTsp.amount, BalanceTerminalTsp.count)
                )
            ).one() == (400, 4)
            assert await conn.scalar(
                select(TerminalGaugeState.last_payment_at)
            ) == await conn.scalar(select(func.max(Payment.paym_datetime)))
    finally:
        async with engine.begin() as conn:
            await conn.execute(DropSchema(schema, cascade=True, if_exists=True))
        await engine.dispose()
