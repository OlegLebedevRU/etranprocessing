import asyncio
import logging
import secrets
import time
from collections import Counter
from contextlib import suppress

from .engine import Data, Engine, monotonic_ms
from .janus import Janus, mount
from .models import Fault, Session, receipt, route_key
from .store import Store

log = logging.getLogger(__name__)


class Service:
    def __init__(self, engine: Engine, janus: Janus, store: Store):
        self.engine, self.janus, self.store = engine, janus, store
        self.sessions: dict[str, Session] = {}
        self.locks: dict[str, asyncio.Lock] = {}
        self.generation = 0
        self.started = time.monotonic()
        self.counters: Counter[str] = Counter()
        self.probe_port = 0
        self.inflight = 0
        self.dirty: set[str] = set()
        self.wake = asyncio.Event()
        self.reconciling = asyncio.Lock()

    @property
    def active(self) -> list[Session]:
        return [s for s in self.sessions.values() if s.active]

    def occupied(self) -> set[int]:
        return (
            {p for s in self.sessions.values() if s.active or s.cleanup for p in (s.rtp_port, s.rtcp_port)}
            | {self.probe_port, self.probe_port + 1}
            | {
                p
                for spec in self.janus.pending.values()
                for track in spec["media"]
                for p in (track["port"], track["rtcpport"])
            }
        )

    def free(self) -> list[int]:
        used = self.occupied()
        return [p for p in range(6010, 6201, 2) if p not in used and p + 1 not in used]

    def owner(self, sn: str) -> Session | None:
        return next((s for s in self.active if s.route == sn), None)

    def register(self, s: Session):
        if len(self.sessions) >= 128:
            retired = next(
                (
                    x
                    for x in self.sessions.values()
                    if not x.active
                    and not x.cleanup
                    and not self.locks[x.id].locked()
                    and x.id not in self.dirty
                ),
                None,
            )
            if not retired:
                raise Fault("capacity_exhausted", 503)
            del self.sessions[retired.id], self.locks[retired.id]
        self.sessions[s.id] = s
        self.wake.set()
        self.locks[s.id] = asyncio.Lock()
        self.generation = max(self.generation, s.route_generation)

    async def restore(self):
        async for s in self.store.restore():
            if s.id in self.sessions:
                continue
            if s.active and (
                self.owner(s.route)
                or {s.rtp_port, s.rtcp_port} & self.occupied()
                or any(a.mountpoint_id == s.mountpoint_id for a in self.active)
            ):
                raise RuntimeError("conflicting media projections")
            self.register(s)
        await self.reconcile()

    async def save(self, s: Session):
        self.dirty.add(s.id)
        previous = s.state, s.cleanup
        await self.store.save(s)
        if previous == (s.state, s.cleanup):
            self.dirty.discard(s.id)

    async def attach(self, s: Session, new: bool = False, *, ip: str = ""):
        try:
            ip = ip or await self.janus.resolve()
        except OSError as exc:
            raise Fault("janus_unavailable", 502) from exc
        spec = mount(s)
        await self.janus.ensure(ip, spec, new=new)
        if not s.active or not s.remaining:
            raise Fault("expired", 410)
        if ip != s.ip:
            if s.ip and s.camera:
                raise Fault("camera_reconnect_required", 503)
            rc = await self.engine.change(
                1,
                s.route,
                generation=s.route_generation,
                deadline=s.monotonic_deadline_ms,
                version=s.format_version,
                camera=s.camera,
                rtp=s.rtp_port,
                rtcp=s.rtcp_port,
                ip=ip,
            )
            if rc < 0:
                raise Fault("expired", 410)
            s.ip = ip

    async def cleanup(self, s: Session):
        if not s.cleanup or not self.janus.ready:
            return
        try:
            await self.janus.remove(await self.janus.resolve(), mount(s))
            s.cleanup = False
            self.counters["cleaned"] += 1
        except Fault, OSError:
            self.counters["cleanup_errors"] += 1

    async def revoke(self, s: Session, reason: str):
        if not s.active:
            return
        s.state = 4
        s.cleanup = True
        s.stop_reason = "ttl_expired" if reason == "expired" and s.format_version == 1 else reason
        s.stopped_at = int(time.time())
        self.dirty.add(s.id)
        self.wake.set()
        await self.engine.change(2, s.route, generation=s.route_generation)
        self.counters["stopped"] += 1

    async def finish_stop(self, s: Session):
        # A crash while Janus is responding must not revive the route on restart.
        if s.id in self.dirty:
            with suppress(Fault):
                await self.save(s)
        if s.cleanup:
            await self.cleanup(s)
            if not s.cleanup and s.format_version > 1:
                self.dirty.add(s.id)
                self.wake.set()
        if s.id in self.dirty:
            await self.save(s)

    async def stop(self, s: Session, reason: str):
        if s.active:
            rows = await self.engine.stats(s.route)
            if s.active and rows:
                s.final = rows[0]
            await self.revoke(s, reason)
        async with self.locks[s.id]:
            await self.finish_stop(s)

    async def start(self, q: Data, selection: int) -> tuple[Data, int]:
        version = q.get("contract_version", 1)
        sn = q["sn"] if version == 1 else q["publisher"]["sn"]
        key = route_key(q)
        sid = q["session_id"]
        current = self.owner(key)
        if current and not current.remaining:
            await self.stop(current, "expired")
        old = self.sessions.get(sid)
        if old:
            if (
                old.format_version != version
                or old.sn != sn
                or any(
                    q.get(k) != old.request.get(k)
                    for k in ("lease_id", "publisher", "descriptor", "operation_id")
                    if version > 1 or q.get(k)
                )
                or ("pin" in q and q["pin"] != old.pin)
            ):
                raise Fault("conflict")
            async with self.locks[sid]:
                if old.active and old.remaining:
                    await self.attach(old)
                    if version == 1 and "lease_expires_at" in q:
                        await self.renew_locked(old, q["lease_expires_at"])
                elif old.active:
                    raise Fault("expired", 410)
                return old.response(), 200
        if version > 1:
            if any(
                s.format_version > 1
                and (
                    s.request["operation_id"] == q["operation_id"]
                    or s.request["publisher"]["stream_instance_id"] == q["publisher"]["stream_instance_id"]
                )
                for s in self.sessions.values()
            ):
                raise Fault("conflict")
            if not self.janus.supports(selection, q["descriptor"]["tracks"][0]):
                raise Fault("unsupported", 422)
        if self.owner(key):
            raise Fault("session_busy" if version == 1 else "conflict")
        if self.inflight >= 8:
            raise Fault("busy", 503)
        now = int(time.time())
        if version == 1:
            q.setdefault("lease_expires_at", now + min(7200, max(10, q.get("ttl_sec") or 600)))
        elif not q.get("pin"):
            q["pin"] = secrets.token_hex(24)
        deadline = receipt(q["lease_expires_at"])
        free = self.free()
        rtp = q.get("rtp_port") if version == 1 else None
        rtcp = q.get("rtcp_port") if version == 1 else None
        if not rtp or not rtcp:
            if not free:
                raise Fault("port_exhaustion" if version == 1 else "capacity_exhausted", 503)
            rtp, rtcp = free[0], free[0] + 1
        mid = q.get("device_id") or rtp if version == 1 else rtp
        if (
            rtp == rtcp
            or {rtp, rtcp} & self.occupied()
            or any(x.mountpoint_id == mid and (x.active or x.cleanup) for x in self.sessions.values())
        ):
            raise Fault("conflict")
        s = Session(
            format_version=version,
            request=q,
            mountpoint_id=mid,
            rtp_port=rtp,
            rtcp_port=rtcp,
            route_generation=self.generation + 1,
            created_at=now,
            renewed_at=now,
            started_at=now,
            monotonic_deadline_ms=deadline,
            state=2 if version == 1 else 1,
        )
        self.register(s)
        self.inflight += 1
        try:
            async with self.locks[sid]:
                try:
                    await self.attach(s, new=True)
                    await self.save(s)
                    if not s.active or not s.remaining:
                        raise Fault("expired", 410)
                except (Fault, OSError, asyncio.CancelledError) as exc:
                    self.counters["failed"] += 1
                    await self.revoke(s, "start_failed")
                    if isinstance(exc, Fault) and exc.code == "conflict":
                        s.cleanup = False
                    with suppress(Fault):
                        await self.finish_stop(s)
                    raise
                self.counters["started"] += 1
                return s.response(), 201
        finally:
            self.inflight -= 1

    async def renew_locked(self, s: Session, expiry: int):
        expiry, deadline = s.renewed(expiry)
        candidate = s.model_copy(deep=True)
        candidate.request["lease_expires_at"] = expiry
        candidate.monotonic_deadline_ms = deadline
        candidate.renewed_at = int(time.time())
        await self.store.save(candidate)
        if (
            not s.active
            or not s.remaining
            or await self.engine.change(3, s.route, generation=s.route_generation, deadline=deadline) < 0
        ):
            await self.revoke(s, "expired")
            await self.save(s)
            raise Fault("expired", 410)
        s.request = candidate.request
        if deadline < s.monotonic_deadline_ms:
            self.wake.set()
        s.monotonic_deadline_ms = deadline
        s.renewed_at = candidate.renewed_at

    async def health(self, s: Session) -> Data:
        rows = await self.engine.stats(s.route) if s.active else []
        row = (
            rows[0]
            if (
                rows
                and s.active
                and s.remaining
                and rows[0]["rtp_port"] == s.rtp_port
                and rows[0]["route_generation"] == s.route_generation
            )
            else {}
        )
        response = s.response(row)
        if s.format_version == 1 and s.active:
            response["media_state"] = (
                "live" if row.get("fresh_rtp") else "stale" if row.get("last_rtp_at") else "waiting_media"
            )
            response["idle_sec"] = row.get("idle_sec")
        return response

    async def shutdown(self):
        # Revoke all local destinations before any external cleanup can stall.
        active = self.active
        for s in active:
            await self.revoke(s, "server_shutdown")

        async def finish(s: Session):
            with suppress(Fault):
                await self.finish_stop(s)

        with suppress(TimeoutError):
            async with asyncio.timeout(6):
                await asyncio.gather(*(finish(s) for s in active))

    async def recover(self, s: Session):
        lock = self.locks.get(s.id)
        if not lock or lock.locked() or self.sessions.get(s.id) is not s:
            return
        async with lock:
            try:
                if s.active and not s.remaining:
                    await self.revoke(s, "expired")
                if s.cleanup:
                    await self.finish_stop(s)
                elif s.active:
                    await self.attach(s, ip=self.janus.ip)
            except (Fault, OSError) as exc:
                self.counters["recovery_errors"] += 1
                if isinstance(exc, Fault) and exc.status in (409, 410, 503) and s.active:
                    await self.revoke(s, "reconnect_required")

    async def reconcile(self):
        if self.reconciling.locked():
            return
        async with self.reconciling:
            for s in self.active:
                if not s.remaining:
                    await self.revoke(s, "expired")
            try:
                free = self.free()
                self.probe_port = free[-1] if free and (not self.active or not self.janus.profiles) else 0
                await self.janus.refresh(self.probe_port)
            except Fault, OSError:
                self.janus.ready = False
                self.counters["refresh_errors"] += 1
                return
            finally:
                self.probe_port = 0

            pending = [s for s in self.sessions.values() if s.active or s.cleanup]
            for i in range(0, len(pending), 4):
                if i:
                    await asyncio.sleep(0.1)
                if not self.janus.ready:
                    break
                async with asyncio.TaskGroup() as group:
                    for s in pending[i : i + 4]:
                        group.create_task(self.recover(s))

    async def maintenance(self):
        while True:
            await asyncio.sleep(30 if self.janus.ready else 3)
            await self.reconcile()

    async def media_events(self):
        async for route, generation, epoch, state in self.engine.events():
            s = self.owner(route)
            if not s or generation != s.route_generation or not s.remaining:
                continue
            if epoch < s._transport[0] or s._transport == (epoch, state):
                continue
            s._transport = epoch, state
            self.counters["media_" + state] += 1
            # Session activation is durable. Transient transport changes are not.
            if state == "live" and s.state == 1:
                s.state = 2
                self.dirty.add(s.id)
                self.wake.set()

    async def watchdog(self):
        while True:
            self.wake.clear()
            for s in self.active:
                if not s.remaining:
                    await self.revoke(s, "expired")
            for sid in tuple(self.dirty):
                if sid not in self.dirty:
                    continue
                lock = self.locks[sid]
                if not lock.locked():
                    async with lock:
                        s = self.sessions[sid]
                        with suppress(Fault):
                            if s.cleanup:
                                await self.finish_stop(s)
                            else:
                                await self.save(s)
            # New sessions and shorter leases wake us. A longer lease only
            # needs a cheap recheck at its former deadline.
            deadline = min((s.monotonic_deadline_ms for s in self.active), default=None)
            delay = max(0, deadline - monotonic_ms()) / 1000 if deadline is not None else None
            if self.dirty:
                delay = min(delay, 0.5) if delay is not None else 0.5
            with suppress(TimeoutError):
                async with asyncio.timeout(delay):
                    await self.wake.wait()
