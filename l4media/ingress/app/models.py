"""Frozen wire schemas, issuer clocks and the single session model."""

import json
import time
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker
from pydantic import BaseModel, ConfigDict, Field

from .engine import Data, monotonic_ms

ROOT = Path(__file__).resolve().parents[1]
BOOT = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
CAMERA = "siplite-camera/1.0.0"
UNIFIED = "l4-media/3.0.0"
SCHEMAS = {
    key: Draft202012Validator(
        json.loads((ROOT / "spec" / path).read_bytes()), format_checker=FormatChecker()
    )
    for key, path in {
        2: "hevc.schema.json",
        1: "camera-v1/hevc.schema.json",
        3: "media-v3/media.schema.json",
    }.items()
}


class Fault(Exception):
    def __init__(self, code: str, status: int = 409):
        super().__init__(code)
        self.code, self.status = code, status


def validate(selection: int, name: str, body: Data):
    schema = SCHEMAS[selection]
    if (
        name == "media_start"
        and selection != 1
        and "camera_contract_revision" in body.get("descriptor", {})
    ):
        raise Fault("unsupported", 422)
    root = schema.schema
    if not isinstance(root, dict) or not schema.evolve(schema=root["$defs"][name]).is_valid(body):
        raise Fault("invalid_payload", 400)


def receipt(expiry: int) -> int:
    now = monotonic_ms()
    if type(expiry) is not int:
        raise Fault("invalid_payload", 400)
    budget = expiry * 1000 - (time.time_ns() + 999999) // 1000000
    if not 0 < budget <= 7200000:
        raise Fault("expired", 410)
    return now + budget


def route_key(request: Data) -> str:
    """L4RT/2 display sources use an isolated socket on the original terminal."""
    sn = request.get("publisher", request)["sn"]
    descriptor = request.get("descriptor", {})
    desktop = (
        request.get("contract_version") == 3
        and descriptor.get("source_type") == "desktop"
        and descriptor.get("source_id", "").startswith("disp:l4rt2-")
    )
    key = sn + (":desktop" if desktop else "")
    if not sn or sn.endswith(":desktop") or len(key.encode()) > 127 or "\0" in sn:
        raise Fault("invalid_payload", 400)
    return key


class Session(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    format_version: int = Field(ge=1, le=3)
    request: Data
    mountpoint_id: int = Field(ge=1, le=4294967295)
    rtp_port: int = Field(ge=1, le=65535)
    rtcp_port: int = Field(ge=1, le=65535)
    route_generation: int = Field(ge=1, le=2147483647)
    state: int = Field(default=1, ge=1, le=5)
    created_at: int
    renewed_at: int
    started_at: int
    stopped_at: int = 0
    stop_reason: str = ""
    monotonic_boot_id: str = BOOT
    monotonic_deadline_ms: int
    final: Data = Field(default_factory=dict)
    cleanup: bool = False
    ip: str = Field(default="", exclude=True)
    _transport: tuple[int, str] = (0, "")

    @property
    def id(self) -> str:
        return self.request["session_id"]

    @property
    def sn(self) -> str:
        return self.request.get("publisher", self.request)["sn"]

    @property
    def route(self) -> str:
        return route_key(self.request)

    @property
    def camera(self) -> bool:
        return self.format_version == 3 and self.request["descriptor"]["source_type"] == "camera"

    @property
    def active(self) -> bool:
        return self.state in (1, 2)

    @property
    def remaining(self) -> int:
        return max(0, (self.monotonic_deadline_ms - monotonic_ms() + 999) // 1000)

    @property
    def ttl(self) -> int:
        return int(self.request["lease_expires_at"] - self.renewed_at)

    @property
    def pin(self) -> str:
        return self.request.get("pin", "")

    @property
    def identity(self) -> Data:
        q = self.request
        return {
            "contract_version": self.format_version,
            "session_id": self.id,
            "sn": self.sn,
            "stream_instance_id": q["publisher"]["stream_instance_id"],
            "lease_id": q["lease_id"],
            "descriptor_revision": q["descriptor"]["descriptor_revision"],
        }

    def renewed(self, expiry: int) -> tuple[int, int]:
        old = self.request["lease_expires_at"]
        if not self.active or not self.remaining:
            raise Fault("expired", 410)
        if expiry == old or self.camera and expiry < old:
            return old, self.monotonic_deadline_ms
        if self.camera:
            deadline = self.monotonic_deadline_ms + (expiry - old) * 1000
            if deadline - monotonic_ms() > 7200000:
                raise Fault("expired", 410)
            return expiry, deadline
        return expiry, receipt(expiry)

    def response(self, health: Data | None = None) -> Data:
        q = self.request
        state = {1: "starting", 2: "active", 4: "stopped"}.get(self.state, "failed")
        result = {
            "session_id": self.id,
            "operation_id": q.get("operation_id", ""),
            "state": state,
            "mountpoint_id": self.mountpoint_id,
            "rtp_port": self.rtp_port,
            "rtcp_port": self.rtcp_port,
            "janus_ws": "/janus-ws",
            "pin": self.pin,
        }
        if self.format_version == 1:
            result.update(
                status="success",
                sn=self.sn,
                device_id=q.get("device_id", 0),
                ttl_sec=self.ttl,
                created_at=self.created_at,
                started_at=self.started_at,
            )
        else:
            result.update(
                contract_version=self.format_version,
                publisher=q["publisher"],
                stream_instance_id=q["publisher"]["stream_instance_id"],
                route_generation=self.route_generation,
                lease_id=q["lease_id"],
                descriptor=q["descriptor"],
            )
        if health is not None:
            live = bool(health and self.active)
            stats = health if live else self.final
            last = stats.get("last_rtp_at")
            fresh = bool(live and stats.get("fresh_rtp"))
            transport = {
                "connected": live,
                "rtp_packets": stats.get("rtp_packets", 0),
                "bytes": stats.get("bytes", 0),
                "last_rtp_at_ms": last * 1000 if last else None,
                "rtp_fresh": fresh,
            }
            if self.format_version > 1:
                result["transport"] = transport
            else:
                result.update(
                    status="ok",
                    rtp_packets=transport["rtp_packets"],
                    bytes=transport["bytes"],
                    elapsed_sec=(self.stopped_at or int(time.time())) - self.started_at,
                    ttl_remaining_sec=self.remaining if live or self.active else 0,
                    stopped_at=self.stopped_at or None,
                    stop_reason=self.stop_reason or None,
                    media_state=stats.get("media_state", "disconnected") if live else "disconnected",
                    transport_connected=live,
                    fresh_rtp=fresh,
                    last_rtp_at=last,
                    idle_sec=stats.get("rtp_idle_sec"),
                )
        return result
