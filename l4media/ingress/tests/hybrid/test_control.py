import asyncio
import json
import secrets
import socket
import statistics
import struct
import time

import httpx
import pytest
import pytest_asyncio

from app.engine import Engine, monotonic_ms
from app.janus import Janus
from app.main import app
from app.models import CAMERA, ROOT, UNIFIED, Fault, Session, receipt, validate
from app.service import Service
from app.store import Store, decode, encode


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def fixture():
    q = json.loads((ROOT / "spec/fixtures/media_start.json").read_bytes())["payload"]
    q["lease_expires_at"] = int(time.time()) + 60
    return q


def preamble(sn):
    return b"L4RT" + struct.pack("!BBH", 1, 0, len(sn)) + sn.encode()


def frame(kind, payload):
    return struct.pack("!BBH", kind, 0, len(payload)) + payload


@pytest.mark.asyncio
async def test_real_transport_and_autonomous_expiry():
    port = free_port()
    e = Engine(port)
    try:
        with socket.socket(type=socket.SOCK_DGRAM) as udp:
            udp.bind(("127.0.0.1", 0))
            udp.settimeout(1)
            target = udp.getsockname()[1]
            sn = "socket"
            deadline = monotonic_ms() + 600
            assert (
                await e.change(
                    1, sn, generation=1, deadline=deadline, rtp=target, rtcp=target, ip="127.0.0.1"
                )
                == 0
            )
            assert await e.change(2, sn, generation=2) < 0
            with socket.create_connection(("127.0.0.1", port), timeout=1) as tcp:
                tcp.sendall(preamble(sn)[:5])
                tcp.sendall(preamble(sn)[5:] + frame(1, b"rtp"))
                assert udp.recv(10) == b"rtp"
                sr = struct.pack("!BBH6I", 0x80, 200, 6, 1, 0, 0, 0, 0, 0)
                tcp.sendall(frame(2, sr))
                report, peer = udp.recvfrom(1024)
                assert report == sr
                pli = struct.pack("!BBHII", 0x81, 206, 2, 1, 2)
                udp.sendto(pli, peer)
                assert tcp.recv(16, socket.MSG_WAITALL) == frame(2, pli)
                assert (await e.stats(sn))[0]["fresh_rtp"]
                # Stall the Python control loop, even across expiry.
                time.sleep(0.65)  # noqa: ASYNC251 - deliberately block control past its deadline
                tcp.sendall(frame(1, b"expired"))
                udp.settimeout(0.12)
                with pytest.raises(socket.timeout):
                    udp.recv(64)
                assert await e.change(3, sn, generation=1, deadline=deadline + 5000) < 0
    finally:
        await e.close()


class Streaming:
    def __init__(self):
        self.items = {}
        self.calls = []
        self.delay = False
        self.entered = asyncio.Event()
        self.resume = asyncio.Event()

    async def __call__(self, req):
        result = await self.handle(json.loads(req.content)["request"])
        return httpx.Response(200, json=result)

    async def handle(self, q):
        op = q["request"]
        key = q.get("id")
        self.calls.append(op)
        if op == "list":
            res = {"list": []}
        elif op == "create":
            assert not any(k.startswith(("video", "audio")) for k in q)
            (track,) = q["media"]
            assert track["mid"] == "v" and track["type"] == "video"
            assert track["rtcpport"] != track["port"]
            assert track["codec"] in ("h264", "h265") and track["fmtp"]
            if self.delay:
                self.entered.set()
                await self.resume.wait()
            self.items[key] = {
                "id": key,
                "pin": q.get("pin"),
                "media": [
                    {k: track[k] for k in ("type", "mid", "port", "rtcpport", "codec", "pt", "fmtp")}
                ],
            }
            res = {"streaming": "created"}
        elif op == "info":
            res = {"info": self.items[key]} if key in self.items else {"error_code": 455}
        else:
            assert op == "destroy"
            self.items.pop(key, None)
            res = {"streaming": "destroyed"}
        return {"janus": "success", "response": res}


@pytest_asyncio.fixture
async def system(monkeypatch):
    monkeypatch.setenv("JANUS_ADMIN_SECRET", secrets.token_hex())
    monkeypatch.setenv("L4MEDIA_HEVC_ENABLED", "1")
    monkeypatch.setenv("JANUS_HOST", "127.0.0.1")
    fake = Streaming()
    janus = Janus()
    await janus.http.aclose()
    janus.http = httpx.AsyncClient(transport=httpx.MockTransport(fake))
    engine = Engine(free_port())
    sv = Service(engine, janus, Store(""))
    try:
        await engine.stats()
        await janus.refresh(6200)
        yield sv, fake
    finally:
        await engine.close()
        await janus.http.aclose()


@pytest.mark.asyncio
async def test_one_outage_probe_then_bounded_recovery(system, monkeypatch):
    sv, fake = system
    for i in range(15):
        await sv.start({"session_id": str(i), "sn": f"terminal{i}", "pin": "test"}, 0)
    fake.items.clear()
    fake.calls.clear()
    handle = fake.handle

    async def offline(q):
        fake.calls.append(q["request"])
        raise httpx.ReadTimeout("unavailable")

    monkeypatch.setattr(fake, "handle", offline)
    first, second, *rest = sv.active
    first.monotonic_deadline_ms = monotonic_ms() - 1
    await sv.reconcile()
    assert fake.calls == ["list"] and not sv.janus.ready
    assert not first.active and first.cleanup and first.rtp_port not in sv.free()
    await sv.stop(second, "closed")
    assert fake.calls == ["list"] and not second.active

    monkeypatch.setattr(fake, "handle", handle)
    fake.delay = True
    async with asyncio.TaskGroup() as group:
        group.create_task(sv.reconcile())
        await asyncio.wait_for(fake.entered.wait(), 1)
        await sv.reconcile()
        assert fake.calls.count("list") == 2
        assert 1 <= fake.calls.count("create") <= 4
        victim = rest[0]
        await sv.revoke(victim, "closed")
        fake.resume.set()
    assert sv.janus.ready and len(sv.active) == 12
    assert not first.cleanup and not second.cleanup
    await sv.reconcile()
    assert set(fake.items) == {s.mountpoint_id for s in sv.active}
    assert not await sv.engine.stats(victim.route)


@pytest.mark.asyncio
async def test_recovery_stops_on_first_failed_batch(system, monkeypatch):
    sv, fake = system
    for i in range(15):
        await sv.start({"session_id": str(i), "sn": f"terminal{i}", "pin": "test"}, 0)
    fake.calls.clear()
    handle = fake.handle

    async def partial(q):
        if q["request"] == "info":
            fake.calls.append("info")
            raise httpx.ReadTimeout("lost Janus after list")
        return await handle(q)

    monkeypatch.setattr(fake, "handle", partial)
    await sv.reconcile()
    assert 1 <= fake.calls.count("info") <= 4
    assert not sv.janus.ready and len(sv.active) == 15


@pytest.mark.asyncio
async def test_contract_start_restore_stop(system):
    sv, fake = system
    app.state.service = sv
    app.state.token = secrets.token_hex().encode()
    base = "/api/v2/media/"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://localhost"
    ) as client:
        assert (await client.get(base + "capabilities")).status_code == 401
        client.headers.update({"X-Media-Service-Token": app.state.token.decode()})
        before = len(fake.calls)
        for _ in range(3):
            assert (await client.get(base + "capabilities")).json()["hevc_runtime_verified"]
        assert len(fake.calls) == before
        assert (await client.put("/routes/unknown")).status_code == 405
        assert (await client.get("/stats/unknown")).json()["state"] == "disconnected"
        q = fixture()
        start = base + "sessions/start"
        assert (await client.post(start, json=dict(q, unexpected=1))).status_code == 400
        res = await client.post(start, json=q)
        assert res.status_code == 201, res.text
        assert (await client.post(start, json=q)).status_code == 200
        s = sv.sessions[q["session_id"]]
        assert decode(encode(s), 1).identity == s.identity
        fake.items.clear()
        await sv.reconcile()
        assert s.mountpoint_id in fake.items
        bad = dict(s.identity, sn="other")
        assert (
            await client.post(base + "sessions/stop", json=dict(bad, reason="closed"))
        ).status_code == 409
        stop = await client.post(base + "sessions/stop", json=dict(s.identity, reason="closed"))
        assert stop.json()["state"] == "stopped", stop.text
        assert not fake.items
        assert (await client.post(start, json=q)).json()["state"] == "stopped"


@pytest.mark.asyncio
async def test_stop_persisted_before_janus_cleanup(system, monkeypatch):
    sv, _ = system
    q = fixture()
    await sv.start(q, 2)
    session = sv.sessions[q["session_id"]]
    saved = []
    entered, resume = asyncio.Event(), asyncio.Event()
    remove = sv.janus.remove

    async def persist(s):
        saved.append(encode(s))

    async def pause(*args):
        entered.set()
        await resume.wait()
        await remove(*args)

    monkeypatch.setattr(sv.store, "save", persist)
    monkeypatch.setattr(sv.janus, "remove", pause)
    task = asyncio.create_task(sv.stop(session, "closed"))
    try:
        await asyncio.wait_for(entered.wait(), 1)
        pending = decode(saved[-1], 1)
        assert not pending.active and pending.cleanup
    finally:
        resume.set()
        await task
    stopped = decode(saved[-1], 1)
    assert not stopped.active and not stopped.cleanup


@pytest.mark.asyncio
async def test_stop_during_start(system):
    sv, fake = system
    q = fixture()
    fake.delay = True
    task = asyncio.create_task(sv.start(q, 2))
    await asyncio.wait_for(fake.entered.wait(), 1)
    s = sv.sessions[q["session_id"]]
    stop = asyncio.create_task(sv.stop(s, "cancelled"))
    await asyncio.sleep(0.03)
    assert not s.active
    fake.resume.set()
    with pytest.raises(Fault):
        await task
    await stop
    assert not fake.items
    assert not sv.active


def test_v3_renewal_and_boot_guard():
    q = fixture()
    q["contract_version"] = 3
    q["descriptor"]["source_type"] = "camera"
    now = int(time.time())
    s = Session(
        format_version=3,
        request=q,
        mountpoint_id=1,
        rtp_port=6010,
        rtcp_port=6011,
        route_generation=2,
        created_at=now,
        renewed_at=now,
        started_at=now,
        monotonic_deadline_ms=monotonic_ms() + 31000,
    )
    expiry = q["lease_expires_at"]
    assert s.renewed(expiry - 5) == (expiry, s.monotonic_deadline_ms)
    assert s.renewed(expiry + 5) == (expiry + 5, s.monotonic_deadline_ms + 5000)
    s.monotonic_deadline_ms = monotonic_ms() - 1
    with pytest.raises(Fault):
        s.renewed(expiry)


def test_negative_schema():
    q = fixture()
    validate(2, "media_start", q)
    with pytest.raises(Fault):
        validate(2, "media_start", dict(q, extra=1))


@pytest.mark.asyncio
async def test_contract_selection_and_format_conflict(system):
    sv, fake = system
    app.state.service = sv
    app.state.token = secrets.token_hex().encode()
    q = fixture()
    q.update(contract_version=3)
    q["descriptor"].update(contract_version=3)
    validate(3, "media_start", q)
    path = "/api/v2/media/sessions/start"
    header = ("X-L4-Media-Contract", UNIFIED)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://localhost"
    ) as client:
        client.headers.update({"Authorization": "Bearer " + app.state.token.decode()})
        for headers in (
            [header, header],
            [header, ("X-L4-Camera-Contract", CAMERA)],
            [header, ("X-L4-Camera-Cadence", "unknown")],
            [("X-L4-Media-Contract", "unknown")],
        ):
            assert (await client.post(path, json=q, headers=headers)).status_code == 422
        client.headers.update(dict([header]))
        assert (await client.post(path, content=b'{"sn":1,"sn":2}')).status_code == 400
        created = await client.post(path, json=q)
        assert created.status_code == 201, created.text
        s = sv.sessions[q["session_id"]]
        assert decode(encode(s), 1).monotonic_deadline_ms == s.monotonic_deadline_ms
        record = json.loads(encode(s))
        record["monotonic_boot_id"] = "previous-boot"
        with pytest.raises(ValueError):
            decode(json.dumps(record), 1)
        fake.items[s.mountpoint_id]["media"][0]["fmtp"] = "other"
        before = fake.calls.count("destroy")
        assert (await client.post(path, json=q)).status_code == 409
        await sv.stop(s, "user_closed")
        assert fake.calls.count("destroy") == before and s.cleanup
        assert s.rtp_port not in sv.free()
        fake.items.clear()
        await sv.reconcile()
        assert s.rtp_port in sv.free()


@pytest.mark.asyncio
async def test_legacy_session_identity_and_auth(system):
    sv, _ = system
    app.state.service = sv
    app.state.token = secrets.token_hex().encode()
    base = "/api/v1/media/sessions/"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://localhost"
    ) as client:
        q = {
            "session_id": "lease",
            "sn": "term",
            "device_id": 123,
            "operation_id": "start",
            "pin": secrets.token_hex(8),
            "lease_expires_at": int(time.time()) + 60,
        }
        assert (await client.post(base + "start", json=q)).status_code == 401
        client.headers.update({"X-Media-Service-Token": app.state.token.decode()})
        assert (await client.post(base + "start", json=q)).status_code == 201
        assert (await client.post(base + "start", json=q)).status_code == 200
        assert (await client.post(base + "start", json=dict(q, session_id="other"))).status_code == 409
        assert (await client.get(base + "lease")).json()["mountpoint_id"] == 123
        renew = {"sn": "term", "lease_id": "other", "lease_expires_at": int(time.time()) + 50}
        assert (await client.post(base + "renew", json=renew)).status_code == 409
        assert (await client.post(base + "stop", json=renew)).status_code == 409
        renew.update(lease_id="lease")
        assert (await client.post(base + "renew", json=renew)).status_code == 200
        assert (await client.post(base + "stop", json=renew)).json()["state"] == "stopped"
        assert not sv.active


def test_desktop_renew_vectors(monkeypatch):
    cases = json.loads((ROOT / "tests/fixtures/desktop-renew-vectors.json").read_bytes())["vectors"]
    for v in cases:
        q = v["request"]["body"]
        validate(3, "media_renew", q)
        monkeypatch.setattr("app.models.monotonic_ms", lambda v=v: v["receipt_monotonic_ms"])
        monkeypatch.setattr("app.models.time.time_ns", lambda v=v: v["receipt_utc_seconds"] * 10**9)
        assert receipt(q["lease_expires_at"]) == v["expected_deadline_monotonic_ms"]


def test_camera_fixtures():
    cases = list((ROOT / "spec/camera-v1/fixtures").glob("*.json"))
    assert cases
    from app.models import SCHEMAS

    root = SCHEMAS[1]
    schema = root.schema
    assert isinstance(schema, dict)
    for path in cases:
        item = json.loads(path.read_bytes())
        validator = root.evolve(schema=schema["$defs"][item["definition"]])
        assert validator.is_valid(item["payload"]) == item["valid"], path


@pytest.mark.asyncio
async def test_camera_epoch_fence_and_duplicate(system):
    sv, _ = system
    e = sv.engine
    sn = "camera"
    with socket.socket(type=socket.SOCK_DGRAM) as receiver:
        receiver.bind(("127.0.0.1", 0))
        receiver.settimeout(0.3)
        port = receiver.getsockname()[1]
        with socket.create_connection(("127.0.0.1", e.port), timeout=1) as old:
            old.sendall(preamble(sn))
            for _ in range(50):
                if await e.stats(sn):
                    break
                await asyncio.sleep(0.01)
            assert await e.stats(sn)
            assert (
                await e.change(
                    1,
                    sn,
                    generation=27,
                    deadline=monotonic_ms() + 4000,
                    version=3,
                    camera=True,
                    rtp=port,
                    rtcp=port,
                    ip="127.0.0.1",
                )
                == 1
            )
            assert old.recv(1) == b""
            with socket.create_connection(("127.0.0.1", e.port), timeout=1) as fresh:
                fresh.sendall(preamble(sn) + frame(1, b"new"))
                assert receiver.recv(32) == b"new"
                assert await e.change(2, sn, generation=26) < 0
                assert await e.change(2, sn, generation=27) == 1
                assert fresh.recv(1) == b""


@pytest.mark.asyncio
async def test_capacity_and_stats(system):
    sv, _ = system
    writers = []
    try:
        for i in range(96):
            sn = f"capacity-{i}"
            await sv.start({"sn": sn, "session_id": sn, "pin": secrets.token_hex(8)}, 1)
            _, sender = await asyncio.open_connection("127.0.0.1", sv.engine.port)
            writers.append(sender)
            sender.write(preamble(sn) + frame(3, b""))
            await sender.drain()
            if len(writers) in (16, 48, 96):
                async with asyncio.timeout(3):
                    while True:
                        rows = await sv.engine.stats()
                        if sum(row["keepalive_packets"] for row in rows) == len(writers):
                            break
                        await asyncio.sleep(0.01)
                assert len({row["sn"] for row in rows}) == len(writers)
        assert not sv.free()
        with pytest.raises(Fault) as busy:
            await sv.start({"sn": "full", "session_id": "full"}, 1)
        assert busy.value.status == 503
        await sv.stop(sv.active[0], "closed")
        assert len(sv.free()) == 1
    finally:
        for writer in writers:
            writer.close()
        await asyncio.gather(*(w.wait_closed() for w in writers))


@pytest.mark.asyncio
async def test_unrelated_stream_during_control_pause(system):
    service, streaming = system
    port = service.engine.port
    sn = "independent"
    with socket.socket(type=socket.SOCK_DGRAM) as receiver:
        receiver.bind(("127.0.0.1", 0))
        receiver.setblocking(False)
        target = receiver.getsockname()[1]
        await service.engine.change(
            1, sn, generation=77, deadline=monotonic_ms() + 10000, rtp=target, rtcp=target, ip="127.0.0.1"
        )
        _, sender = await asyncio.open_connection("127.0.0.1", port)
        try:
            sender.write(preamble(sn))

            async def sample():
                loop = asyncio.get_running_loop()
                delays = []
                for i in range(120):
                    payload = i.to_bytes(4, "big") + bytes(1196)
                    start = time.perf_counter()
                    sender.write(frame(1, payload))
                    await sender.drain()
                    assert await asyncio.wait_for(loop.sock_recv(receiver, 1400), 1) == payload
                    delays.append((time.perf_counter() - start) * 1000)
                    await asyncio.sleep(0.003)
                return statistics.quantiles(delays, n=100)[98]

            baseline = await sample()
            streaming.delay = True
            q = fixture()
            task = asyncio.create_task(service.start(q, 2))
            await asyncio.wait_for(streaming.entered.wait(), 1)
            asyncio.get_running_loop().call_later(0.5, streaming.resume.set)
            delayed = await sample()
            await task
            print(f"local RTP roundtrip p99 ms baseline={baseline:.2f} delayed={delayed:.2f}")
            assert delayed - baseline < 20
            row = (await service.engine.stats(sn))[0]
            assert row["rtp_packets"] == 240
            assert not row["send_errors"]
        finally:
            sender.close()
            await sender.wait_closed()


async def until(condition, seconds=2):
    async with asyncio.timeout(seconds):
        while not condition():
            await asyncio.sleep(0.01)


@pytest.mark.asyncio
async def test_transport_edges_without_polling(system, monkeypatch):
    sv, _ = system
    q = fixture()
    app.state.service = sv
    await sv.start(q, 0)
    s = sv.sessions[q["session_id"]]
    reads, saves = [], []
    original = sv.engine.stats

    async def tracked(sn=""):
        reads.append(sn)
        return await original(sn)

    async def persist(session):
        saves.append(session.state)
        if len(saves) == 1:
            raise Fault("redis_unavailable", 503)

    monkeypatch.setattr(sv.engine, "stats", tracked)
    monkeypatch.setattr(sv.store, "save", persist)
    async with asyncio.TaskGroup() as group:
        listener = group.create_task(sv.media_events())
        watchdog = group.create_task(sv.watchdog())
        with socket.create_connection(("127.0.0.1", sv.engine.port), timeout=1) as tcp:
            tcp.sendall(preamble(s.route) + frame(1, b"a") * 12)
            await until(lambda: s.state == 2 and not sv.dirty)
            assert saves == [2, 2]
            assert sv.counters["media_live"] == 1
            tcp.sendall(frame(3, b""))
            await until(lambda: sv.counters["media_stale"] == 1, 12)
            assert not reads
            assert not (await sv.health(s))["transport"]["rtp_fresh"]
            tcp.sendall(frame(1, b"b"))
            await until(lambda: sv.counters["media_live"] == 2)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://localhost"
            ) as client:
                for instance, expected in [(s.identity["stream_instance_id"], True), ("previous", False)]:
                    result = await client.get(
                        "/stats/" + s.route, headers={"X-Media-Stream-Instance": instance}
                    )
                    assert ("session" in result.json()) == expected
        await until(lambda: sv.counters["media_disconnected"] == 1)
        assert s.state == 2 and saves == [2, 2]
        assert reads == [s.route] * 3
        listener.cancel()
        watchdog.cancel()


@pytest.mark.asyncio
async def test_event_generation_and_deadline(system, monkeypatch):
    sv, _ = system
    q = fixture()
    await sv.start(q, 0)
    s = sv.sessions[q["session_id"]]

    async def events():
        yield s.route, s.route_generation - 1, 8, "live"
        yield s.route, s.route_generation, 10, "disconnected"
        yield s.route, s.route_generation, 9, "live"
        yield s.route, s.route_generation, 10, "disconnected"

    monkeypatch.setattr(sv.engine, "events", events)
    await sv.media_events()
    assert s.state == 1 and sv.counters["media_disconnected"] == 1
    s.monotonic_deadline_ms = monotonic_ms() + 150
    async with asyncio.TaskGroup() as group:
        task = group.create_task(sv.watchdog())
        await asyncio.sleep(0.03)
        s.monotonic_deadline_ms += 300
        await asyncio.sleep(0.2)
        assert s.active
        await until(lambda: not s.active and not s.cleanup and not sv.dirty)
        assert s.stop_reason == "expired"
        task.cancel()
