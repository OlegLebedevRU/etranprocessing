"""Synthetic CTL desktop. The optional input sink never calls OS input APIs."""

import time

from control import TRACK, integer, now_iso, presence, require, uid, valid_id
from media import SCREEN_FPS

DISPLAY_TRACK = dict(TRACK, fps=SCREEN_FPS)
DISPLAY_PROFILES = {"low": dict(DISPLAY_TRACK, width=960, height=540), "default": DISPLAY_TRACK}
DISPLAY = "disp:l4rt2-primary"


class Desktop:
    def __init__(self, sn: str, *, control: bool = False):
        self.control = control
        self.display = "disp:tank-primary" if control else DISPLAY
        self.sn = sn
        self.boot = uid()
        self.revision = uid()
        self.active: dict = {}
        self.deadline = 0
        self.high_water = 0
        self.receipts: dict = {}

    def status(self, index, camera, online=True):
        msg = presence(index, None, online)
        if online:
            msg["desktop_available"] = True
            msg["session_id"] = 1
            msg["capabilities"].append("video_contract_v2")
            if not self.control:
                msg["capabilities"].append("media_channels_v1")
            msg["inventory"]["displays"] = [
                dict(
                    desktop_id=self.display,
                    primary=True,
                    session_id=1,
                    name=f"Tank Desktop {index}",
                    width=1920,
                    height=1080,
                    policy="input" if self.control else "view",
                )
            ]
            if not camera:
                msg["inventory"]["cameras"] = []
            if self.control:
                # The exclusive agent replaces the last camera snapshot on the same SN.
                msg["stream"] = dict(
                    mode="desktop",
                    state="running" if self.active else "stopped",
                    source_id=self.display,
                    stream_instance_id=self.active.get("stream_instance_id"),
                    profile=self.active.get("descriptor", {}).get("profile_id", "default"),
                )
            else:
                # One presence field cannot represent independent desktop and camera channels.
                msg.pop("stream")
        return msg

    def stop(self):
        self.active = {}
        self.deadline = 0

    def expire(self, now):
        if self.active and now >= self.deadline:
            self.stop()

    def capability(self, wall):
        return dict(
            contract_version=3,
            agent_instance_id=self.boot,
            capability_revision=self.revision,
            checked_at_ms=wall,
            valid_until_ms=wall + 59000,
            source_id=self.display,
            binding=dict(
                process_arch="x64",
                adapter_id="tank",
                driver_revision="1",
                component_revision="1",
                interactive_session_id=1,
                geometry_generation=1,
            ),
            video=[
                dict(
                    codec="h264",
                    backend="ffmpeg",
                    hardware=False,
                    status="ready",
                    reason_code=None,
                    probe_evidence="encoded_sequence",
                    profiles=[
                        dict(profile_id=p, track=track) for p, track in DISPLAY_PROFILES.items()
                    ],
                )
            ],
        )

    def receive(self, m: dict, correlation: bytes, now: int) -> dict | None:
        self.expire(now)
        wall = time.time_ns() // 1000000
        key = valid_id(m["command_id"])
        require(m["sn"] == self.sn and correlation == key.encode())
        issued = integer(m["issued_at_ms"])
        require(issued <= wall + 1000 and wall < integer(m["expires_at_ms"]) <= issued + 35000)
        kind = m["type"]
        is_input = kind in ("pointer_move", "mouse_click", "key_event")
        require(m["v"] == (1 if is_input else 2))
        if is_input:
            require(
                self.control
                and self.active
                and issued >= self.active["issued_at_ms"]
                and m["lease_id"] == self.active["lease_id"]
                and m["stream_instance_id"] == self.active["stream_instance_id"]
                and m["desktop_id"] == self.display
                and (kind == "key_event" or m["source_id"] == self.display)
            )
            if kind == "key_event":
                require(m["kind"] in ("down", "up") and m["vk"] == 37 and not m.get("text"))
            else:
                require(all(0 <= integer(m[k]) <= 65535 for k in ("x", "y")))
                require(kind == "pointer_move" or m["button"] == "left")
        if key in self.receipts:
            original, response = self.receipts[key]
            require(m == original and (kind != "stream_start" or m == self.active))
            return response
        response = None
        if is_input:
            if kind != "pointer_move":
                response = dict(
                    v=1,
                    type="ack",
                    sn=self.sn,
                    lease_id=m["lease_id"],
                    stream_instance_id=m["stream_instance_id"],
                    command_id=key,
                    result="injected",
                )
        elif kind == "inventory_get":
            require(
                m.get("source_id") in (self.display, None)
                and m.get("profile_id") in (None, "low", "default")
            )
            response = dict(
                v=2,
                type="ack",
                command_id=key,
                sn=self.sn,
                result="inventory",
                video_capabilities=self.capability(wall),
            )
        else:
            require(m["agent_instance_id"] == self.boot and issued >= self.high_water)
            lease = valid_id(m["lease_id"])
            stream = valid_id(m["stream_instance_id"])
            if kind in ("stream_start", "lease_renew"):
                expiry = integer(m["lease_expires_at_ms"])
                require(m["expires_at_ms"] <= expiry <= issued + 3600000)
                deadline = now + expiry - wall
            else:
                require(kind == "stream_stop")
                deadline = 0
            if kind == "stream_start":
                d = m["descriptor"]
                require(
                    not self.active
                    and issued > self.high_water
                    and m["capability_revision"] == self.revision
                    and m["resolved_codec"] == "h264"
                    and m["codec_policy"] in ("auto", "h264")
                    and d["profile_id"] in ("default", "low")
                    and d
                    == dict(
                        contract_version=3,
                        source_type="desktop",
                        source_id=self.display,
                        descriptor_revision=valid_id(d["descriptor_revision"]),
                        geometry_generation=1,
                        profile_id=d["profile_id"],
                        tracks=[DISPLAY_PROFILES[d["profile_id"]]],
                    )
                )
                response = dict(
                    v=2,
                    type="stream_event",
                    sn=self.sn,
                    lease_id=lease,
                    stream_instance_id=stream,
                    command_id=key,
                    operation_id=valid_id(m["operation_id"]),
                    agent_instance_id=self.boot,
                    state="running",
                    confirmation="agent_ready",
                    timestamp=now_iso(),
                    actual_descriptor=d,
                )
                self.active = m
            else:
                require(
                    self.active
                    and self.active["lease_id"] == lease
                    and self.active["stream_instance_id"] == stream
                    and self.active["descriptor"]["descriptor_revision"] == m["descriptor_revision"]
                )
                stopped = kind == "stream_stop"
                if stopped:
                    self.stop()
                else:
                    require(deadline >= self.deadline)
                if stopped or m.get("receipt") is True:
                    response = dict(
                        v=1,
                        type="ack",
                        sn=self.sn,
                        lease_id=lease,
                        stream_instance_id=stream,
                        command_id=key,
                        result="stopped" if stopped else "renewed",
                        code=None if self.control else "media_channels_v1",
                    )
                    if not stopped:
                        response["applied_deadline_ms"] = m["lease_expires_at_ms"]
            self.high_water = issued
            self.deadline = deadline
        if len(self.receipts) >= 32:
            self.receipts.pop(next(iter(self.receipts)))
        self.receipts[key] = (m, response)
        return response
