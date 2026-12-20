"""Exercise ASGI lifespan, TCP control, HTTP Janus and actual forwarding."""

import asyncio
import secrets
import socket
import time
from contextlib import asynccontextmanager

import httpx
import pytest
import uvicorn

from app.engine import Engine
from app.main import app
from tests.test_ingress_regression import run as regression


@asynccontextmanager
async def serve(asgi):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(asgi, log_level="error", access_log=False))
        task = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with asyncio.timeout(5):
                while not server.started:
                    if task.done():
                        await task
                        raise RuntimeError("service failed to start")
                    await asyncio.sleep(0.01)
            yield port
        finally:
            server.should_exit = True
            await asyncio.wait_for(task, timeout=10)


@pytest.mark.asyncio
async def test_live_http_control(monkeypatch):
    from fastapi import FastAPI, Request

    admin = FastAPI()
    secret = secrets.token_hex()
    token = secrets.token_hex()
    mounts = {}

    @admin.post("/admin")
    async def janus(req: Request):
        data = await req.json()
        assert data["admin_secret"] == secret and data["plugin"] == "janus.plugin.streaming"
        q = data["request"]
        key = q.get("id")
        action = q["request"]
        if action == "list":
            response = {"list": []}
        elif action == "create":
            mounts[key] = {
                "pin": q.get("pin"),
                "id": key,
                "media": [{k: q["video" + k] for k in ("port", "rtcpport", "codec", "pt", "fmtp")}],
            }
            response = {"streaming": "created"}
        elif action == "info":
            response = {"info": mounts[key]} if key in mounts else {"error_code": 455}
        else:
            assert action == "destroy"
            mounts.pop(key)
            response = {"streaming": "destroyed"}
        return {"janus": "success", "response": response}

    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        port = reserve.getsockname()[1]
    monkeypatch.setattr("app.main.Engine", lambda: Engine(port))
    monkeypatch.setenv("JANUS_ADMIN_SECRET", secret)
    monkeypatch.setenv("L4MEDIA_SERVICE_TOKEN", token)
    monkeypatch.setenv("JANUS_HOST", "127.0.0.1")
    monkeypatch.setenv("REDIS_URL", "")
    async with serve(admin) as admin_port:
        monkeypatch.setenv("JANUS_ADMIN_PORT", str(admin_port))
        async with (
            serve(app) as control,
            httpx.AsyncClient(
                base_url=f"http://127.0.0.1:{control}",
                trust_env=False,
                headers={"X-Media-Service-Token": token},
            ) as client,
        ):
            assert (await client.get("/health")).status_code == 200
            await asyncio.to_thread(regression, "127.0.0.1", port, control)
            assert (await client.get("/api/v2/openapi.json")).json()["openapi"] == "3.1.0"
            with socket.socket(type=socket.SOCK_DGRAM) as receiver:
                receiver.bind(("127.0.0.1", 0))
                receiver.setblocking(False)
                udp = receiver.getsockname()[1]
                create = await client.post(
                    "/api/v1/media/sessions/start",
                    json={
                        "session_id": "local",
                        "sn": "tcp",
                        "rtp_port": udp,
                        "rtcp_port": udp - 1,
                        "device_id": 17,
                        "pin": secrets.token_hex(8),
                        "lease_expires_at": int(time.time()) + 60,
                    },
                )
                assert create.status_code == 201
                _, writer = await asyncio.open_connection("127.0.0.1", port)
                try:
                    writer.write(b"L4RT\x01\0\0\x03tcp\x01\0\0\x03rtp")
                    await writer.drain()
                    assert (
                        await asyncio.wait_for(asyncio.get_running_loop().sock_recv(receiver, 32), 1)
                        == b"rtp"
                    )
                    assert (await client.get("/stats/tcp")).json()["session"]["fresh_rtp"]
                    assert (await client.get("/api/v1/media/sessions/local")).json()[
                        "media_state"
                    ] == "live"
                finally:
                    writer.close()
                    await writer.wait_closed()
        assert 17 not in mounts
