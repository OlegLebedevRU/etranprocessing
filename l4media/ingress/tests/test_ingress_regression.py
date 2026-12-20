"""Isolated image smoke for L4RTP/1 with an authenticated, lease-bound route."""

import json
import os
import secrets
import socket
import struct
import sys
import time
from urllib.request import Request, urlopen


def run(host: str, port: int, control: int):
    token = os.environ["L4MEDIA_SERVICE_TOKEN"]
    sn = "smoke-" + secrets.token_hex(8)
    path = "/api/v1/media/sessions/"

    def call(endpoint: str, body: dict | None = None):
        data = None if body is None else json.dumps(body).encode()
        req = Request(
            f"http://{host}:{control}{endpoint}",
            data=data,
            headers={"X-Media-Service-Token": token, "Content-Type": "application/json"},
        )
        with urlopen(req, timeout=12) as res:
            return json.load(res)

    def wait_for(predicate):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            row = call("/stats/" + sn).get("session", {})
            if predicate(row):
                return row
            time.sleep(0.05)
        raise AssertionError("Expected publisher state was not observed")

    assert not call("/stats/" + sn)["transport_connected"]
    header = b"L4RT" + struct.pack("!BBH", 1, 0, len(sn)) + sn.encode()
    media = struct.pack("!BBHII", 128, 96, 1, 1, 1)
    frame = struct.pack("!BBH", 1, 0, len(media)) + media
    with socket.create_connection((host, port), timeout=3) as client:
        client.sendall(header[:6])
        client.sendall(header[6:] + frame)
        wait_for(lambda row: row.get("unrouted_packets") == 1)
        session = call(
            path + "start",
            {
                "session_id": sn,
                "sn": sn,
                "pin": secrets.token_hex(12),
                "operation_id": sn,
                "lease_expires_at": int(time.time()) + 60,
            },
        )
        assert session["state"] == "active"
        try:
            client.sendall(frame)
            first = wait_for(lambda row: row.get("fresh_rtp"))
            with socket.create_connection((host, port), timeout=3) as second:
                second.sendall(header + frame)
                newer = wait_for(lambda row: row.get("connection_epoch", 0) > first["connection_epoch"])
                assert newer["fresh_rtp"]
                assert client.recv(1) == b""
                second.sendall(b"\x03\0\0\0")
                wait_for(lambda row: row.get("keepalive_packets") == 1)
        finally:
            call(path + sn + "/stop", {"reason": "smoke_complete"})
        assert not call("/stats/" + sn).get("route_exists", False)
    print("Session routing and reconnect smoke passed")


if __name__ == "__main__":
    run(sys.argv[1], int(sys.argv[2]), int(sys.argv[3]))
