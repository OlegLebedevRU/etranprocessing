"""One ASGI worker owns control state. Only the native thread mutates routes."""

import asyncio
import json
import os
import secrets
import sys
import time
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .engine import Data, Engine
from .janus import Janus
from .models import CAMERA, ROOT, UNIFIED, Fault, validate
from .service import Service
from .store import Store


class TraceRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    epoch: int = Field(gt=0, lt=2**62)
    action: str
    seconds: int = Field(default=60, ge=1, le=300)


class LegacyStart(BaseModel):
    model_config = ConfigDict(strict=True, extra="ignore")
    session_id: str = Field(min_length=1, max_length=63)
    sn: str = Field(min_length=1, max_length=127)
    operation_id: str = Field(default="", max_length=63)
    device_id: int = Field(default=0, ge=0, le=4294967295)
    ttl_sec: int = 600
    rtp_port: int = Field(default=0, ge=0, le=65535)
    rtcp_port: int = Field(default=0, ge=0, le=65535)
    pin: str = Field(default="", max_length=512)
    lease_expires_at: int | None = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    token = os.environ["L4MEDIA_SERVICE_TOKEN"]
    if not token:
        raise RuntimeError("service credentials required")
    app.state.token = token.encode()
    janus = Janus()
    store = Store(os.getenv("REDIS_URL", ""))
    engine = Engine()
    service = Service(engine, janus, store)
    app.state.service = service
    try:
        await engine.stats()
        await service.restore()
        async with asyncio.TaskGroup() as group:
            workers = [
                group.create_task(task())
                for task in (service.media_events, service.watchdog, service.maintenance)
            ]
            try:
                yield
            finally:
                for worker in workers:
                    worker.cancel()
        await service.shutdown()
    finally:
        await engine.close()
        await janus.http.aclose()
        if store.db:
            await store.db.aclose()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def negotiate(req: Request) -> int:
    cam = req.headers.getlist("x-l4-camera-contract")
    version = req.headers.getlist("x-l4-media-contract")
    if version:
        if version != [UNIFIED] or any(h.startswith("x-l4-camera-") for h in req.headers):
            raise Fault("unsupported", 422)
        return 3
    if not cam:
        return 2
    if cam != [CAMERA]:
        raise Fault("unsupported", 422)
    return 1


def unique(pairs: list[tuple[str, Any]]) -> Data:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise Fault("invalid_payload", 400)
    return obj


async def body(req: Request) -> Data:
    buf = bytearray()
    async with asyncio.timeout(3):
        async for part in req.stream():
            if len(buf) + len(part) > 32768:
                raise Fault("invalid_payload", 400)
            buf.extend(part)
    obj = json.loads(buf or b"{}", object_pairs_hook=unique, parse_constant=reject_constant)
    if not isinstance(obj, dict):
        raise Fault("invalid_payload", 400)
    return obj


def reject_constant(_: str) -> None:
    raise Fault("invalid_payload", 400)


def service(req: Request) -> Service:
    return req.app.state.service


@app.get("/health")
@app.get("/ready")
async def health(req: Request):
    sv = service(req)
    count = sum(bool(s.ip and s.remaining) for s in sv.active)
    ready = req.url.path == "/ready"
    ok = sv.engine.thread.is_alive() and (not ready or sv.janus.ready and bool(sv.free()) and not sv.dirty)
    return JSONResponse(
        {
            "status": "ok" if ok else "unavailable",
            "routes": count,
            "active_media_sessions": len(sv.active),
            "free_pairs": len(sv.free()),
            "pending_cleanup": sum(s.cleanup for s in sv.sessions.values()),
            "unsaved": len(sv.dirty),
            "media_events": {
                state: sv.counters["media_" + state] for state in ("live", "stale", "disconnected")
            },
            "janus": sv.janus.ready,
        },
        200 if ok else 503,
    )


@app.get("/")
@app.get("/stats")
@app.get("/stats/{sn}")
async def stats(req: Request, sn: str = ""):
    sv = service(req)
    if req.url.path in ("/", "/stats"):
        sn = ""
    if len(sn.encode()) > 127 or "\0" in sn:
        return JSONResponse({}, 400)
    rows = await sv.engine.stats(sn)
    if sn:
        expected = req.headers.get("X-Media-Stream-Instance")
        if expected:
            owner = sv.owner(sn)
            if not (
                owner
                and owner.remaining
                and rows
                and rows[0]["route_generation"] == owner.route_generation
                and owner.request.get("publisher", {}).get("stream_instance_id") == expected
            ):
                rows = []
        if rows:
            return {"status": "ok", "session": rows[0]}
        return {
            "status": "ok",
            "sn": sn,
            "state": "disconnected",
            "media_state": "disconnected",
            "transport_connected": False,
            "route_exists": bool(sv.owner(sn)),
            "fresh_rtp": False,
            "rtp_packets": 0,
            "rtcp_packets": 0,
            "bytes": 0,
            "idle_sec": None,
            "last_rtp_at": None,
        }
    return {
        "status": "ok",
        "uptime_sec": int(time.monotonic() - sv.started),
        "stale_deadline_sec": 10,
        "active_connections": len(rows),
        "sessions": rows,
    }


@app.get("/routes")
@app.get("/routes/{sn}")
async def routes(req: Request, sn: str = ""):
    sv = service(req)
    rows = [
        {
            "sn": s.sn,
            "channel": "desktop" if s.route != s.sn else "primary",
            "rtp_port": s.rtp_port,
            "rtcp_port": s.rtcp_port,
        }
        for s in sv.active
        if s.ip and s.remaining and (not sn or s.route == sn)
    ]
    if not sn:
        return rows
    return (
        dict(status="ok", **rows[0]) if rows else JSONResponse({"error": "route not found", "sn": sn}, 404)
    )


@app.get("/api/{version}/openapi.json")
async def spec(req: Request, version: str):
    if version == "v1":
        return FileResponse(ROOT / "openapi.json")
    if version != "v2":
        return JSONResponse({}, 404)
    try:
        sel = negotiate(req)
    except Fault:
        return JSONResponse({"contract_version": 2, "code": "unsupported", "message": "unsupported"}, 422)
    return FileResponse(ROOT / ("openapi-" + {1: "camera-v1", 2: "v2", 3: "v3"}[sel] + ".json"))


async def modern(sv: Service, req: Request, path: str, sel: int):
    if req.method == "GET" and path == "capabilities":
        return sv.janus.capabilities(sel)
    if not path.startswith("sessions/"):
        raise Fault("unsupported", 404)
    action = path[9:]
    if req.method == "GET":
        q = unique(
            [
                ("session_id", action),
                ("contract_version", 3 if sel == 3 else 2),
                *req.query_params.multi_items(),
            ]
        )
        action = "identity"
    else:
        if action not in ("start", "renew", "stop"):
            raise Fault("unsupported", 404)
        q = await body(req)
    validate(sel, "media_" + action, q)
    if action == "start":
        if sel == 1 and not sv.janus.camera:
            raise Fault("unsupported", 422)
        result, status = await sv.start(q, sel)
        return JSONResponse(result, status)
    s = sv.sessions.get(q["session_id"])
    if not s or s.format_version == 1 or any(q.get(k) != v for k, v in s.identity.items()):
        raise Fault("lease_mismatch")
    if "camera_contract_revision" in s.request["descriptor"] and sel != 1:
        raise Fault("unsupported", 422)
    if action == "stop":
        await sv.stop(s, q.get("reason", "user_closed"))
    elif action == "renew":
        async with sv.locks[s.id]:
            await sv.renew_locked(s, q["lease_expires_at"])
    else:
        if s.active and not s.remaining:
            await sv.stop(s, "expired")
        return await sv.health(s)
    return s.response()


async def legacy(sv: Service, req: Request, path: str):
    if path == "debug" and req.method == "POST":
        if not req.client or req.client.host != "127.0.0.1":
            raise Fault("forbidden", 403)
        trace = TraceRequest.model_validate(await body(req))
        op = {"read": 4, "start": 5, "stop": 6}[trace.action]
        reply = await sv.engine.exchange(op, "", deadline=trace.epoch, version=trace.seconds)
        status = int.from_bytes(reply[:4], byteorder=sys.byteorder, signed=True)
        if status < 0:
            raise Fault("trace_busy" if status == -2 else "connection_missing", 409)
        return Response(
            reply[4:], media_type="application/octet-stream", headers={"Cache-Control": "no-store"}
        )
    if path == "metrics" and req.method == "GET":
        rows = await sv.engine.stats()
        return {
            "status": "ok",
            "uptime_sec": int(time.monotonic() - sv.started),
            "active_media_sessions": len(sv.active),
            "total_sessions_started": sv.counters["started"],
            "total_sessions_stopped": sv.counters["stopped"],
            "total_sessions_failed": sv.counters["failed"],
            "total_rtp_packets": sum(r["rtp_packets"] for r in rows),
            "total_bytes": sum(r["bytes"] for r in rows),
            "orphans_cleaned_mountpoints": sv.counters["cleaned"],
            "orphans_cleaned_routes": 0,
            "redis_errors": sv.store.failures,
            "cleanup_errors": sv.counters["cleanup_errors"],
        }
    if path == "reconcile" and req.method == "POST":
        before = sv.counters["cleaned"]
        await sv.reconcile()
        return {
            "status": "ok",
            "active_sessions": len(sv.active),
            "reconciled_at": int(time.time()),
            "orphans_cleaned_routes": 0,
            "orphans_cleaned_mountpoints": sv.counters["cleaned"] - before,
        }
    if not path.startswith("sessions/"):
        raise Fault("endpoint not found", 404)
    action = path[9:]
    if req.method == "GET":
        s = sv.sessions.get(action)
        if not s or s.format_version != 1:
            raise Fault("session_not_found", 404)
        if s.active and not s.remaining:
            await sv.stop(s, "expired")
        return await sv.health(s)
    q = await body(req)
    if action == "start":
        data = LegacyStart.model_validate(q).model_dump(exclude_none=True)
        if len(data["sn"].encode()) > 127 or any(
            "|" in x or "\0" in x for x in data.values() if isinstance(x, str)
        ):
            raise Fault("invalid_request", 400)
        result, status = await sv.start(data, 1)
        return JSONResponse(result, status)
    sid, sep, verb = action.partition("/")
    s = sv.sessions.get(sid) if sep else sv.owner(q.get("sn", ""))
    verb = verb if sep else action
    if s and s.format_version != 1:
        raise Fault("session_busy")
    if verb == "stop":
        if not sep and (not q.get("sn") or not q.get("lease_id")):
            raise Fault("missing_sn_or_lease_id", 400)
        if not s or not s.active:
            return {
                "status": "success",
                "state": "stopped",
                "session_id": sid,
                "detail": "Session already stopped or absent",
            }
        if not sep and s.id not in (q["lease_id"], q.get("stream_instance_id")):
            raise Fault("session_mismatch")
        await sv.stop(s, str(q.get("reason", "user_closed"))[:64])
        return {
            "status": "success",
            "session_id": s.id,
            "state": "stopped",
            "duration_sec": s.stopped_at - s.started_at,
            "rtp_packets": s.final.get("rtp_packets", 0),
            "bytes": s.final.get("bytes", 0),
            "started_at": s.started_at,
            "stopped_at": s.stopped_at,
            "stop_reason": s.stop_reason,
        }
    if verb != "renew":
        raise Fault("endpoint not found", 404)
    if not s or s.sn != q.get("sn") or not s.active:
        raise Fault("active_session_not_found", 404)
    if "lease_expires_at" in q and s.id not in (q.get("lease_id"), q.get("stream_instance_id")):
        raise Fault("session_mismatch")
    async with sv.locks[s.id]:
        await sv.renew_locked(s, q.get("lease_expires_at", int(time.time()) + s.ttl))
    return {"status": "ok", "session_id": s.id, "ttl_sec": s.ttl}


@app.api_route("/api/{version}/media/{path:path}", methods=["GET", "POST"])
async def media(req: Request, version: str, path: str):
    sel = 2
    if version not in ("v1", "v2"):
        return JSONResponse({}, 404)
    try:
        if version == "v2":
            sel = negotiate(req)
        token = req.app.state.token
        valid = False
        for key, prefix in (("x-media-service-token", ""), ("authorization", "Bearer ")):
            values = req.headers.getlist(key)
            if len(values) == 1 and secrets.compare_digest(values[0].encode(), prefix.encode() + token):
                valid = True
        if not valid:
            raise Fault("unauthorized", 401)
        if version == "v1":
            return await legacy(service(req), req, path)
        return await modern(service(req), req, path, sel)
    except Fault as fault:
        code, status = fault.code, fault.status
    except ValidationError, ValueError, TypeError, KeyError, RecursionError:
        code, status = "invalid_payload", 400
    except OSError:
        code, status = "dependency_unavailable", 503
    if version == "v1":
        if code == "expired":
            code, status = "invalid_lease_deadline", 409
        return JSONResponse({"error": code, "detail": code}, status)
    return JSONResponse({"contract_version": 3 if sel == 3 else 2, "code": code, "message": code}, status)
