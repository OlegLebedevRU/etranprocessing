"""Local operator CLI. Keep sorting, formatting and stdout outside the media process."""

import argparse
import http.client
import itertools
import json
import math
import os
import struct
import time
from typing import Any

HEADER = struct.Struct("=8Q")
FRAME = struct.Struct("=2Q8I")


def distribution(values: list[int]) -> dict[str, int]:
    if not values:
        return {}
    values.sort()
    return {f"p{p}": values[math.ceil(p * len(values) / 100) - 1] for p in (50, 95, 99, 100)}


def report(raw: bytes, detail: bool = False) -> dict[str, Any]:
    until, count, reads, size, partial, invalid, stamps, dropped = HEADER.unpack_from(raw)
    rows = list(FRAME.iter_unpack(raw[HEADER.size :]))
    if rows:
        head = count % len(rows)
        rows = rows[head:] + rows[:head]
    pairs = list(itertools.pairwise(rows))
    result: dict[str, Any] = {
        "last_marker_age_ms": (time.monotonic_ns() // 1000 - rows[-1][1]) // 1000 if rows else None,
        "remaining_ms": max(0, until - time.monotonic_ns() // 1_000_000),
        "reads": reads,
        "kernel_stamps": stamps,
        "tcp_bytes": size,
        "partial_reads": partial,
        "invalid_rtp_headers": invalid,
        "feedback_dropped": dropped,
        "total_markers": count,
        "window": {
            "frames": len(rows),
            "packets": sum(r[4] for r in rows),
            "sequence_or_ssrc_changes": sum(r[5] for r in rows),
            "send_errors": sum(r[9] for r in rows),
            "frame_bytes": distribution([r[3] for r in rows]),
            "rtp_step": distribution([(b[2] - a[2]) & 0xFFFFFFFF for a, b in pairs]),
            "read_gap_us": distribution([b[0] - a[0] for a, b in pairs]),
            "send_gap_us": distribution([b[1] - a[1] for a, b in pairs]),
            "frame_span_us": distribution([r[6] for r in rows]),
            "read_to_send_us": distribution([r[7] for r in rows]),
            "kernel_to_read_us": distribution([r[8] for r in rows]) if stamps else None,
        },
    }
    if detail:
        result["columns"] = "read_us sent_us rtp_ts bytes packets breaks span_us work_us kernel_us errors"
        result["frames"] = rows
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("start", "read", "stop"))
    parser.add_argument("epochs", nargs="+", type=int)
    parser.add_argument("--seconds", type=int, default=60)
    parser.add_argument("--detail", action="store_true")
    args = parser.parse_args()
    headers = {
        "X-Media-Service-Token": os.environ["L4MEDIA_SERVICE_TOKEN"],
        "Content-Type": "application/json",
    }
    failed = False
    conn = http.client.HTTPConnection("127.0.0.1", 9100, timeout=4)
    try:
        for epoch in args.epochs:
            data = json.dumps({"epoch": epoch, "action": args.action, "seconds": args.seconds})
            conn.request("POST", "/api/v1/media/debug", data, headers)
            response = conn.getresponse()
            raw = response.read()
            if response.status != 200:
                failed = True
                result = {"error": json.loads(raw)["error"], "status": response.status}
            elif args.action == "read":
                result = report(raw, args.detail) if raw else {"active": False}
            else:
                result = {"active": args.action == "start"}
            print(json.dumps({"epoch": epoch, **result}, separators=(",", ":")))
    finally:
        conn.close()
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
