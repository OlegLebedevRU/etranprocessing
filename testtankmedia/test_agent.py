import json
import struct
from types import SimpleNamespace
from unittest.mock import Mock

import control as ctl
import pytest
from agent import Agent, unique
from media import MTU, PT, Packetizer, payloads


def test_exclusive_screen_keeps_screen_clock():
    from media import stream_profile

    assert stream_profile(True, True) == (15, 1, 0)
    assert stream_profile(True, False) == (15, 2, 1)
    assert stream_profile(False, False) == (20, 1, 0)


def test_reassembly():
    nal = b"\x65" + bytes(range(256)) * 20
    parts = list(payloads(nal))
    assert all(len(p) <= MTU and p[0] == 0x7C for p in parts)
    assert parts[0][1] == 0x85 and parts[-1][1] == 0x45
    assert b"".join(p[2:] for p in parts) == nal[1:]
    sender = Packetizer()
    sender.seq = 65535
    sender.timestamp = 4294967295
    block = b"".join(sender.batches([b"\x67abcd", nal]))
    for n in range(1 + len(parts)):
        kind, flag, size, v, pt, seq, ts, _ = struct.unpack_from("!BBHBBHII", block)
        assert (kind, flag, v, pt & 127, seq, ts) == (
            1,
            0,
            128,
            PT,
            (65535 + n) % 65536,
            4294967295,
        )
        assert bool(pt & 128) == (n == len(parts))
        block = block[4 + size :]
    assert not block and sender.timestamp == 4499


def test_topics():
    with pytest.raises(ValueError):
        json.loads('{"a":1,"a":2}', object_pairs_hook=unique)
    a = Agent.__new__(Agent)
    a.index = 1
    a.arm = True
    a.done = False
    a.subscribed = True
    a.sn = "test"
    a.camera = Mock()
    p = SimpleNamespace(
        qos=1,
        retain=False,
        payload=b"{}",
        topic="srv/test/ctl",
        properties=SimpleNamespace(CorrelationData=ctl.uid().encode()),
    )
    for patch in (
        dict(retain=True),
        dict(qos=0),
        dict(topic="srv/other/ctl"),
        dict(payload=b"0" * 4097),
    ):
        a.message(None, None, SimpleNamespace(**(vars(p) | patch)))
    a.arm = False
    a.message(None, None, p)
    a.camera.receive.assert_not_called()


@pytest.mark.parametrize("profile", ["low", "default"])
def test_access(profile):
    a = ctl.Camera(1, "test", profile)
    wake = dict(
        type="camera_enrollment_wake_v1",
        sn=a.sn,
        boot_id=a.boot,
        command_id=ctl.uid(),
        issuer_epoch=ctl.uid(),
    )
    corr = wake["command_id"].encode()
    snapshot = ctl.gauge(1, 0, a.boot, profile)["300"][0]["450"]
    camera = snapshot["cameras"][0]
    track = snapshot["media_observations"][0]["actual_track"]
    assert track["width"] == (960 if profile == "low" else 1920)
    assert camera["enrollment_wake_v1"] == a.boot
    for bad in (dict(boot_id=ctl.uid()), dict(sn="other"), dict(extra=True)):
        with pytest.raises(ValueError):
            a.receive(wake | bad, corr, 99)
    with pytest.raises(ValueError):
        a.receive(wake, ctl.uid().encode(), 99)
    hello = a.receive(wake, corr, 100)
    assert hello and hello["type"] == "camera_enrollment_hello"
    assert a.receive(wake, corr, 101) is None and a.until == 5100
    eid = hello["enrollment_id"]
    d = dict(
        contract_version=3,
        descriptor_revision=wake["command_id"],
        source_type="camera",
        source_id=ctl.SOURCE,
        geometry_generation=1,
        profile_id="default",
        tracks=[track],
    )
    b = dict(
        boot_id=a.boot,
        source_id=ctl.SOURCE,
        physical_camera_mac=ctl.mac(1),
        path_generation="port2/1/1",
        codec="h264",
        descriptor_sha256=ctl.digest(d),
    )
    offer = dict(
        type="camera_enrollment_offer",
        revision=ctl.ENR,
        boot_id=a.boot,
        sn="test",
        enrollment_id=eid,
        ctl_revision=ctl.CTL,
        camera_contract_revision=ctl.CAM,
        cadence_revision=ctl.CAD,
        media_contract_revision=ctl.MEDIA,
        issuer_generation=1,
        issuer_epoch=wake["issuer_epoch"],
        server_challenge=ctl.uid(),
        admission_floor=0,
        binding=b,
        binding_hash=ctl.digest(b),
        descriptor=d,
    )
    with pytest.raises(ValueError):
        a.receive(dict(offer, binding_hash="0" * 64), eid.encode(), 101)
    with pytest.raises(ValueError):
        a.receive(dict(offer, issuer_epoch=ctl.uid()), eid.encode(), 101)
    proof = a.receive(offer, eid.encode(), 102)
    assert proof
    a.receive(dict(proof, type="camera_enrollment_commit"), eid.encode(), 103)
    q: dict = dict(
        type="camera_readiness_query",
        v=1,
        sn="test",
        issuer_epoch=offer["issuer_epoch"],
        camera_admission_revision=ctl.CTL,
        binding=b,
        admission_seq=1,
        readiness_nonce=ctl.uid(),
        issued_at_ms=50000,
        expires_at_ms=55000,
    )
    cmd: dict = dict(
        q,
        type="stream_start",
        command_id=ctl.uid(),
        command_seq=1,
        lease_id=ctl.uid(),
        stream_instance_id=ctl.uid(),
        profile="default",
        mode="usb-camera",
        source_id=ctl.SOURCE,
        expires_at_ms=110000,
    )
    cid = cmd["command_id"].encode()
    nonce = q["readiness_nonce"].encode()
    with pytest.raises(ValueError):
        a.receive(cmd, cid, 150)
    a.receive(q, nonce, 200)
    for wrong in (
        dict(sn="other"),
        dict(issuer_epoch=ctl.uid()),
        dict(readiness_nonce=ctl.uid()),
        dict(binding=dict(b, codec="h265")),
        dict(expires_at_ms=120000),
    ):
        with pytest.raises(ValueError):
            a.receive(cmd | wrong, cid, 201)
    ack = a.receive(cmd, cid, 300)
    other = dict(wake, command_id=ctl.uid())
    with pytest.raises(ValueError):
        a.receive(other, other["command_id"].encode(), 301)
    assert a.receive(cmd, cid, 350) == ack and a.deadline == 60200
    renew: dict = dict(
        cmd,
        type="lease_renew",
        command_seq=2,
        command_id=ctl.uid(),
        ttl_sec=60,
        issued_at_ms=70000,
        expires_at_ms=130000,
    )
    for field in ("profile", "mode", "source_id"):
        renew.pop(field)
    rid = renew["command_id"].encode()
    with pytest.raises(ValueError):
        a.receive(dict(renew, lease_id=ctl.uid()), rid, 20300)
    a.receive(renew, rid, 20300)
    assert a.deadline == 80200
    a.expire(80200)
    assert not a.active
    with pytest.raises(ValueError):
        a.receive(cmd, cid, 80201)
    with pytest.raises(ValueError):
        a.receive(q, nonce, 80202)


def test_desktop_contract(monkeypatch):
    import time

    from desktop import DISPLAY, DISPLAY_TRACK, Desktop

    desk = Desktop("test")
    monkeypatch.setattr(time, "time_ns", lambda: 100000000000)

    def command(kind, **values):
        key = ctl.uid()
        message = dict(
            v=2,
            type=kind,
            sn="test",
            command_id=key,
            issued_at_ms=100000,
            expires_at_ms=105000,
            **values,
        )
        return desk.receive(message, key.encode(), 500)

    status = desk.status(1, True)
    assert status["inventory"]["displays"][0]["policy"] == "view" and status["inventory"]["cameras"]
    assert not desk.status(1, False)["inventory"]["cameras"]
    ack = command("inventory_get", source_id=DISPLAY)
    assert ack and isinstance(ack["video_capabilities"], dict)
    cap = ack["video_capabilities"]
    low, default = cap["video"][0]["profiles"]
    assert low["track"] == dict(DISPLAY_TRACK, width=960, height=540)
    assert default["track"] == DISPLAY_TRACK
    common = dict(
        lease_id=ctl.uid(), agent_instance_id=cap["agent_instance_id"], stream_instance_id=ctl.uid()
    )
    desc = dict(
        contract_version=3,
        descriptor_revision=ctl.uid(),
        source_type="desktop",
        source_id=DISPLAY,
        geometry_generation=1,
        profile_id="default",
        tracks=[DISPLAY_TRACK],
    )
    result = command(
        "stream_start",
        **common,
        operation_id=ctl.uid(),
        descriptor=desc,
        capability_revision=cap["capability_revision"],
        lease_expires_at_ms=160000,
        codec_policy="auto",
        resolved_codec="h264",
    )
    assert result and result["actual_descriptor"] == desc and desk.deadline == 60500
    common.update(descriptor_revision=str(desc["descriptor_revision"]))
    with pytest.raises(ValueError):
        command("stream_stop", **(common | {"lease_id": ctl.uid()}))
    with pytest.raises(ValueError):
        command("mouse_click", **common)
    assert command("lease_renew", **common, lease_expires_at_ms=180000) is None
    receipt = command("lease_renew", **common, lease_expires_at_ms=190000, receipt=True)
    assert receipt and receipt["result"] == "renewed" and receipt["applied_deadline_ms"] == 190000
    assert receipt["lease_id"] == common["lease_id"] and receipt["code"] == "media_channels_v1"
    desk.expire(60501)
    assert desk.active
    stopped = command("stream_stop", **common)
    assert stopped is not None
    assert (
        stopped["result"] == "stopped"
        and stopped["stream_instance_id"] == common["stream_instance_id"]
    )
    assert not desk.active


def test_synthetic_input_requires_live_exclusive_display(monkeypatch):
    import time

    from desktop import Desktop

    desk = Desktop("test", control=True)
    view = desk.status(1, False)
    assert "media_channels_v1" not in view["capabilities"]
    assert view["inventory"]["displays"][0]["policy"] == "input"
    assert view["stream"]["mode"] == "desktop" and view["stream"]["state"] == "stopped"
    assert "stream" not in Desktop("test").status(1, True)
    assert "stream" not in desk.status(1, False, False)
    monkeypatch.setattr(time, "time_ns", lambda: 100000000000)
    desk.active = dict(lease_id=ctl.uid(), stream_instance_id=ctl.uid(), issued_at_ms=99000)
    stream = desk.status(1, False)["stream"]
    assert stream["state"] == "running"
    assert stream["stream_instance_id"] == desk.active["stream_instance_id"]
    desk.deadline = 3000

    def send(action="mouse_click", **patch):
        msg: dict = dict(
            desk.active,
            issued_at_ms=99000,
            v=1,
            sn="test",
            desktop_id=desk.display,
            source_id=desk.display,
            command_id=ctl.uid(),
            type=action,
            expires_at_ms=101000,
            x=100,
            y=123,
            button="left",
        )
        msg.update(patch)
        return desk.receive(msg, msg["command_id"].encode(), 500)

    assert send("pointer_move") is None
    assert (send() or {})["result"] == "injected"
    assert (send("key_event", kind="up", vk=37) or {})["result"] == "injected"
    for field in ("lease_id", "stream_instance_id", "source_id", "desktop_id"):
        with pytest.raises(ValueError):
            send(**{field: ctl.uid()})
    desk.expire(3000)
    with pytest.raises(ValueError):
        send(lease_id=ctl.uid(), stream_instance_id=ctl.uid())


def test_screen_expiry_without_next_command():
    from desktop import Desktop

    agent = Agent.__new__(Agent)
    agent.mode = "screen"
    agent.camera = Mock()
    agent.desktop = Desktop("test")
    agent.desktop.active = {"id": "test"}
    agent.desktop.deadline = 10
    agent.log = Mock()
    task = Mock()
    task.done.return_value = False
    agent.streams = {"screen": task}
    agent.tick_streams(10)
    assert not agent.desktop.active and not agent.streams
    task.cancel.assert_called_once()
    agent.log.assert_called_once_with("expired", channel="screen")
    agent.camera.expire.assert_not_called()


def test_mapped_motion_starts_at_independent_idr():
    from pathlib import Path
    from tempfile import TemporaryDirectory

    with TemporaryDirectory() as work:
        check_motion_phase(Path(work))


def check_motion_phase(tmp_path):
    from media import read_clip

    start = b"\x00\x00\x01"
    path = tmp_path / "screen-motion.h264"
    parts = []
    for n in range(450):
        parts.append(b"\x00" + start + b"\x09\xf0")
        if n % 15 == 0:
            parts.extend(
                [
                    start + b"\x67\x64\x00\x33",
                    start + b"\x68\xaa",
                    start + b"\x65" + bytes([1 + n // 15]) + b"x" * 1600,
                ]
            )
        else:
            parts.append(start + b"\x41\xff")
    path.write_bytes(b"".join(parts))
    frames = read_clip(path, phase=28)
    assert len(frames) == 450 and frames[0][-1][1] == 29 and frames[30][-1][1] == 1
    assert frames[0][-1].readonly
    assert b"".join(Packetizer(15).batches(frames[0]))
    frames.clear()


@pytest.mark.parametrize("packets", [1, 16, 17, 32, 119])
def test_pacing_keeps_wire_identity(packets):
    from copy import copy

    from media import BURST_PACKETS

    sender = Packetizer(15)
    sender.seq = 65533
    paced = copy(sender)
    frame = [b"\x65" + b"x" * ((MTU - 2) * packets)]
    baseline = list(sender.batches(frame))
    groups = list(paced.batches(frame, paced=True))
    assert len(baseline) == 1
    assert len(groups) == (packets + BURST_PACKETS - 1) // BURST_PACKETS
    assert b"".join(groups) == baseline[0]
    assert (paced.timestamp, paced.seq, paced.packets) == (sender.timestamp, sender.seq, packets)
