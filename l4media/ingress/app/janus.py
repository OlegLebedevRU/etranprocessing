"""Streaming Admin API, exact format checks and shared background probes."""

import asyncio
import json
import os
import secrets
import socket
import time
from typing import Any

import httpx

from .engine import Data
from .models import CAMERA, Fault, Session

PROFILES = {"baseline": "42e033", "main": "4d0033", "high": "640033"}


def fmtp(track: Data) -> str:
    if track["codec"] == "h265":
        return f"profile-space=0;profile-id=1;tier-flag=0;level-id={track['level_id']};sprop-max-don-diff=0"
    return f"profile-level-id={track['profile_level_id']};packetization-mode=1"


def mount(s: Session) -> Data:
    t = (
        s.request["descriptor"]["tracks"][0]
        if s.format_version > 1
        else {"codec": "h264", "payload_type": 96, "profile_level_id": "42e01f"}
    )
    params = {
        "id": s.mountpoint_id,
        "type": "rtp",
        "video": True,
        "audio": False,
        "videoport": s.rtp_port,
        "videortcpport": s.rtcp_port,
        "videopt": t["payload_type"],
        "videocodec": t["codec"],
        "videofmtp": fmtp(t),
    }
    if s.pin:
        params["pin"] = s.pin
    if s.request.get("descriptor", {}).get("source_type") == "camera":
        ms = int(os.getenv("L4MEDIA_CAMERA_BUFFER_MS", "0"))
        size = int(os.getenv("L4MEDIA_CAMERA_BUFFER_BYTES", "0"))
        if 0 < ms <= 2000 and 0 < size <= 1048576:
            params.update(bufferkf_ms=ms, bufferkf_bytes=size)
    return params


def matches(info: Data, spec: Data) -> bool:
    tracks = info.get("media", [])
    if not isinstance(tracks, list) or len(tracks) != 1 or not isinstance(tracks[0], dict):
        return False
    video = tracks[0]
    return (
        info.get("id", spec["id"]) == spec["id"]
        and (info.get("pin") or "") == spec.get("pin", "")
        and video.get("type", "video") == "video"
        and all(video.get(k) == spec["video" + k] for k in ("port", "rtcpport", "pt", "fmtp"))
        and str(video.get("codec", "")).lower() == spec["videocodec"]
    )


class Janus:
    def __init__(self):
        self.host = os.environ.get("JANUS_HOST", "localhost")
        self.port = int(os.environ.get("JANUS_ADMIN_PORT", "7088"))
        self.secret = os.environ["JANUS_ADMIN_SECRET"]
        if not self.secret:
            raise RuntimeError("Janus credentials required")
        self.http = httpx.AsyncClient(timeout=2.5, trust_env=False)
        self.hevc = os.getenv("L4MEDIA_HEVC_ENABLED") == "1"
        self.camera = os.getenv("L4MEDIA_CAMERA_CONTRACT_ENABLED") == "1"
        self.profiles: set[str] = set()
        self.pending: dict[int, Data] = {}
        self.ready = False
        self.last_probe = 0.0
        self.ip = ""

    async def resolve(self) -> str:
        async with asyncio.timeout(3):
            addrs = await asyncio.get_running_loop().getaddrinfo(
                self.host, self.port, family=socket.AF_INET
            )
        return str(addrs[0][4][0])

    async def call(self, ip: str, action: str, **kwargs: Any) -> Data:
        payload = {
            "janus": "message_plugin",
            "transaction": secrets.token_hex(12),
            "admin_secret": self.secret,
            "plugin": "janus.plugin.streaming",
            "request": dict(request=action, **kwargs),
        }
        try:
            async with asyncio.timeout(3):
                async with self.http.stream(
                    "POST", f"http://{ip}:{self.port}/admin", json=payload
                ) as result:
                    result.raise_for_status()
                    buf = bytearray()
                    async for chunk in result.aiter_bytes():
                        if len(buf) + len(chunk) > 1048576:
                            raise Fault("janus_unavailable", 502)
                        buf.extend(chunk)
                    raw = json.loads(buf)
            if isinstance(raw, dict) and raw.get("janus") != "error":
                data = raw.get("response", raw)
                if isinstance(data, dict):
                    if action == "info" and data.get("error_code") == 455:
                        return {}
                    if action == "destroy" and data.get("error_code") == 455:
                        return {}
                    if (
                        action == "list"
                        and isinstance(data.get("list"), list)
                        or action == "info"
                        and isinstance(data.get("info"), dict)
                        or action == "create"
                        and data.get("streaming") == "created"
                        or action == "destroy"
                        and data.get("streaming") == "destroyed"
                    ):
                        return data
        except httpx.HTTPError, TimeoutError, ValueError:
            self.ready = False
            raise Fault("janus_unavailable", 502) from None
        raise Fault("janus_unavailable", 502)

    async def ensure(self, ip: str, spec: Data, *, new: bool = False):
        info = (await self.call(ip, "info", id=spec["id"])).get("info")
        if info is not None and new:
            raise Fault("conflict")
        if info is None:
            await self.call(ip, "create", **spec)
            info = (await self.call(ip, "info", id=spec["id"])).get("info")
        if not info or not matches(info, spec):
            raise Fault("descriptor_mismatch")

    async def remove(self, ip: str, spec: Data):
        info = (await self.call(ip, "info", id=spec["id"])).get("info")
        if info is not None:
            if not matches(info, spec):
                raise Fault("conflict")
            await self.call(ip, "destroy", id=spec["id"])

    async def refresh(self, port: int | None):
        ip = await self.resolve()
        await self.call(ip, "list")
        if self.ip != ip or not self.ready:
            self.profiles.clear()
            self.last_probe = 0
        self.ip = ip
        self.ready = True
        for key, spec in list(self.pending.items()):
            await self.remove(ip, spec)
            del self.pending[key]
        if not port or (self.last_probe and time.monotonic() - self.last_probe < 300):
            return
        tests: dict[str, Data] = {
            name: {"codec": "h264", "profile_level_id": level} for name, level in PROFILES.items()
        }
        if self.hevc:
            tests.update(
                hevc={"codec": "h265", "level_id": 93}, extended={"codec": "h265", "level_id": 153}
            )
        verified = set()
        for name, track in tests.items():
            key = 1_000_000_000 + secrets.randbelow(900_000_000)
            spec = {
                "id": key,
                "type": "rtp",
                "video": True,
                "audio": False,
                "videoport": port,
                "videortcpport": port + 1,
                "videopt": 96,
                "videocodec": track["codec"],
                "videofmtp": fmtp(track),
                "pin": secrets.token_hex(16),
            }
            if await self.call(ip, "info", id=key):
                continue
            self.pending[key] = spec
            await self.call(ip, "create", **spec)
            info = (await self.call(ip, "info", id=key)).get("info")
            if info and matches(info, spec):
                verified.add(name)
            await self.call(ip, "destroy", id=key)
            del self.pending[key]
        self.profiles = verified
        self.last_probe = time.monotonic()

    def supports(self, selection: int, t: Data) -> bool:
        if t["codec"] == "h265":
            return (
                self.ready
                and self.hevc
                and "hevc" in self.profiles
                and (selection == 2 or "extended" in self.profiles)
            )
        return selection == 2 or self.ready and t["codec_profile"] in self.profiles

    def capabilities(self, selection: int) -> Data:
        hevc = self.supports(selection, {"codec": "h265"})
        profiles = [p for p in PROFILES if self.ready and p in self.profiles]
        formats = [
            {"codec": "h264", "codec_profile": p, "clock_rate": 90000, "packetization": "rfc6184"}
            for p in (profiles if selection == 3 else ["baseline"])
        ]
        if hevc:
            formats.append(
                {"codec": "h265", "codec_profile": "main", "clock_rate": 90000, "packetization": "rfc7798"}
            )
        if not formats:
            raise Fault("janus_unavailable", 503)
        result: Data = {
            "contract_version": 3 if selection == 3 else 2,
            "media_contract_versions": [3] if selection == 3 else [1, 2],
            "server_revision": os.getenv("L4MEDIA_SOURCE_REVISION") or "unknown",
            "dependencies_ready": self.ready,
            "hevc_runtime_verified": hevc,
            "codecs": list(dict.fromkeys(f["codec"] for f in formats)),
            "formats": formats,
            "max_video_tracks": 1,
            "audio_supported": False,
            "reverse_rtcp": True,
        }
        if selection == 1:
            if not self.camera:
                raise Fault("unsupported", 422)
            limits = {
                "max_width": 2592,
                "max_height": 1944,
                "max_fps": 30,
                "max_fps_above_full_hd": 20,
                "bit_depth": 8,
                "chroma": "420",
                "max_b_frames": 0,
            }
            cameras: list[Data] = [
                dict(
                    **limits,
                    codec="h264",
                    codec_profiles=profiles or ["baseline"],
                    packetization="rfc6184",
                    level_ids=[],
                    runtime_verified=bool(profiles),
                )
            ]
            if self.hevc:
                cameras.append(
                    dict(
                        **limits,
                        codec="h265",
                        codec_profiles=["main"],
                        packetization="rfc7798",
                        level_ids=[30, 60, 63, 90, 93, 120, 123, 150, 153],
                        runtime_verified=hevc,
                    )
                )
            result.update(camera_contract_revisions=[CAMERA], camera_formats=cameras)
        return result
