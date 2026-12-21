"""Socket regressions for the session-only media engine."""

import asyncio
import os
import socket
import struct

import pytest
import pytest_asyncio

from app.debug import report
from app.engine import Engine, monotonic_ms


@pytest_asyncio.fixture
async def listener(request, monkeypatch):
    monkeypatch.setenv("L4MEDIA_RTP_PACING", getattr(request, "param", "1"))
    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        port = reserve.getsockname()[1]
    engine = Engine(port)
    try:
        await engine.stats()
        yield engine
    finally:
        await engine.close()


def header(sn):
    return b"L4RT" + struct.pack("!BBH", 1, 0, len(sn)) + sn.encode()


async def wait_stats(e, sn):
    async with asyncio.timeout(1):
        while True:
            rows = await e.stats(sn)
            if rows:
                return rows[0]
            await asyncio.sleep(0.005)


@pytest.mark.asyncio
async def test_trace_bounded_window_and_expiry(listener):
    e = listener
    sn = "trace"
    with socket.socket(type=socket.SOCK_DGRAM) as receiver:
        receiver.bind(("127.0.0.1", 0))
        receiver.settimeout(1)
        p = receiver.getsockname()[1]
        await e.change(1, sn, generation=1, rtp=p, ip="127.0.0.1", deadline=monotonic_ms() + 30000)
        with socket.create_connection(("127.0.0.1", e.port), timeout=1) as tcp:
            tcp.sendall(header(sn))
            epoch = (await wait_stats(e, sn))["connection_epoch"]

            async def trace(op=4, seconds=60):
                reply = await e.exchange(op, "", deadline=epoch, version=seconds)
                return struct.unpack_from("=i", reply)[0], reply[4:]

            assert await trace() == (0, b"")
            assert await trace(5, 301) == (-2, b"")
            assert await trace(5) == (0, b"")
            assert await trace(5) == (-2, b"")
            assert report((await trace())[1])["window"]["frames"] == 0
            for i in range(1027):
                seq = (65530 + i + int(i == 1026)) & 65535
                packet = struct.pack("!BBHII", 128, 225, seq, (i * 4500 - 30000) & 0xFFFFFFFF, 1)
                tcp.sendall(struct.pack("!BBH", 1, 0, len(packet)) + packet)
                assert receiver.recv(64) == packet
            status, data = await trace()
            assert status == 1
            result = report(data, True)
            assert result["total_markers"] == 1027
            assert result["window"]["frames"] == 1024
            assert result["window"]["rtp_step"]["p100"] == 4500
            assert result["window"]["sequence_or_ssrc_changes"] == 1
            assert all(row[1] >= row[0] for row in result["frames"])
            assert await trace(6) == (0, b"")
            assert await trace() == (0, b"")
            assert await trace(5, 1) == (0, b"")
            await asyncio.sleep(1.1)
            assert await trace() == (0, b"")
            assert await trace(5) == (0, b"")
            await e.change(2, sn, generation=1)
            assert await trace() == (-1, b"")
            await e.change(1, sn, generation=2, rtp=p, ip="127.0.0.1", deadline=monotonic_ms() + 30000)
            assert await trace() == (0, b"")


@pytest.mark.asyncio
async def test_malformed_preambles(listener):
    for data in (b"BAD!" + bytes(4), header(""), header("a\0b"), header("a") + b"\x01\x00\xff\xff"):
        reader, writer = await asyncio.open_connection("127.0.0.1", listener.port)
        writer.write(data)
        await writer.drain()
        assert await asyncio.wait_for(reader.read(1), 1) == b""
        writer.close()
        await writer.wait_closed()


@pytest.mark.asyncio
async def test_dynamic_route_and_epoch(listener):
    e = listener
    sn = "epoch"
    with socket.socket(type=socket.SOCK_DGRAM) as receiver:
        receiver.bind(("127.0.0.1", 0))
        receiver.settimeout(1)
        p = receiver.getsockname()[1]
        with socket.create_connection(("127.0.0.1", e.port), timeout=1) as first:
            rtp = b"\x01\0\0\x01A"
            first.sendall(header(sn) + rtp)
            row = await wait_stats(e, sn)
            assert not row["fresh_rtp"] and row["unrouted_packets"] == 1
            assert (
                await e.change(
                    1, sn, generation=42, rtp=p, rtcp=p, ip="127.0.0.1", deadline=monotonic_ms() + 30000
                )
                == 1
            )
            first.sendall(rtp)
            assert receiver.recv(8) == b"A"
            with socket.create_connection(("127.0.0.1", e.port), timeout=1) as second:
                second.sendall(header(sn) + rtp)
                assert first.recv(1) == b""
                assert receiver.recv(8) == b"A"
                latest = await wait_stats(e, sn)
                assert latest["connection_epoch"] > row["connection_epoch"]
                assert latest["rtp_packets"] == 1 and latest["fresh_rtp"]


@pytest.mark.asyncio
async def test_feedback_isolation(listener):
    e = listener
    clients = []
    receivers = []
    peers = []
    try:
        for index in range(2):
            sn = f"feedback{index}"
            udp = socket.socket(type=socket.SOCK_DGRAM)
            receivers.append(udp)
            udp.bind(("127.0.0.1", 0))
            udp.settimeout(1)
            p = udp.getsockname()[1]
            await e.change(
                1, sn, generation=index + 1, deadline=monotonic_ms() + 20000, rtp=p, rtcp=p, ip="127.0.0.1"
            )
            client = socket.create_connection(("127.0.0.1", e.port), timeout=1)
            clients.append(client)
            sr = struct.pack("!BBH6I", 0x80, 200, 6, 1, 0, 0, 0, 0, 0)
            client.sendall(header(sn) + struct.pack("!BBH", 2, 0, len(sr)) + sr)
            data, peer = udp.recvfrom(1024)
            assert data == sr
            peers.append(peer)
            stats = await wait_stats(e, sn)
            assert not stats["fresh_rtp"] and not stats["rtp_packets"]
        assert peers[0] != peers[1]
        for i in range(2):
            pli = struct.pack("!BBHII", 0x81, 206, 2, 1, i + 5)
            receivers[i].sendto(pli, peers[i])
            assert clients[i].recv(16, socket.MSG_WAITALL) == struct.pack("!BBH", 2, 0, len(pli)) + pli
    finally:
        for sock in clients + receivers:
            sock.close()


@pytest.mark.asyncio
async def test_keepalive_does_not_refresh_rtp(listener, monkeypatch):
    e = listener
    with socket.socket(type=socket.SOCK_DGRAM) as udp:
        udp.bind(("127.0.0.1", 0))
        udp.settimeout(1)
        p = udp.getsockname()[1]
        await e.change(
            1, "idle", generation=4, deadline=monotonic_ms() + 30000, rtp=p, rtcp=p, ip="127.0.0.1"
        )
        with socket.create_connection(("127.0.0.1", e.port), timeout=1) as client:
            client.sendall(header("idle") + b"\1\0\0\1A")
            assert udp.recv(8) == b"A"
            before = await wait_stats(e, "idle")
            assert before["fresh_rtp"]
            future = monotonic_ms() + 12000
            monkeypatch.setattr("app.engine.monotonic_ms", lambda: future)
            client.sendall(b"\3\0\0\0")
            async with asyncio.timeout(1):
                while not (row := await wait_stats(e, "idle"))["keepalive_packets"]:
                    await asyncio.sleep(0.005)
            assert not row["fresh_rtp"] and row["media_state"] == "stale"


@pytest.mark.asyncio
async def test_two_channels_same_terminal(listener):
    e = listener
    with socket.socket(type=socket.SOCK_DGRAM) as camera, socket.socket(type=socket.SOCK_DGRAM) as screen:
        for i, (udp, key) in enumerate(((camera, "unit"), (screen, "unit:desktop")), 1):
            udp.bind(("127.0.0.1", 0))
            udp.settimeout(1)
            port = udp.getsockname()[1]
            await e.change(
                1,
                key,
                generation=i,
                version=3,
                camera=i == 1,
                deadline=monotonic_ms() + 20000,
                rtp=port,
                rtcp=port,
                ip="127.0.0.1",
            )
        frame = b"\1\0\0\1"
        with (
            socket.create_connection(("127.0.0.1", e.port), timeout=1) as first,
            socket.create_connection(("127.0.0.1", e.port), timeout=1) as second,
        ):
            first.sendall(header("unit") + frame + b"A")
            assert camera.recv(8) == b"A"
            second.sendall(b"L4RT\2\1\0\4unit" + frame + b"B")
            assert screen.recv(8) == b"B"
            await e.change(2, "unit:desktop", generation=2)
            first.sendall(frame + b"C")
            assert camera.recv(8) == b"C"


@pytest.mark.asyncio
@pytest.mark.parametrize("listener", ["1", "0"], indirect=True)
async def test_burst_order_and_quiet_path(listener):

    sn = "burst:desktop"
    with socket.socket(type=socket.SOCK_DGRAM) as receiver:
        receiver.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 2**20)
        receiver.bind(("127.0.0.1", 0))
        receiver.settimeout(2)
        await listener.change(
            1,
            sn,
            generation=1,
            version=3,
            rtp=receiver.getsockname()[1],
            ip="127.0.0.1",
            deadline=monotonic_ms() + 30000,
        )
        with socket.create_connection(("127.0.0.1", listener.port), timeout=1) as tcp:
            tcp.sendall(b"L4RT\x02\x01\x00\x05burst")
            for n in (12, 119):
                packets = [struct.pack("!BBHII", 128, 97, i, n, 1) + bytes(1000) for i in range(n)]
                tcp.sendall(b"".join(struct.pack("!BBH", 1, 0, len(p)) + p for p in packets))
                assert [receiver.recv(1500) for _ in packets] == packets
                row = (await listener.stats(sn))[0]
                assert row["rtp_pacing_pending_bytes"] == 0
                if n == 119 and os.environ["L4MEDIA_RTP_PACING"] == "1":
                    assert row["rtp_pacing_waits"] >= 2
                    assert row["rtp_pacing_total_us"] >= row["rtp_pacing_max_wait_us"] >= 1000
                else:
                    assert row["rtp_pacing_waits"] == row["rtp_pacing_total_us"] == 0
