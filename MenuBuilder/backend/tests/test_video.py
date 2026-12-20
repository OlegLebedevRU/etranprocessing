from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient

from app.auth import create_access_token
from app.config import settings
from app.database import get_db
from app.main import app
from app.models import Terminal
from app.routers.video import (
    _get_ingress_status,
    _mountpoint_pins,
    get_device_ports,
    get_or_create_mountpoint_pin,
    set_mountpoint_stream_instance,
)
from app.services.iot_client import iot_client
from app.services.media_orchestrator_client import (
    MediaOrchestratorError,
    MediaSessionConflictError,
    MediaSessionNotFoundError,
    media_orchestrator_client,
)


@pytest.fixture(autouse=True)
def reset_dependency_overrides():
    app.dependency_overrides.clear()
    _mountpoint_pins.clear()
    yield
    app.dependency_overrides.clear()
    _mountpoint_pins.clear()


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def mock_db_session():
    mock_db = AsyncMock()
    mock_db.get.return_value = None
    terminal_1 = Terminal(device_id=1, sn="sn0001", org_id=1)

    async def mock_scalar(stmt, *args, **kwargs):
        return terminal_1

    mock_db.scalar = mock_scalar
    return mock_db


@pytest.fixture
def operator_token():
    return create_access_token(
        {
            "sub": "op_user",
            "userId": 3,
            "org": "1",
            "org_id": 1,
            "role": "user",
            "roleId": 3,
            "role_id": 3,
            "token_type": "tenant",
            "session_id": "sess-op-3",
        }
    )


@pytest.mark.anyio
@pytest.mark.parametrize("cold_cache", [False, True])
async def test_second_viewer_reuses_lease_session_after_stream_start(
    mock_db_session, operator_token, monkeypatch, cold_cache
):
    monkeypatch.setattr(settings, "l4desk_session_orchestration_enabled", True)
    app.dependency_overrides[get_db] = lambda: mock_db_session
    lease = {
        "active": True,
        "expires_at": (datetime.now(UTC) + timedelta(seconds=60)).isoformat(),
        "lease_id": "lease-1",
        "scope": "stream",
        "owner_user_id": "op_user",
        "stream_instance_id": None,
    }
    active = {
        "state": "active",
        "sn": "sn0001",
        "device_id": 1,
        "mountpoint_id": 1,
        "pin": "original-pin",
        "ttl_sec": 600,
    }
    started = False

    async def health(candidate):
        if started and candidate == "lease-1":
            return active
        raise MediaSessionNotFoundError()

    async def start(**kwargs):
        nonlocal started
        started = True
        return active

    with (
        patch.object(
            iot_client, "remote_input_status", AsyncMock(return_value={"lease": lease})
        ),
        patch.object(
            media_orchestrator_client,
            "get_session_health",
            AsyncMock(side_effect=health),
        ),
        patch.object(
            media_orchestrator_client, "start_session", AsyncMock(side_effect=start)
        ) as create,
    ):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            headers = {"Authorization": f"Bearer {operator_token}"}
            first = await client.post(
                "/api/v1/video/devices/1/session", headers=headers
            )
            lease["stream_instance_id"] = "stream-1"
            if cold_cache:
                _mountpoint_pins.clear()
            second = await client.post(
                "/api/v1/video/devices/1/session?contract_version=3", headers=headers
            )
        assert first.status_code == second.status_code == 200
        assert first.json()["pin"] == second.json()["pin"] == "original-pin"
        assert first.json()["mountpoint_id"] == second.json()["mountpoint_id"] == 1
        assert second.json()["resolved_codec"] == "h264"
        assert "descriptor" not in second.json()
        create.assert_awaited_once()


@pytest.mark.anyio
@pytest.mark.parametrize(
    "error",
    [
        MediaSessionConflictError(),
        MediaOrchestratorError("unavailable", status_code=502),
    ],
)
async def test_orchestrator_failure_never_falls_back_to_janus(
    mock_db_session, operator_token, monkeypatch, error
):
    monkeypatch.setattr(settings, "l4desk_session_orchestration_enabled", True)
    app.dependency_overrides[get_db] = lambda: mock_db_session
    lease = {
        "active": True,
        "expires_at": (datetime.now(UTC) + timedelta(seconds=60)).isoformat(),
        "lease_id": "lease-1",
        "scope": "stream",
        "owner_user_id": "op_user",
    }
    with (
        patch.object(
            iot_client, "remote_input_status", AsyncMock(return_value={"lease": lease})
        ),
        patch.object(
            media_orchestrator_client,
            "get_session_health",
            AsyncMock(side_effect=MediaSessionNotFoundError()),
        ),
        patch.object(
            media_orchestrator_client, "start_session", AsyncMock(side_effect=error)
        ),
    ):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            response = await client.post(
                "/api/v1/video/devices/1/session",
                headers={"Authorization": f"Bearer {operator_token}"},
            )
        assert response.status_code == error.status_code


@pytest.mark.anyio
async def test_route_before_start_session_creation(
    mock_db_session, operator_token, monkeypatch
):
    """Route-before-Start: session creation succeeds before stream_start when stream_instance_id is None."""
    app.dependency_overrides[get_db] = lambda: mock_db_session
    monkeypatch.setattr(settings, "l4desk_session_orchestration_enabled", False)

    # Active stream lease exists, but stream is NOT yet started (stream_instance_id is None)
    op_status = {
        "sn": "sn0001",
        "agent": {"online": True, "desktop_available": True},
        "lease": {
            "active": True,
            "lease_id": "lease-route-1",
            "expires_at": (datetime.now(UTC) + timedelta(seconds=60)).isoformat(),
            "scope": "stream",
            "owner_user_id": "op_user",
            "stream_instance_id": None,
        },
    }

    with (
        patch.object(
            iot_client, "remote_input_status", new=AsyncMock(return_value=op_status)
        ),
        patch.object(
            media_orchestrator_client,
            "get_session_health",
            AsyncMock(side_effect=MediaSessionNotFoundError()),
        ),
        patch.object(
            media_orchestrator_client,
            "start_session",
            AsyncMock(side_effect=lambda **kw: kw),
        ) as start,
    ):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            resp = await client.post(
                "/api/v1/video/devices/1/session",
                headers={"Authorization": f"Bearer {operator_token}"},
            )
            assert resp.status_code == 200
            data = resp.json()

            assert data["mountpoint_id"] == 1
            assert data["sn"] == "sn0001"
            assert data["pin"] is not None
            assert len(data["pin"]) > 0

            start.assert_awaited_once()
            assert start.await_args is not None
            args = start.await_args.kwargs
            assert args["session_id"] == "lease-route-1"
            assert (args["rtp_port"], args["rtcp_port"]) == get_device_ports(1)
            assert args["pin"] == data["pin"]
            assert args["lease_expires_at"] > time.time()


@pytest.mark.anyio
@pytest.mark.parametrize(
    "field,value", [("sn", "other-sn"), ("device_id", 2), ("mountpoint_id", 2)]
)
async def test_existing_media_identity_mismatch_is_rejected(
    mock_db_session, operator_token, monkeypatch, field, value
):
    monkeypatch.setattr(settings, "l4desk_session_orchestration_enabled", True)
    app.dependency_overrides[get_db] = lambda: mock_db_session
    lease = {
        "active": True,
        "expires_at": (datetime.now(UTC) + timedelta(seconds=60)).isoformat(),
        "lease_id": "lease-1",
        "scope": "stream",
        "owner_user_id": "op_user",
    }
    existing = {
        "state": "active",
        "sn": "sn0001",
        "device_id": 1,
        "mountpoint_id": 1,
        "pin": "private-pin",
    }
    existing[field] = value
    with (
        patch.object(
            iot_client, "remote_input_status", AsyncMock(return_value={"lease": lease})
        ),
        patch.object(
            media_orchestrator_client,
            "get_session_health",
            AsyncMock(return_value=existing),
        ),
        patch.object(media_orchestrator_client, "start_session", AsyncMock()) as start,
    ):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            response = await client.post(
                "/api/v1/video/devices/1/session",
                headers={"Authorization": f"Bearer {operator_token}"},
            )
        assert response.status_code == 409
        assert "private-pin" not in response.text
        start.assert_not_awaited()


@pytest.mark.anyio
async def test_pin_stability_on_repeated_session_creation(
    mock_db_session, operator_token, monkeypatch
):
    """PIN stability: repeated create_video_session calls within the same lease return the identical PIN."""
    app.dependency_overrides[get_db] = lambda: mock_db_session
    monkeypatch.setattr(settings, "l4desk_session_orchestration_enabled", False)

    op_status = {
        "sn": "sn0001",
        "agent": {"online": True},
        "lease": {
            "active": True,
            "lease_id": "lease-stable-pin",
            "expires_at": (datetime.now(UTC) + timedelta(seconds=60)).isoformat(),
            "scope": "stream",
            "owner_user_id": "op_user",
            "stream_instance_id": None,
        },
    }

    with (
        patch.object(
            iot_client, "remote_input_status", new=AsyncMock(return_value=op_status)
        ),
        patch.object(
            media_orchestrator_client,
            "get_session_health",
            AsyncMock(side_effect=MediaSessionNotFoundError()),
        ),
        patch.object(
            media_orchestrator_client,
            "start_session",
            AsyncMock(side_effect=lambda **kw: kw),
        ),
    ):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            # First call (before stream_start)
            r1 = await client.post(
                "/api/v1/video/devices/1/session",
                headers={"Authorization": f"Bearer {operator_token}"},
            )
            assert r1.status_code == 200
            pin1 = r1.json()["pin"]

            # Second call (still before stream_start, e.g. reconnect or retry)
            r2 = await client.post(
                "/api/v1/video/devices/1/session",
                headers={"Authorization": f"Bearer {operator_token}"},
            )
            assert r2.status_code == 200
            pin2 = r2.json()["pin"]
            assert pin1 == pin2

            # Now stream is started and terminal reports stream_instance_id
            op_status["lease"]["stream_instance_id"] = "inst-after-start-99"
            set_mountpoint_stream_instance(1, "inst-after-start-99")

            # Third call (after stream_start)
            r3 = await client.post(
                "/api/v1/video/devices/1/session",
                headers={"Authorization": f"Bearer {operator_token}"},
            )
            assert r3.status_code == 200
            pin3 = r3.json()["pin"]
            assert pin1 == pin3


@pytest.mark.anyio
async def test_ingress_status_telemetry():
    """_get_ingress_status correctly incorporates last_rtp_at / last_activity in status."""
    now = time.time()
    mock_stats_resp = AsyncMock(
        status_code=200,
        json=lambda: {
            "status": "ok",
            "sessions": [
                {
                    "sn": "sn0001",
                    "state": "streaming",
                    "rtp_packets": 150,
                    "bytes": 204800,
                    "idle_sec": 1,
                    "last_rtp_at": now - 0.5,
                    "last_activity": now - 0.5,
                }
            ],
        },
    )

    mock_client = AsyncMock()
    mock_client.get = AsyncMock(return_value=mock_stats_resp)
    mock_client.__aenter__.return_value = mock_client
    mock_client.__aexit__.return_value = None

    with patch("httpx.AsyncClient", return_value=mock_client):
        stats = await _get_ingress_status("sn0001")

    assert stats["streaming"] is True
    assert stats["rtp_packets"] == 150
    assert stats["bytes"] == 204800
    assert stats["idle_sec"] == 1.0
    assert stats["sn"] == "sn0001"
    assert stats["last_rtp_at"] == now - 0.5
    assert stats["last_activity"] == now - 0.5


@pytest.mark.anyio
async def test_session_cleanup_on_stop_and_release(mock_db_session, operator_token):
    """stop_device_stream and release_device_control_lease clear the cached PIN."""
    app.dependency_overrides[get_db] = lambda: mock_db_session

    # Initialize pin in cache
    get_or_create_mountpoint_pin(1, lease_id="lease-cleanup-1")
    assert 1 in _mountpoint_pins

    headers = {"Authorization": f"Bearer {operator_token}"}

    with (
        patch.object(
            iot_client,
            "remote_input_stream_stop",
            new=AsyncMock(return_value={"result": "stopped"}),
        ),
        patch.object(
            media_orchestrator_client, "stop_session_for_sn", AsyncMock()
        ) as stop,
    ):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            resp = await client.post(
                "/api/v1/video/devices/1/stream/stop",
                json={"lease_id": "lease-cleanup-1", "destroy_mountpoint": True},
                headers=headers,
            )
            assert resp.status_code == 200
            assert resp.json()["result"] == "stopped"

            # Cache was cleared and destroy was called
            assert 1 not in _mountpoint_pins
            stop.assert_awaited_once()
            assert stop.await_args is not None
            assert stop.await_args.kwargs["lease_id"] == "lease-cleanup-1"


@pytest.mark.anyio
@pytest.mark.parametrize(
    "exc",
    [
        HTTPException(status_code=409, detail="no active stream for lease"),
        HTTPException(status_code=409, detail="stream already stopped"),
        HTTPException(status_code=504, detail="terminal_timeout"),
        HTTPException(status_code=504, detail="already stopped"),
    ],
)
async def test_stream_stop_idempotent_on_conflict_or_timeout(
    mock_db_session, operator_token, exc
):
    """stop_device_stream returns 200 with result='stopped' on 409 or supported 504."""
    app.dependency_overrides[get_db] = lambda: mock_db_session

    get_or_create_mountpoint_pin(1, lease_id="lease-idem-1")
    assert 1 in _mountpoint_pins

    headers = {"Authorization": f"Bearer {operator_token}"}

    with (
        patch.object(
            iot_client,
            "remote_input_stream_stop",
            side_effect=exc,
        ),
        patch.object(
            media_orchestrator_client, "stop_session_for_sn", AsyncMock()
        ) as stop,
    ):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            resp = await client.post(
                "/api/v1/video/devices/1/stream/stop",
                json={"lease_id": "lease-idem-1", "destroy_mountpoint": True},
                headers=headers,
            )
            assert resp.status_code == 200
            assert resp.json()["result"] == "stopped"

            assert 1 not in _mountpoint_pins
            stop.assert_awaited_once()
            assert stop.await_args is not None
            assert stop.await_args.kwargs["lease_id"] == "lease-idem-1"
