#!/bin/sh
# Run from the stack directory. Never print the resolved environment.
set -eu
python3 - "$@" <<'PY'
import json
import re
import subprocess
import sys
from pathlib import Path

def docker(*args):
    return subprocess.check_output(["sudo", "docker", *args], text=True)

def config(*files):
    args = [arg for path in files for arg in ("-f", path)]
    if "--archive" in sys.argv:
        args.extend(["--profile", "archive"])
    return json.loads(docker("compose", "-p", "l4media", *args, "config", "--format", "json"))

files = ["compose.yaml"]
required = {"ingress", "nginx", "janus"}
if "--archive" in sys.argv:
    files.append("compose.archive.yaml")
    required.add("archive-worker")
base = config(*files)
if "--archive" in sys.argv:
    if Path("compose.override.yaml").is_file():
        files.append("compose.override.yaml")
    effective = config(*files)
else:
    effective = config()
if set(effective["services"]) != required or effective.get("name") != "l4media":
    raise SystemExit("Unexpected media services or project")
for service in required:
    ref = base["services"][service].get("image", "")
    if not re.fullmatch(r"[^@\s]+@sha256:[0-9a-f]{64}", ref):
        raise SystemExit(f"Missing immutable digest for {service}")
    if effective["services"][service].get("image") != ref:
        raise SystemExit(f"Override image differs from the release for {service}")
    if "--before-pull" not in sys.argv:
        local = docker("image", "inspect", "--format", "{{json .RepoDigests}}", ref)
        if ref not in (json.loads(local) or []):
            raise SystemExit(f"Local digest mismatch for {service}")
PY
