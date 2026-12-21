"""Socket regressions for the session-only media engine."""

import asyncio
import socket
import struct

import pytest
import pytest_asyncio

from app.engine import Engine, monotonic_ms


@pytest_asyncio.fixture
async def listener():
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
