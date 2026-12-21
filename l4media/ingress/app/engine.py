"""Private, bounded request/reply channel to the single epoll owner."""

import asyncio
import socket
import struct
import threading
import time
from collections.abc import AsyncIterator
from typing import Any

import l4media_native

COMMAND = struct.Struct("=Q6I4s128s4x")
ROW = struct.Struct("=128s64s21Q")
EVENT = struct.Struct("=QII128s")
TRANSITIONS = {1: "live", 2: "stale", 3: "disconnected"}
type Data = dict[str, Any]


def monotonic_ms() -> int:
    return time.monotonic_ns() // 1_000_000


def unpack(row: tuple[Any, ...]) -> Data:
    (
        sn,
        peer,
        epoch,
        rtp,
        rtcp,
        packets,
        reports,
        unrouted,
        keepalives,
        size,
        connected,
        activity,
        last,
        last_report,
        errors,
        dropped,
        last_ms,
        pace_waits,
        pace_total_us,
        pace_max_us,
        pace_pending,
        generation,
        fresh_until,
    ) = row
    now = int(time.time())
    idle = max(0, now - activity)
    tick = monotonic_ms()
    age = (tick - last_ms) // 1000 if last_ms else None
    fresh = bool(rtp and last_ms and last_ms <= tick <= fresh_until)
    state = "streaming" if rtp else "connected" if sn[0] else "preamble"
    media = (
        "connected"
        if not rtp
        else "unknown"
        if not last_ms
        else "receiving_fresh_media"
        if fresh
        else "stale"
    )
    return {
        "sn": sn.rstrip(b"\0").decode(errors="replace") or "pending",
        "peer": peer.rstrip(b"\0").decode(),
        "connection_epoch": epoch,
        "route_generation": generation,
        "state": state,
        "rtp_port": rtp,
        "rtcp_port": rtcp,
        "rtp_packets": packets,
        "rtcp_packets": reports,
        "route_exists": bool(rtp),
        "transport_connected": True,
        "media_state": media,
        "fresh_rtp": fresh,
        "stale_deadline_sec": 10,
        "unrouted_packets": unrouted,
        "keepalive_packets": keepalives,
        "bytes": size,
        "duration_sec": max(0, now - connected),
        "idle_sec": idle if age is None else age,
        "transport_idle_sec": idle,
        "rtp_idle_sec": age,
        "last_rtp_at": last or None,
        "last_rtcp_at": last_report or None,
        "last_activity": activity,
        "last_activity_at": activity,
        "send_errors": errors,
        "feedback_dropped": dropped,
        "rtp_pacing_waits": pace_waits,
        "rtp_pacing_total_us": pace_total_us,
        "rtp_pacing_max_wait_us": pace_max_us,
        "rtp_pacing_pending_bytes": pace_pending,
    }


class Engine:
    def __init__(self, port: int = 9000):
        self.port = port
        self.socket, peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.socket.setblocking(False)
        self.notifications, writer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.notifications.setblocking(False)
        self.lock = asyncio.Lock()

        def run():
            with peer, writer:
                l4media_native.run(peer.fileno(), port, writer.fileno())

        self.thread = threading.Thread(target=run, name="l4media-epoll", daemon=True)
        self.thread.start()

    async def close(self):
        self.socket.close()
        await asyncio.to_thread(self.thread.join, 2)
        self.notifications.close()
        if self.thread.is_alive():
            raise RuntimeError("engine failed to stop")

    async def events(self) -> AsyncIterator[tuple[str, int, int, str]]:
        loop = asyncio.get_running_loop()
        while True:
            data = await loop.sock_recv(self.notifications, EVENT.size)
            if not data:
                raise ConnectionError("media event channel closed")
            epoch, generation, state, sn = EVENT.unpack(data)
            yield sn.rstrip(b"\0").decode(errors="replace"), generation, epoch, TRANSITIONS[state]

    async def exchange(
        self,
        op: int,
        sn: str,
        generation: int = 0,
        deadline: int = 0,
        version: int = 0,
        camera: bool = False,
        rtp: int = 0,
        rtcp: int = 0,
        ip: str = "0.0.0.0",
    ) -> bytes:
        if len(sn.encode()) > 127 or "\0" in sn or (op in (1, 2, 3) and not sn):
            raise ValueError("invalid SN")
        packet = COMMAND.pack(
            deadline, op, generation, version, camera, rtp, rtcp, socket.inet_aton(ip), sn.encode()
        )
        async with self.lock:
            loop = asyncio.get_running_loop()
            try:
                async with asyncio.timeout(1):
                    await loop.sock_sendall(self.socket, packet)
                    reply = await loop.sock_recv(self.socket, 65536)
                if len(reply) < 4:
                    raise ConnectionError("media engine unavailable")
                return reply
            except OSError, asyncio.CancelledError:
                # Never consume a late acknowledgement as the next command's reply.
                self.socket.close()
                raise

    async def change(self, op: int, sn: str, **params: Any) -> int:
        return struct.unpack("=i", await self.exchange(op, sn, **params))[0]

    async def stats(self, sn: str = "") -> list[Data]:
        reply = await self.exchange(0, sn)
        return [unpack(row) for row in ROW.iter_unpack(reply[4:])]
