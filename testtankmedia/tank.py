#!/usr/bin/env python3
"""Operate one bounded group of three testtankmedia agents under user systemd."""

import argparse
import contextlib
import json
import os
import re
import subprocess
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parent
RUNS = ROOT / "runs"
UNIT = "testtankmedia.service"
MAX_SCREENS = 15
KEEP = 20


class TankError(Exception):
    def __init__(self, message, code=1):
        self.code = code
        super().__init__(message)


def execute(*args, env=None, stdin=None):
    result = subprocess.run(
        args, cwd=ROOT, env=env, input=stdin, capture_output=True, text=True, timeout=25
    )
    if result.returncode:
        reason = (result.stderr or result.stdout).strip().splitlines()
        raise TankError(f"{args[0]}: {reason[-1][:240] if reason else result.returncode}")
    return result.stdout.strip()


def inventory():
    names = (ROOT / "inventory").read_text().splitlines()
    if not 3 <= len(names) <= MAX_SCREENS or len(set(names)) != len(names):
        raise TankError("inventory must contain 3 to 15 distinct SN")
    for n, sn in enumerate(names, 1):
        if not re.fullmatch(rf"a4b{1000013 + n}c\d{{5}}d\d{{6}}", sn, flags=re.ASCII):
            raise TankError(f"unexpected testtankmedia identity in slot {n}")
    return names


def doctor():
    host = (ROOT / "camera-host").read_text().strip()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]{0,251}", host):
        raise TankError("invalid camera-host")
    if execute("loginctl", "show-user", str(os.getuid()), "-p", "Linger", "--value") != "yes":
        raise TankError("loginctl enable-linger is required to survive SSH logout")
    execute("systemctl", "--user", "show", "--property=Version", "--value")
    execute("sha256sum", "-c", "--strict", "--quiet", "SHA256SUMS")
    env = dict(
        os.environ, CAMERA_HOST=host, PYTHONDONTWRITEBYTECODE="1", PYTHONPATH=str(ROOT / "paho.whl")
    )
    devices = []
    for i, sn in enumerate(inventory(), 1):
        folder = ROOT / "identity" / sn
        key = folder / "device.key"
        if key.is_symlink() or key.stat().st_mode & 0o077:
            raise TankError(f"unsafe key permissions for camera {i}")
        chain = str(folder / "chain.pem")
        # Only trust the root here. A missing intermediate in the transmitted
        # chain is otherwise silently supplied by the local issuer bundle.
        root = execute("openssl", "x509", "-in", str(folder / "issuer.pem"))
        execute(
            "openssl",
            "verify",
            "-trusted",
            "/dev/stdin",
            "-untrusted",
            chain,
            "-purpose",
            "sslclient",
            chain,
            stdin=root + "\n",
        )
        identity = execute(
            "openssl",
            "x509",
            "-in",
            chain,
            "-noout",
            "-nameopt",
            "RFC2253",
            "-subject",
            "-enddate",
            "-checkend",
            "3600",
        )
        subject = identity.splitlines()[0].removeprefix("subject=").split(",")
        if not {f"CN={sn}", "O=1", f"OU={1000013 + i}"}.issubset(subject):
            raise TankError(f"certificate identity mismatch for camera {i}")
        if i <= 3:
            execute("python3", "agent.py", str(i), "--offline", "--mode", "both", env=env)
        else:
            import ssl

            ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT).load_cert_chain(chain, key)
        devices.append(
            dict(
                camera=i,
                device_id=1000013 + i,
                sn=sn,
                expires=identity.split("notAfter=")[1].splitlines()[0],
            )
        )
    return dict(state="ok", devices=devices), host


def running():
    state = execute("systemctl", "--user", "show", UNIT, "--property=ActiveState", "--value")
    return state in ("active", "activating", "reloading", "deactivating")


def current():
    path = RUNS / "current"
    if not path.exists():
        return None
    key = path.read_text().strip()
    if not re.fullmatch("[a-f0-9]{32}", key):
        raise TankError("invalid run metadata")
    return key


def events(path):
    if path.exists():
        with path.open(encoding="utf-8") as log:
            for line in log:
                if line.endswith("\n"):
                    yield json.loads(line)


def summarize(rows, active, now):
    info = dict(
        subscribed=False, streaming=False, offline=False, starts=0, stops=0, renews=0, rejected=0
    )
    sending = False
    last_sent = None
    for row in rows:
        kind = row.get("kind")
        event = row["event"]
        info["last_event_at"] = row["time"]
        if event == "subscribed":
            info["subscribed"] = True
        elif event == "offline":
            info["offline"] = True
            sending = False
        elif event == "rejected":
            info["rejected"] += 1
        elif event == "sent":
            sending = True
            last_sent = datetime.fromisoformat(row["time"]).timestamp()
            for field in ("frames", "packets", "bytes", "elapsed"):
                info[field] = row[field]
            if row["elapsed"] > 0:
                info["mbps"] = round(row["bytes"] * 8 / row["elapsed"] / 1e6, 3)
        elif kind in ("mouse_click", "pointer_move", "key_event"):
            info[kind] = info.get(kind, 0) + 1
        elif kind == "stream_start":
            info["starts"] += 1
        elif kind == "lease_renew":
            info["renews"] += 1
        elif event in ("expired", "transport_error"):
            sending = False
        elif kind == "stream_stop":
            info["stops"] += 1
            sending = False
    info["online"] = bool(active and info["subscribed"] and not info["offline"])
    info["streaming"] = bool(info["online"] and sending and last_sent and 0 <= now - last_sent < 8)
    return info


def status(expected=None):
    key = current()
    if expected and key != expected:
        raise TankError("run ID mismatch", 4)
    if not key:
        return dict(state="stopped", run_id=None, online=0, streaming=0, devices=[])
    folder = RUNS / key
    meta = json.loads((folder / "meta.json").read_text())
    active = running()
    now = time.time()
    devices = []
    mode = meta.get("mode", "camera")
    channels = ("camera", "screen") if mode == "both" else (mode,)
    count = meta.get("count", 3)
    for i in range(1, count + 1):
        rows = list(events(folder / f"{i}.jsonl"))
        for channel in channels:
            metrics = summarize(
                (r for r in rows if r.get("channel", channel) == channel), active, now
            )
            devices.append(dict(camera=i, channel=channel, device_id=1000013 + i, **metrics))
    online = len({d["device_id"] for d in devices if d["online"]})
    streams = sum(d["streaming"] for d in devices)
    if active:
        state = (
            "streaming" if streams == len(devices) else "ready" if online == count else "starting"
        )
    else:
        exit_file = folder / "exit"
        clean = (
            exit_file.exists()
            and exit_file.read_text().strip() == "0"
            and all(d["offline"] for d in devices)
        )
        state = "stopped" if clean else "failed"
    return dict(state=state, run_id=key, online=online, streaming=streams, devices=devices, **meta)


def wait_for(target, timeout, expected):
    deadline = time.monotonic() + timeout
    while True:
        result = status(expected)
        state = result["state"]
        if state == target or (target == "ready" and state == "streaming"):
            return result
        if state == "failed" or (state == "stopped" and target != "stopped"):
            raise TankError("agents not running; check tank logs --errors")
        if time.monotonic() >= deadline:
            raise TankError(f"timeout waiting for {target}, state={state}", 3)
        time.sleep(0.35)


def launch(seconds, mode="camera", camera_profile="default", count=3, motion=None):
    import shutil

    if motion and mode != "screen":
        raise TankError("motion requires screen mode")
    if not 1 <= count <= (MAX_SCREENS if mode == "screen" else 3):
        raise TankError("only screen runs support more than three devices")

    if running():
        key = current()
        path = RUNS / key / "meta.json" if key else None
        meta = json.loads(path.read_text()) if path and path.is_file() else {}
        if (
            meta.get("motion") != motion
            or meta.get("count", 3) != count
            or meta.get("mode", "camera") != mode
            or meta.get("camera_profile", "default") != camera_profile
        ):
            raise TankError("running mode differs, stop that run first", 4)
        return key, False
    report, host = doctor()
    if count > len(report["devices"]):
        raise TankError("insufficient enrolled identities")
    if motion:
        from media import read_clip

        read_clip(ROOT / "screen-motion.h264")
    key = uuid4().hex
    folder = RUNS / key
    folder.mkdir()
    started = datetime.now(UTC)
    meta = dict(
        mode=mode,
        count=count,
        motion=motion,
        camera_profile=camera_profile,
        started_at=started.isoformat(timespec="seconds"),
        seconds=seconds,
    )
    (folder / "meta.json").write_text(json.dumps(meta))
    for file in ("errors.log", *(f"{i}.jsonl" for i in range(1, count + 1))):
        (folder / file).touch()
    tmp = RUNS / "current.tmp"
    tmp.write_text(key)
    tmp.replace(RUNS / "current")
    execute(
        "systemd-run",
        "--user",
        "--quiet",
        "--collect",
        f"--unit={UNIT}",
        "--service-type=exec",
        f"--working-directory={ROOT}",
        f"--setenv=CAMERA_HOST={host}",
        f"--setenv=TANK_LOG_DIR={folder}",
        "--property=KillMode=mixed",
        "--property=TimeoutStopSec=10s",
        "--property=UMask=0077",
        "--property=NoNewPrivileges=yes",
        f"--property=RuntimeMaxSec={seconds + 15}s",
        f"--property=StandardError=append:{folder}/errors.log",
        "/usr/bin/bash",
        str(ROOT / "run.sh"),
        "armed",
        str(seconds),
        mode,
        camera_profile,
        str(count),
        *(["--motion", motion] if motion else []),
    )
    previous = sorted(
        (
            p
            for p in RUNS.iterdir()
            if p != folder
            and re.fullmatch("[0-9a-f]{32}", p.name)
            and p.is_dir()
            and not p.is_symlink()
            and (p / "meta.json").is_file()
        ),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for old in previous[KEEP - 1 :]:
        shutil.rmtree(old)
    return key, True


@contextlib.contextmanager
def locked():
    import fcntl

    with (RUNS / "control.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def bounded(low, high):
    def parse(value):
        number = int(value)
        if not low <= number <= high:
            raise argparse.ArgumentTypeError(f"expected {low}..{high}")
        return number

    return parse


def arguments():
    parser = argparse.ArgumentParser(
        prog="tank", description="Manage leased camera and synthetic display channels"
    )
    sub = parser.add_subparsers(dest="action", required=True)
    for action in ("start", "status", "wait", "stop", "doctor", "logs"):
        cmd = sub.add_parser(action)
        if action != "logs":
            cmd.add_argument("--json", action="store_true")
        if action in ("wait", "stop", "status", "logs"):
            cmd.add_argument("--run-id")
        if action == "start":
            cmd.add_argument("--motion", choices=("burst", "paced", "control"))
            cmd.add_argument("--count", type=bounded(1, MAX_SCREENS), default=3)
            cmd.add_argument("--camera-profile", choices=("low", "default"), default="default")
            cmd.add_argument("--mode", choices=("camera", "screen", "both"), default="camera")
            cmd.add_argument("--seconds", type=bounded(10, 3600), default=600)
        if action == "wait":
            cmd.add_argument("target", choices=["ready", "streaming", "stopped"])
            cmd.add_argument("--timeout", type=bounded(1, 3600), default=30)
        if action == "logs":
            cmd.add_argument("--lines", type=bounded(1, 5000), default=15)
            cmd.add_argument("--follow", action="store_true")
            choice = cmd.add_mutually_exclusive_group()
            choice.add_argument("--camera", type=int, choices=range(1, MAX_SCREENS + 1))
            choice.add_argument("--errors", action="store_true")
    return parser.parse_args()


def run(args: argparse.Namespace) -> dict:
    os.umask(0o077)
    RUNS.mkdir(exist_ok=True)
    if args.action == "doctor":
        return doctor()[0]
    if args.action == "logs":
        key = args.run_id or current()
        if not key or not re.fullmatch("[0-9a-f]{32}", key):
            raise TankError("unknown run")
        count = json.loads((RUNS / key / "meta.json").read_text()).get("count", 3)
        names = (
            ["errors.log"]
            if args.errors
            else [f"{i}.jsonl" for i in range(1, count + 1) if not args.camera or i == args.camera]
        )
        flags = ["-f"] if args.follow else []
        os.execvp(
            "tail",
            [
                "tail",
                "-q",
                "-n",
                str(args.lines),
                *flags,
                *(str(RUNS / key / name) for name in names),
            ],
        )
    if args.action == "wait":
        return wait_for(args.target, args.timeout, args.run_id or current())
    with locked():
        if args.action == "start":
            key, created = launch(
                args.seconds, args.mode, args.camera_profile, args.count, args.motion
            )
            if not key:
                raise TankError("active unit without run ID")
            try:
                result = wait_for("ready", 20, key)
            except TankError:
                if created and running():
                    execute("systemctl", "--user", "stop", UNIT)
                raise
            return dict(result, created=created)
        if args.action == "stop":
            if args.run_id and current() != args.run_id:
                raise TankError("run ID mismatch", 4)
            if running():
                execute("systemctl", "--user", "stop", UNIT)
        return status(args.run_id)


def main():
    args = arguments()
    try:
        result = run(args)
    except (OSError, TankError, subprocess.TimeoutExpired, ValueError) as error:
        print(
            json.dumps({"error": str(error)}) if getattr(args, "json", False) else str(error),
            file=sys.stderr,
        )
        return getattr(error, "code", 1)
    if args.json:
        print(json.dumps(result))
    else:
        print("tank", result["state"], result.get("run_id") or "")
        if "seconds" in result:
            print(
                f"{result['started_at']}  TTL {result['seconds']}s  "
                f"MQTT {result['online']}/{result.get('count', 3)}  "
                f"RTP {result['streaming']}/{len(result['devices'])}"
            )
        for device in result["devices"]:
            print(
                device["device_id"],
                " ".join(f"{k}={v}" for k, v in device.items() if k not in ("camera", "device_id")),
            )
    return int(result["state"] == "failed")


if __name__ == "__main__":
    sys.exit(main())
