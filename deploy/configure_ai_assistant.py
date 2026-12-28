"""Install the MenuBuilder AI environment from JSON on stdin. Run as root."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml

SERVICE = "menubuilder-backend"
KEYS = {
    "AI_ASSISTANT_ENABLED",
    "AI_ORGANIZATIONS",
    "YANDEX_AI_MODEL",
    "YANDEX_AI_API_KEY",
    "YANDEX_AI_FOLDER_ID",
}


def render(values: dict[str, str]) -> bytes:
    if set(values) != KEYS or any(
        not isinstance(v, str) or not v.strip() or any(c in v for c in "\r\n\0")
        for v in values.values()
    ):
        raise ValueError("Invalid AI settings")
    ids = json.loads(values["AI_ORGANIZATIONS"])
    if not isinstance(ids, list) or not all(type(i) is int and i > 0 for i in ids):
        raise ValueError("Invalid organization list")
    if values["AI_ASSISTANT_ENABLED"].lower() not in ("true", "false", "0", "1"):
        raise ValueError("Invalid enable flag")
    return "".join(f"{key}={values[key]}\n" for key in sorted(KEYS)).encode()


def updated(original: bytes, path: Path) -> bytes:
    config = yaml.safe_load(original)
    service = config["services"][SERVICE]
    if KEYS.intersection(service.get("environment", {})):
        raise ValueError("AI settings already in Compose environment")
    files = service.setdefault("env_file", [])
    entry = {"path": str(path), "format": "raw"}
    if not isinstance(files, list):
        raise ValueError("Expected list of env files")
    if entry in files:
        return original
    files.append(entry)
    candidate = yaml.safe_dump(config, sort_keys=False, allow_unicode=True).encode()
    if yaml.safe_load(candidate) != config:
        raise ValueError("Unexpected change to Compose")
    return candidate


def install(directory: Path, values: dict[str, str]) -> None:
    override = directory / "compose.override.yaml"
    private = directory / "yandex_ai.env"
    backup = directory / "compose.override.before-ai.yaml"
    if any(p.is_symlink() for p in (private, override, backup)):
        raise ValueError("Symlinks not supported")
    original = override.read_bytes()
    candidate = updated(original, private)
    env = render(values)
    if private.exists() and private.read_bytes() != env:
        raise ValueError("Refusing to overwrite different settings")
    if candidate == original and private.exists():
        return
    if backup.exists() and backup.read_bytes() != original:
        raise ValueError("Refusing to overwrite previous backup")
    if not backup.exists():
        with backup.open("xb") as out:
            out.write(original)
    created = False
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        staged = Path(tmp) / "override.yaml"
        staged.write_bytes(candidate)
        try:
            if not private.exists():
                with private.open("xb") as out:
                    created = True
                    out.write(env)

            # Validate the resolved service in memory. Never print Compose output.
            def resolved(file: Path) -> dict:
                data = subprocess.check_output(
                    [
                        "sudo",
                        "-n",
                        "docker",
                        "compose",
                        "-f",
                        str(directory / "compose.yaml"),
                        "-f",
                        str(file),
                        "config",
                        "--format",
                        "json",
                    ],
                    cwd=directory,
                    stderr=subprocess.DEVNULL,
                )
                return json.loads(data)

            old = resolved(override)
            new = resolved(staged)
            actual = new["services"][SERVICE]["environment"]
            if any(actual.get(k) != v for k, v in values.items()):
                raise ValueError("AI env did not resolve")
            for key in values:
                del actual[key]
            if old != new:
                raise ValueError("Unexpected change to other service settings")
            if override.read_bytes() != original:
                raise ValueError("Compose override changed concurrently")
            staged.replace(override)
        except BaseException:
            if created:
                private.unlink()
            raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        install(args.directory.resolve(), json.load(sys.stdin))
    except Exception as error:
        sys.exit(f"AI installation failed ({type(error).__name__})")
    print("MenuBuilder AI configuration verified")
