"""Passive MQTT log correlation. Only reduced snapshots cross the host boundary."""

import base64
import collections
import datetime as dt
import http.client
import ipaddress
import json
import logging
import os
import re
import subprocess
import threading
import time
from pathlib import Path

OUT = Path(os.environ.get("MQTT_OBSERVATIONS", "/run/mb-mqtt-observer/observations.json"))
BROKER = os.environ.get("MQTT_CONTAINER", "rabbitmq")
ANSI = re.compile(r"\x1b\[[\d;]*m")
PID = re.compile(r"<\d+\.\d+\.\d+>")
PEER = re.compile(r"Rejected MQTT connection (\S+) -> \S+:8883\b")
CREDENTIAL = re.compile(r"failed to authenticate: user '([^']{1,128})'")
MISMATCH = re.compile(
    r'client_id in the certificate .*?does not match the client-provided ID \(<<"([^"]{1,128})">>\)'
)
TIMEOUT = re.compile(r"timeout error during handshake .*?peer (\S+)")
lock = threading.Lock()
events = collections.OrderedDict()
pending = collections.OrderedDict()
success = {}
active = {}
previous_ports = {}
sample_at = 0
history_since = int(time.time())
stream_live = False
loss_at = 0
cursor = ""
cursor_counts = collections.Counter()


def address(peer):
    try:
        host, port = peer.rsplit(":", 1)
        if not port.isdigit():
            return None
        return str(ipaddress.ip_address(host.strip("[]")))
    except ValueError:
        return None


def record(stamp, ip, identity, reason):
    global loss_at
    if not ip or stamp < time.time() - 86400:
        return
    key = (stamp // 60, ip, identity, reason)
    row = events.get(key)
    if row:
        row[0] += 1
        row[2] = stamp
    else:
        if len(events) >= 160000:
            events.popitem(last=False)
            loss_at = int(time.time())
        events[key] = [1, stamp, stamp]


def consume(line):
    timestamp, _, msg = line.partition(" ")
    try:
        stamp = int(dt.datetime.fromisoformat(timestamp[:19] + "+00:00").timestamp())
    except ValueError:
        return
    msg = ANSI.sub("", msg)
    pid = PID.search(msg)
    if not pid:
        return
    key = pid[0]
    credential = CREDENTIAL.search(msg)
    mismatch = MISMATCH.search(msg)
    if match := credential or mismatch:
        identity = match[1]
        pending[key] = (stamp, identity, "credentials" if credential else "client_id")
        if len(pending) > 8192:
            pending.popitem(last=False)
        return
    match = PEER.search(msg)
    if match:
        item = pending.pop(key, None)
        identity, reason = item[1:] if item and abs(stamp - item[0]) <= 10 else ("", "refused")
        record(stamp, address(match[1]), identity, reason)
    elif "mqtt/ssl" in msg and (match := TIMEOUT.search(msg)):
        record(stamp, address(match[1].rstrip(",.")), "", "tls_timeout")


def follow():
    global stream_live, cursor, cursor_counts
    while True:
        since = cursor or "24h"
        replay = cursor_counts.copy()
        with subprocess.Popen(
            ["docker", "logs", "--follow", "--timestamps", "--since", since, BROKER],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
        ) as proc:
            assert proc.stdout is not None
            for line in proc.stdout:
                ts = line.partition(" ")[0]
                if len(ts) < 20 or not ts.startswith("20"):
                    continue
                with lock:
                    if ts == since and replay[line] > 0:
                        replay[line] -= 1
                        continue
                    if cursor != ts:
                        cursor, cursor_counts = ts, collections.Counter()
                    cursor_counts[line] += 1
                    consume(line)
                    stream_live = True
        with lock:
            stream_live = False
        time.sleep(5)


def connections():
    # Resolve again after container replacement. Never follow HTTP redirects.
    address = subprocess.check_output(
        [
            "docker",
            "inspect",
            "--format",
            "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",
            BROKER,
        ],
        timeout=4,
        text=True,
    )
    host = ipaddress.IPv4Address(address.strip())
    secret = (Path(os.environ["CREDENTIALS_DIRECTORY"]) / "rabbitmq").read_bytes().strip()
    auth = base64.b64encode(b"mb_mqtt_observer:" + secret).decode("ascii")
    client = http.client.HTTPConnection(str(host), 15672, timeout=8)
    try:
        client.request(
            "GET",
            "/rabbitmq/api/connections?columns=protocol,user,peer_host,peer_port",
            headers={"Authorization": "Basic " + auth},
        )
        response = client.getresponse()
        if response.status != 200:
            raise http.client.HTTPException(f"Management HTTP {response.status}")
        return json.load(response)
    finally:
        client.close()


def mqtt_peers(rows):
    # Reject partial responses rather than reporting missing neighbours as disconnected.
    if not isinstance(rows, list):
        raise ValueError("Expected connections array")
    peers = collections.defaultdict(set)
    ports = collections.defaultdict(set)
    for row in rows:
        protocol = row["protocol"]
        if not isinstance(protocol, str):
            raise ValueError("Invalid protocol")
        if not protocol.startswith("MQTT "):
            continue
        ip = str(ipaddress.ip_address(row["peer_host"]))
        user, port = row["user"], row["peer_port"]
        if not isinstance(user, str) or not user or type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("Incomplete MQTT connection")
        user = user[:128]
        peers[ip].add(user)
        ports[ip, user].add(port)
    return peers, ports


def sample():
    global active, sample_at, history_since, previous_ports, loss_at
    while True:
        try:
            peers, ports = mqtt_peers(connections())
            now = int(time.time())
            with lock:
                if sample_at and now - sample_at > 120:
                    history_since = now
                elif sample_at:
                    for key, current in ports.items():
                        if key in success:
                            for _ in current - previous_ports.get(key, set()):
                                record(now, key[0], key[1], "reconnect")
                previous_ports = ports
                active, sample_at = peers, now
                for ip, users in peers.items():
                    for user in users:
                        success.pop((ip, user), None)
                        if len(success) >= 160000:
                            del success[next(iter(success))]
                            loss_at = now
                        success[ip, user] = now
        except (
            OSError,
            subprocess.SubprocessError,
            http.client.HTTPException,
            ValueError,
            KeyError,
            TypeError,
        ) as exc:
            logging.warning("MQTT snapshot unavailable (%s)", type(exc).__name__)
        time.sleep(55)


def snapshot(now):
    for k in list(events):
        if k[0] < (now - 86400) // 60:
            del events[k]
    for k in list(success):
        if success[k] < now - 86400:
            del success[k]
    rows = {}
    for (minute, ip, user, reason), (count, first, last) in events.items():
        key = ip, user, reason
        if key not in rows:
            rows[key] = dict(
                ip=ip, login=user, reason=reason, counts=[0, 0, 0], first=first, last=last
            )
        row = rows[key]
        for i, window in enumerate((5, 60, 1440)):
            if 0 <= now // 60 - minute < window:
                row["counts"][i] += count
        row["last"] = max(last, row["last"])
    ranked = sorted(rows.values(), key=lambda r: (r["counts"][1], r["last"]), reverse=True)
    return dict(
        at=now,
        live=stream_live,
        sample_at=sample_at,
        history_since=history_since,
        incomplete=len(ranked) > 4000 or loss_at > now - 86400,
        rows=ranked[:4000],
        active={ip: sorted(v) for ip, v in active.items()},
        success=[[ip, user, stamp] for (ip, user), stamp in success.items()],
    )


if __name__ == "__main__":
    for target in (follow, sample):
        threading.Thread(target=target, daemon=True).start()
    while True:
        with lock:
            result = snapshot(int(time.time()))
        tmp = OUT.with_suffix(".tmp")
        tmp.write_text(json.dumps(result, separators=(",", ":")), encoding="utf8")
        tmp.replace(OUT)
        time.sleep(5)
