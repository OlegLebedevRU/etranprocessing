"""Transactional Redis projection, compatible with v1 pipe records and v2/v3 JSON."""

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from typing import Any

from redis.asyncio import Redis
from redis.exceptions import RedisError

from .models import BOOT, Fault, Session, receipt, validate

log = logging.getLogger(__name__)


def encode(s: Session) -> str:
    if s.format_version > 1:
        return s.model_dump_json()
    return "|".join(
        map(
            str,
            (
                s.id,
                s.request.get("operation_id", ""),
                s.sn,
                s.request.get("device_id", 0),
                s.mountpoint_id,
                s.rtp_port,
                s.rtcp_port,
                s.pin or "-",
                s.state,
                s.ttl,
                s.created_at,
                s.started_at,
                s.renewed_at,
            ),
        )
    )


def decode(value: str, gen: int) -> Session:
    if value.startswith("{"):
        record = json.loads(value)
        q = record["request"]
        version = record["format_version"]
        if version not in (2, 3) or q["contract_version"] != version:
            raise ValueError("version")
        validate(1 if "camera_contract_revision" in q["descriptor"] else version, "media_start", q)
        if version == 3 and record.get("monotonic_boot_id") != BOOT:
            raise ValueError("different kernel boot")
        if version == 2 and record["state"] in (1, 2):
            record["monotonic_deadline_ms"] = receipt(q["lease_expires_at"])
            record["monotonic_boot_id"] = BOOT
        return Session.model_validate(record)
    sid, op, sn, device, mid, rtp, rtcp, pin, state, ttl, created, started, *rest = value.split("|")
    renewed = int(rest[0] if rest else started)
    expiry = renewed + int(ttl)
    return Session(
        format_version=1,
        request={
            "session_id": sid,
            "operation_id": op,
            "sn": sn,
            "device_id": int(device),
            "pin": "" if pin == "-" else pin,
            "lease_expires_at": expiry,
        },
        mountpoint_id=int(mid),
        rtp_port=int(rtp),
        rtcp_port=int(rtcp),
        state=int(state),
        route_generation=gen,
        created_at=int(created),
        started_at=int(started),
        renewed_at=renewed,
        monotonic_deadline_ms=receipt(expiry),
    )


class Store:
    def __init__(self, url: str):
        self.db: Any = (
            Redis.from_url(
                url, decode_responses=True, socket_timeout=1, socket_connect_timeout=1, max_connections=16
            )
            if url
            else None
        )
        self.failures = 0

    async def restore(self) -> AsyncIterator[Session]:
        if not self.db:
            return
        i = 0
        async for key in self.db.scan_iter(match="media:session:*", count=64):
            value = await self.db.get(key)
            if not value:
                continue
            i += 1
            try:
                s = decode(value, i)
                if key != "media:session:" + s.id or not s.sn or len(s.sn.encode()) > 127:
                    continue
                if s.active:
                    owners = await self.db.mget(
                        "media:session-by-sn:" + s.route, f"media:mountpoint:{s.mountpoint_id}"
                    )
                    if owners != [s.id, s.id] or not 0 < s.remaining <= 7200:
                        continue
                yield s
            except KeyError, ValueError, TypeError, Fault:
                log.warning("Skipped invalid or expired Redis projection")

    async def save(self, s: Session):
        if not self.db:
            return
        key = "media:session:" + s.id
        sn = "media:session-by-sn:" + s.route
        mid = f"media:mountpoint:{s.mountpoint_id}"
        route = "media:route:" + s.route
        try:
            async with asyncio.timeout(1.5), self.db.pipeline(transaction=True) as p:
                await p.watch(key, sn, mid)
                old, a, b = await p.mget(key, sn, mid)
                if old and old.startswith("{"):
                    previous = json.loads(old)
                    if previous["route_generation"] != s.route_generation or (
                        previous["state"] == 4 and s.active
                    ):
                        raise Fault("conflict")
                if s.active and (a not in (None, s.id) or b not in (None, s.id)):
                    raise Fault("conflict")
                ttl = s.remaining + 60 if s.active else 120
                p.multi()
                p.set(key, encode(s), ex=ttl)
                if s.active:
                    p.set(sn, s.id, ex=ttl)
                    p.set(mid, s.id, ex=ttl)
                    p.set(route, f"{s.rtp_port}:{s.rtcp_port}:{s.mountpoint_id}", ex=ttl)
                else:
                    if a == s.id:
                        p.delete(sn, route)
                    if b == s.id:
                        p.delete(mid)
                await p.execute()
        except RedisError, TimeoutError, ValueError, KeyError:
            self.failures += 1
            raise Fault("redis_unavailable", 503) from None
