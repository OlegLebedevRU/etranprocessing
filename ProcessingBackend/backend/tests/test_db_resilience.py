import asyncio
from unittest.mock import AsyncMock, MagicMock

import asyncpg
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import TimeoutError as PoolTimeout

from app import database
from app.dependencies import get_current_terminal
from app.main import app
from app.models import Payment, Terminal
from app.routers import health
from app.services.payment_service import PaymentService


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.anyio
async def test_connect_transient_reset_then_success(monkeypatch):
    connection = object()
    connect = AsyncMock(side_effect=[ConnectionResetError(), connection])
    monkeypatch.setattr(asyncpg, "connect", connect)
    assert await database._connect() is connection
    assert connect.await_count == 2
    assert connect.await_args.kwargs["timeout"] == 2
    assert connect.await_args.kwargs["command_timeout"] == 10


@pytest.mark.anyio
@pytest.mark.parametrize(
    "error,expected,calls",
    [
        (TimeoutError, database.DatabaseUnavailable, 3),
        (asyncpg.CannotConnectNowError, database.DatabaseUnavailable, 3),
        (asyncpg.InvalidPasswordError, asyncpg.InvalidPasswordError, 1),
        (asyncio.CancelledError, asyncio.CancelledError, 1),
    ],
)
async def test_connect_limits(monkeypatch, error, expected, calls):
    connect = AsyncMock(side_effect=error)
    monkeypatch.setattr(asyncpg, "connect", connect)
    with pytest.raises(expected):
        await database._connect()
    assert connect.await_count == calls


def test_checkout_outage_returns_retryable_xml(monkeypatch):
    session = AsyncMock()
    session.execute.side_effect = PoolTimeout("private driver detail")
    factory = MagicMock()
    factory.return_value.__aenter__.return_value = session
    monkeypatch.setattr(database, "async_session", factory)
    client = TestClient(app)
    for path in (
        "/api/payment",
        "/api/gategauge",
        "/api/techgate/etran.ashx",
        "/api/licensebilling/",
    ):
        response = client.post(
            path,
            headers={
                "X-Client-Cert-DN": "CN=test,OU=1,O=1",
                "X-Client-Cert-Serial": "01",
            },
        )
        assert response.status_code == (200 if "licensebilling" in path else 503)
        assert response.headers["retry-after"] == "5"
        assert "<Result>ERROR</Result>" in response.text
        assert "private" not in response.text
    assert session.execute.await_count == 4
    session.commit.assert_not_awaited()


def test_liveness_independent_of_readiness(monkeypatch):
    engine = MagicMock()
    monkeypatch.setattr(health, "engine", engine)
    connection = engine.connect.return_value.__aenter__.return_value
    connection.execute = AsyncMock(side_effect=[TimeoutError(), 1])
    client = TestClient(app)
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/ready").status_code == 503
    assert client.get("/api/ready").status_code == 200
    assert connection.execute.await_count == 2


def test_unknown_commit_does_not_replay_payment(monkeypatch):
    session = AsyncMock()
    session.commit.side_effect = ConnectionResetError()
    factory = MagicMock()
    factory.return_value.__aenter__.return_value = session
    monkeypatch.setattr(database, "async_session", factory)
    create = AsyncMock(return_value=Payment(paym_id=42))
    monkeypatch.setattr(PaymentService, "create_payment", create)
    monkeypatch.setitem(
        app.dependency_overrides,
        get_current_terminal,
        lambda: Terminal(id=1, org_id=1, device_id=1, sn="test"),
    )
    response = TestClient(app).post(
        "/api/payment",
        data={
            "function": "payment",
            "PaymExtId": "fixture-1",
            "PaymSubjTp": "1",
            "Amount": "100",
        },
    )
    assert response.status_code == 503
    assert "<PaymExtId>fixture-1</PaymExtId>" in response.text
    assert "<Result>ERROR</Result>" in response.text
    create.assert_awaited_once()
    session.commit.assert_awaited_once()


@pytest.mark.anyio
async def test_duplicate_matches_only_same_payment(monkeypatch):
    db = AsyncMock()
    terminal = Terminal(id=1, org_id=1)
    service = PaymentService(db)
    existing = Payment(
        paym_id=99,
        paym_amount=100,
        paym_tsp_code=1,
        pay_type_id=0,
        terminal_id=1,
        org_id=1,
    )
    monkeypatch.setattr(
        service, "get_payment_by_ext_id", AsyncMock(return_value=existing)
    )
    assert await service.create_payment(terminal, 1, 100, "fixture", {}) is existing
    assert "pg_advisory_xact_lock" in str(db.scalar.await_args.args[0])
    with pytest.raises(ValueError, match="details"):
        await service.create_payment(terminal, 1, 101, "fixture", {})
    db.flush.assert_not_awaited()
    db.commit.assert_not_awaited()
