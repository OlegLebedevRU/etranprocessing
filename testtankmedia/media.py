"""Annex B access units to RFC 6184 and the camera's L4RTP/1 tunnel."""

import asyncio
import mmap
import secrets
import ssl
import struct
import time
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path

FPS = 20
SCREEN_FPS = 15
PT = 97
MTU = 1180
BURST_PACKETS = 16
BURST_INTERVAL = 0.003


def annex_b(path: Path) -> Iterator[memoryview]:
    # Each agent retains views into the same read-only file-backed pages.
    with path.open("rb") as f:
        data = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    view = memoryview(data)
    start = 0
    while (pos := data.find(b"\x00\x00\x01", start)) >= 0:
        end = pos - 1 if pos and data[pos - 1] == 0 else pos
        if start and end > start:
            yield view[start:end]
        start = pos + 3
    if start and start < len(data):
        yield view[start:]


def read_clip(path: Path, phase: int = 0) -> list[list[memoryview]]:
    fps = SCREEN_FPS if path.name.startswith("screen") else FPS
    frames: list[list[memoryview]] = []
    for nal in annex_b(path):
        if not nal:
            continue
        kind = nal[0] & 31
        if kind == 9:
            frames.append([])
        elif kind in (1, 5, 7, 8):
            if kind == 7 and nal[1:4].hex() != "640033":
                raise ValueError("unexpected SPS profile")
            frames[-1].append(nal)
    duration = 30 if path.name == "screen-motion.h264" else 15
    if len(frames) != duration * fps:
        raise ValueError("unexpected clip duration")
    for n, frame in enumerate(frames):
        kinds = [nal[0] & 31 for nal in frame]
        if not kinds or kinds[-1] != (1 if n % fps else 5) or (not n % fps and kinds[:2] != [7, 8]):
            raise ValueError("bad access unit")
    offset = phase % duration * fps
    return frames[offset:] + frames[:offset]


def payloads(nal: bytes | memoryview) -> Iterator[bytes | memoryview]:
    if len(nal) <= MTU:
        yield nal
        return
    for pos in range(1, len(nal), MTU - 2):
        chunk = nal[pos : pos + MTU - 2]
        flags = (128 if pos == 1 else 0) | (64 if pos + len(chunk) == len(nal) else 0)
        yield bytes([(nal[0] & 224) | 28, (nal[0] & 31) | flags]) + chunk


class Packetizer:
    def __init__(self, fps=FPS):
        self.step = 90000 // fps
        self.seq = secrets.randbits(16)
        self.timestamp = secrets.randbits(32)
        self.ssrc = secrets.randbits(32)
        self.packets = 0

    def batches(
        self, unit: Sequence[bytes | memoryview], paced: bool = False
    ) -> Iterator[bytearray]:
        result = bytearray()
        chunks = [chunk for nal in unit for chunk in payloads(nal)]
        for idx, data in enumerate(chunks):
            if paced and idx and idx % BURST_PACKETS == 0:
                yield result
                result = bytearray()
            marker = 128 if idx == len(chunks) - 1 else 0
            result.extend(
                struct.pack(
                    "!BBHBBHII",
                    1,
                    0,
                    12 + len(data),
                    128,
                    PT | marker,
                    self.seq,
                    self.timestamp,
                    self.ssrc,
                )
            )
            result.extend(data)
            self.seq = (self.seq + 1) & 65535
            self.packets += 1
        self.timestamp = (self.timestamp + self.step) & 0xFFFFFFFF
        yield result


def stream_profile(desktop: bool, exclusive: bool) -> tuple[int, int, int]:
    if not desktop:
        return FPS, 1, 0
    return (SCREEN_FPS, 1, 0) if exclusive else (SCREEN_FPS, 2, 1)


async def forward(
    host: str,
    ctx: ssl.SSLContext,
    sn: str,
    frames: list[list[memoryview]],
    allowed: Callable[[], bool],
    report: Callable[..., None],
    *,
    desktop: bool,
    exclusive: bool,
    paced: bool = False,
):
    async with asyncio.timeout(4):
        reader, writer = await asyncio.open_connection(host, 8443, ssl=ctx, server_hostname=host)
    fps, version, channel = stream_profile(desktop, exclusive)
    sender = Packetizer(fps)
    try:
        if not allowed():
            return
        writer.write(struct.pack("!4sBBH", b"L4RT", version, channel, len(sn)) + sn.encode("ascii"))
        start = time.monotonic()
        size = n = 0
        while allowed():
            if reader.at_eof() or reader.exception():
                raise ConnectionError("ingress disconnected")
            if n / fps + 0.5 < time.monotonic() - start:
                raise TimeoutError("media pacing stalled")
            for batch, block in enumerate(sender.batches(frames[n % len(frames)], paced)):
                if batch:
                    await asyncio.sleep(BURST_INTERVAL)
                if not allowed():
                    return
                writer.write(block)
                await asyncio.wait_for(writer.drain(), 0.45)
                size += len(block)
            n += 1
            if n == 1 or n % (5 * fps) == 0:
                report(
                    "sent",
                    frames=n,
                    packets=sender.packets,
                    bytes=size,
                    elapsed=round(time.monotonic() - start, 3),
                )
            await asyncio.sleep(max(0, start + n / fps - time.monotonic()))
    finally:
        writer.transport.abort()
