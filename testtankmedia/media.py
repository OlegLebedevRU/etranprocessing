"""Annex B access units to RFC 6184 and the camera's L4RTP/1 tunnel."""

import asyncio
import re
import secrets
import ssl
import struct
import time
from collections.abc import Callable, Iterator
from pathlib import Path

FPS = 20
SCREEN_FPS = 15
PT = 97
MTU = 1180


def read_clip(path: Path) -> list[list[bytes]]:
    fps = SCREEN_FPS if path.name.startswith("screen") else FPS
    frames: list[list[bytes]] = []
    for nal in re.split(rb"\x00{2,}\x01", path.read_bytes()):
        if not nal:
            continue
        kind = nal[0] & 31
        if kind == 9:
            frames.append([])
        elif kind in (1, 5, 7, 8):
            if kind == 7 and nal[1:4].hex() != "640033":
                raise ValueError("unexpected SPS profile")
            frames[-1].append(nal)
    if len(frames) != 15 * fps:
        raise ValueError("expected 15 seconds at the declared frame rate")
    for n, frame in enumerate(frames):
        kinds = [nal[0] & 31 for nal in frame]
        if not kinds or kinds[-1] != (1 if n % fps else 5) or (not n % fps and kinds[:2] != [7, 8]):
            raise ValueError("bad access unit")
    return frames


def payloads(nal: bytes) -> Iterator[bytes]:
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

    def frame(self, unit: list[bytes]) -> bytes:
        result = bytearray()
        chunks = [chunk for nal in unit for chunk in payloads(nal)]
        for idx, data in enumerate(chunks):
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
        return bytes(result)


async def forward(
    host: str,
    ctx: ssl.SSLContext,
    sn: str,
    frames: list[list[bytes]],
    allowed: Callable[[], bool],
    report: Callable[..., None],
    desktop: bool = False,
):
    async with asyncio.timeout(4):
        reader, writer = await asyncio.open_connection(host, 8443, ssl=ctx, server_hostname=host)
    fps = SCREEN_FPS if desktop else FPS
    sender = Packetizer(fps)
    try:
        if not allowed():
            return
        writer.write(
            struct.pack("!4sBBH", b"L4RT", 2 if desktop else 1, int(desktop), len(sn))
            + sn.encode("ascii")
        )
        start = time.monotonic()
        size = n = 0
        while allowed():
            if reader.at_eof() or reader.exception():
                raise ConnectionError("ingress disconnected")
            if n / fps + 0.5 < time.monotonic() - start:
                raise TimeoutError("media pacing stalled")
            block = sender.frame(frames[n % len(frames)])
            if not allowed():
                break
            writer.write(block)
            await asyncio.wait_for(writer.drain(), 0.45)
            n += 1
            size += len(block)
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
