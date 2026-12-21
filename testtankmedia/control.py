"""Camera enrollment 0.5 and monotonic camera admission 0.2."""

import hashlib
import json
from datetime import UTC, datetime
from uuid import UUID, uuid4

from media import FPS, PT

SOURCE = "cam:ip000001"
CAM = "siplite-camera/1.4.0"
CAD = "camera-cadence/0.3.0-proposed"
ENR = "camera-enrollment/0.5.0-proposed"
CTL = "camera-ctl-monotonic/0.2.0-proposed"
MEDIA = "l4-media/3.0.0"
TRACK = dict(
    track_id="video-main",
    kind="video",
    direction="producer_to_viewers",
    bit_depth=8,
    chroma="420",
    clock_rate=90000,
    payload_type=PT,
    width=1920,
    height=1080,
    fps=FPS,
    feedback=dict(pli=False, fir=False),
    max_b_frames=0,
    keyframe_interval_ms=1000,
    repeat_parameter_sets=True,
    codec="h264",
    codec_profile="high",
    packetization="rfc6184",
    profile_level_id="640033",
    packetization_mode=1,
)


def uid():
    return str(uuid4())


def now_iso():
    return datetime.now(UTC).isoformat(timespec="seconds")


def require(valid):
    if not valid:
        raise ValueError("invalid camera command")


def integer(value, minimum=1):
    require(type(value) is int and minimum <= value < 2**53)
    return value


def valid_id(value):
    require(isinstance(value, str) and str(UUID(value)) == value)
    return value


def digest(value):
    data = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(data.encode()).hexdigest()


CAMERA_TRACKS = {"default": TRACK, "low": dict(TRACK, width=960, height=540)}


def observation(profile="default"):
    caps = dict(
        camera_contract_revisions=[CAM],
        camera_cadence_revisions=[CAD],
        camera_enrollment_revisions=[ENR],
        camera_admission_revisions=[CTL],
        media_contract_versions=[3],
        quality_options=[dict(profile_id="low"), dict(profile_id="default")],
    )
    return dict(
        camera_contract_revision=CAM,
        media_contract_revision=MEDIA,
        cadence_revision=CAD,
        source_id=SOURCE,
        geometry_generation=1,
        actual_track=CAMERA_TRACKS[profile],
        capabilities=caps,
    )


def gauge(index: int, event: int, boot: str, profile="default"):
    candidate = dict(
        candidate_id="native-port2",
        mac=mac(index),
        ip=f"192.0.2.{index}",
        native_api="supported",
        auth="verified",
        port_verified=True,
    )
    discovery = dict(
        generation=1, state="ready", physical_port=2, ethernet_mode="switch", candidates=[candidate]
    )
    capabilities = dict(
        methods=[],
        ingest=["rtp_push"],
        fields=[],
        illumination=dict(
            white="unverified", ir="unverified", global_enable="unverified", pwm="unknown"
        ),
        commissioning_candidates=[],
    )
    camera = dict(
        camera_id=SOURCE,
        enrollment_wake_v1=boot,
        revision=None,
        discovery=discovery,
        auth_source="native",
        has_credentials=True,
        actual_track=None,
        config=None,
        capabilities=capabilities,
        operation=None,
        camera_contract_revision="siplite-camera/1.0.0",
    )
    snapshot = dict(
        schema_version=1,
        freshness_max_age_sec=30,
        snapshot_id=uid(),
        reason="periodic",
        operation_id=None,
        observed_at=None,
        cameras=[camera],
        media_observations=[observation(profile)],
    )
    return {"101": event, "102": now_iso(), "200": 84, "300": [{"450": snapshot}]}


def mac(index):
    return f"02:54:41:4e:4b:{index:02x}"


def presence(index, stream, online=True):
    message: dict = dict(
        v=1,
        type="presence",
        agent="l4desk",
        version="testtankmedia-1",
        status="online" if online else "offline",
        desktop_available=False,
        timestamp=now_iso(),
    )
    if online:
        message.update(
            capabilities=["stream"],
            inventory=dict(
                cameras=[dict(camera_id=SOURCE, name=f"TestTank Media {index}", available=True)],
                displays=[],
            ),
            stream=dict(
                mode="usb-camera",
                state="running" if stream else "stopped",
                source_id=SOURCE,
                stream_instance_id=stream,
                profile="default",
            ),
        )
    return message


class Camera:
    def __init__(self, index: int, sn: str, profile="default"):
        self.profile = profile
        self.sn = sn
        self.index = index
        self.boot = uid()
        self.floor = 0
        self.generation = 0
        self.authority: dict = {}
        self.proof: dict = {}
        self.pending = ""
        self.until = 0
        self.ready: dict = {}
        self.anchor = 0
        self.active: dict = {}
        self.deadline = 0
        self.last_seq = 0
        self.last_issue = 0
        self.receipts: dict = {}
        self.wakes: dict[str, str] = {}

    def hello(self, now: int, command_id: str, epoch: str) -> dict:
        require(not self.active and not self.ready)
        self.wakes[command_id] = epoch
        if len(self.wakes) > 64:
            del self.wakes[next(iter(self.wakes))]
        self.authority = {}
        self.proof = {}
        self.receipts.clear()
        self.pending = uid()
        self.until = now + 5000
        return dict(
            type="camera_enrollment_hello",
            revision=ENR,
            sn=self.sn,
            boot_id=self.boot,
            enrollment_id=self.pending,
            admission_high_water=self.floor,
            supported_ctl=[CTL],
            camera_contract_revisions=[CAM],
            camera_cadence_revisions=[CAD],
            media_contract_revisions=[MEDIA],
        )

    def enrollment(self, m, now):
        require(
            self.pending
            and now < self.until
            and m["boot_id"] == self.boot
            and m["enrollment_id"] == self.pending
        )
        if m["type"] == "camera_enrollment_commit":
            require(self.proof and m == dict(self.proof, type="camera_enrollment_commit"))
            self.authority = m
            self.floor = m["admission_floor"]
            self.generation = m["issuer_generation"]
            self.pending = ""
            return None
        require(
            m["type"] == "camera_enrollment_offer"
            and m["descriptor"]["descriptor_revision"] == next(reversed(self.wakes))
            and self.wakes[m["descriptor"]["descriptor_revision"]] == m["issuer_epoch"]
            and m["revision"] == ENR
            and m["ctl_revision"] == CTL
            and m["camera_contract_revision"] == CAM
            and m["cadence_revision"] == CAD
            and m["media_contract_revision"] == MEDIA
            and len(m) == 16
        )
        require(
            integer(m["issuer_generation"]) >= self.generation
            and integer(m["admission_floor"], 0) >= self.floor
        )
        valid_id(m["issuer_epoch"])
        valid_id(m["server_challenge"])
        d = m["descriptor"]
        require(d["profile_id"] in ("low", "default"))
        require(
            d
            == dict(
                descriptor_revision=valid_id(d["descriptor_revision"]),
                source_type="camera",
                source_id=SOURCE,
                geometry_generation=1,
                profile_id=d["profile_id"],
                tracks=[CAMERA_TRACKS[self.profile]],
                contract_version=3,
            )
        )
        binding = dict(
            boot_id=self.boot,
            source_id=SOURCE,
            physical_camera_mac=mac(self.index),
            path_generation="port2/1/1",
            codec="h264",
            descriptor_sha256=digest(d),
        )
        require(m["binding"] == binding and m["binding_hash"] == digest(binding))
        proof = dict(m, type="camera_enrollment_proof", admission_high_water=self.floor)
        require(not self.proof or proof == self.proof)
        self.proof = proof
        return proof

    def stop(self):
        self.active = {}
        self.ready = {}
        self.deadline = 0
        self.receipts.clear()

    def expire(self, now):
        if (
            self.active
            and now >= self.deadline
            or (self.ready and not self.active and now >= self.anchor + 5000)
        ):
            self.stop()

    def receive(self, m: dict, correlation: bytes, now: int) -> dict | None:
        self.expire(now)
        kind = m["type"]
        require(m["sn"] == self.sn and isinstance(kind, str))
        if kind == "camera_enrollment_wake_v1":
            key = valid_id(m["command_id"])
            require(
                set(m) == {"type", "sn", "command_id", "boot_id", "issuer_epoch"}
                and correlation == key.encode()
                and UUID(key).version == 4
                and m["boot_id"] == self.boot
                and UUID(valid_id(m["issuer_epoch"])).version == 4
            )
            if key in self.wakes:
                return None
            return self.hello(now, key, m["issuer_epoch"])
        if kind.startswith("camera_enrollment_"):
            require(correlation == valid_id(m["enrollment_id"]).encode())
            return self.enrollment(m, now)
        require(
            self.authority
            and m["v"] == 1
            and m["camera_admission_revision"] == CTL
            and m["issuer_epoch"] == self.authority["issuer_epoch"]
            and m["binding"] == self.authority["binding"]
        )
        query = kind == "camera_readiness_query"
        nonce = valid_id(m["readiness_nonce"])
        key = nonce if query else valid_id(m["command_id"])
        require(correlation == key.encode())
        if key in self.receipts:
            original, response = self.receipts[key]
            require(m == original)
            return response
        issued = integer(m["issued_at_ms"])
        expires = integer(m["expires_at_ms"])
        interval = expires - issued
        require(0 < interval <= (5000 if query or kind == "stream_stop" else 60000))
        seq = integer(m["admission_seq"])
        if query:
            require(not self.active and seq > self.floor)
            self.floor = seq
            self.anchor = now
            self.ready = m
            self.receipts.clear()
            response = dict(m, type="camera_readiness_result", status="ready")
            del response["issued_at_ms"], response["expires_at_ms"]
        else:
            require(self.ready and seq == self.floor and nonce == self.ready["readiness_nonce"])
            command = integer(m["command_seq"])
            lease = valid_id(m["lease_id"])
            stream = valid_id(m["stream_instance_id"])
            result = {
                "stream_start": "started",
                "lease_renew": "renewed",
                "stream_stop": "stopped",
            }[kind]
            response = dict(
                v=1,
                type="ack",
                sn=self.sn,
                command_id=key,
                lease_id=lease,
                stream_instance_id=stream,
                terminal_time_ms=now,
                result=result,
                state="stopped" if result == "stopped" else "running",
            )
            if kind == "stream_start":
                require(
                    not self.active
                    and command == 1
                    and m["mode"] == "usb-camera"
                    and m["source_id"] == SOURCE
                    and m["profile"] == "default"
                    and self.anchor + interval > now
                )
                self.active = m
                self.deadline = self.anchor + interval
            else:
                require(
                    self.active
                    and command > self.last_seq
                    and issued >= self.last_issue
                    and lease == self.active["lease_id"]
                    and stream == self.active["stream_instance_id"]
                )
                deadline = self.anchor + expires - self.active["issued_at_ms"]
                require(deadline > now)
                if kind == "stream_stop":
                    self.stop()
                else:
                    require(m["ttl_sec"] == 60 and deadline > self.deadline)
                    self.deadline = deadline
                    response["applied_deadline_ms"] = expires
            self.last_seq = command
            self.last_issue = issued
        if len(self.receipts) >= 32:
            self.receipts.pop(next(iter(self.receipts)))
        self.receipts[key] = (m, response)
        return response
