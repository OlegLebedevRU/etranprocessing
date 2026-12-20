"""Integrate the reviewed overlay into the default Compose without rewriting other settings."""

import argparse
import json
import subprocess
import tempfile
from pathlib import Path

import yaml

OVERLAY = Path(__file__).with_name("compose.yaml")
PORTAL = "menubuilder-backend"


def merge(source, overlay):
    expected = yaml.safe_load(source)
    services = expected["services"]
    check = services["rabbitmq"]["healthcheck"]
    desired = overlay["rabbitmq"]["healthcheck"]["test"]
    mounts = overlay[PORTAL]["volumes"]
    if check["test"] == desired and services[PORTAL].get("volumes") == mounts:
        return source
    if (
        check["test"] != ["CMD", "rabbitmq-diagnostics", "-q", "ping"]
        or "volumes" in services[PORTAL]
    ):
        raise ValueError("Unexpected healthcheck or existing portal mounts, review before merging")

    # Use YAML positions so comments, interpolation, secrets and scalar types survive unchanged.
    def node(parent, *keys):
        for key in keys:
            parent = next(v for k, v in parent.value if k.value == key)
        return parent

    tree = node(yaml.compose(source), "services")
    health = node(tree, "rabbitmq", "healthcheck")
    test = node(health, "test")
    portal = node(tree, PORTAL)
    if portal.flow_style or health.flow_style or test.flow_style:
        raise ValueError("Expected block-style production Compose")
    check["test"] = desired
    services[PORTAL]["volumes"] = mounts
    lines = source.splitlines(keepends=True)
    # Descending positions keep the original offsets valid.
    edits = [
        (
            test.start_mark.line,
            test.value[-1].end_mark.line + 1,
            " " * (health.start_mark.column + 2) + json.dumps(desired) + "\n",
        ),
        (
            portal.start_mark.line,
            portal.start_mark.line,
            " " * portal.start_mark.column + "volumes: " + json.dumps(mounts) + "\n",
        ),
    ]
    for start, end, text in sorted(edits, reverse=True):
        lines[start:end] = [text]
    updated = "".join(lines)
    if yaml.safe_load(updated) != expected:
        raise ValueError("Unexpected changes to base Compose")
    return updated


def effective(base):
    override = base.with_name("compose.override.yaml")
    args = ["sudo", "-n", "docker", "compose", "-f", str(base), "-f", str(override)]
    return json.loads(subprocess.check_output([*args, "config", "--format", "json"]))


def configure(base, apply):
    if base.is_symlink() or base.stat().st_uid or base.stat().st_mode & 0o077:
        raise ValueError("Expected private root-owned base file")
    original = base.read_bytes()
    overlay = yaml.safe_load(OVERLAY.read_text())["services"]
    updated = merge(original.decode(), overlay).encode()
    if updated == original:
        print("Already configured")
        return
    before = effective(base)
    before["services"]["rabbitmq"]["healthcheck"]["test"] = overlay["rabbitmq"]["healthcheck"][
        "test"
    ]
    if before["services"][PORTAL].get("volumes"):
        raise ValueError("Portal already has mounts in override")
    before["services"][PORTAL]["volumes"] = overlay[PORTAL]["volumes"]
    with tempfile.NamedTemporaryFile(dir=base.parent, delete=False) as handle:
        candidate = Path(handle.name)
    try:
        candidate.write_bytes(updated)
        after = effective(candidate)
        for config in (before, after):
            for volume in config["services"][PORTAL]["volumes"]:
                if volume.get("bind") == {} or volume.get("bind") == {"create_host_path": False}:
                    del volume["bind"]
            config["services"][PORTAL]["volumes"].sort(key=lambda v: v["target"])
        if after != before or base.read_bytes() != original:
            raise ValueError("Effective Compose differs beyond the approved changes")
        if apply:
            candidate.replace(base)
        print("Verified Compose", "applied" if apply else "dry run")
    finally:
        candidate.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("base", type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        configure(args.base, args.apply)
    except yaml.YAMLError:
        raise SystemExit("Cannot parse Compose safely") from None
