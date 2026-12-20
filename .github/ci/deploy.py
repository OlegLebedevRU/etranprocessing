"""Serialized production deployment without copying secrets or base Compose."""

import argparse
import copy
import io
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

from components import DEPLOY_COMPONENTS, REGISTRY

STATE = Path("/home/user1/.etran-ci")
STATIC = Path("/home/user1/MenuBuilder/frontend/dist")


def run(*args, capture=False):
    result = subprocess.run(
        args, check=True, text=True, stdout=subprocess.PIPE if capture else None
    )
    return result.stdout.strip() if capture else ""


def docker(*args, capture=False):
    return run("sudo", "-n", "docker", *args, capture=capture)


def image_reference(component, revision, digest):
    if component not in DEPLOY_COMPONENTS:
        raise ValueError("Unknown component")
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("A full Git SHA is required")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("An immutable registry digest is required")
    return f"{REGISTRY}/{component}@{digest}"


def update_override(previous, service, image, *, candidate=False):
    result = copy.deepcopy(previous)
    spec = result.setdefault("services", {}).setdefault(service, {})
    spec["image"] = image
    if candidate and service == "menubuilder-backend":
        spec.setdefault("environment", {}).update(
            VIDEO_PROXY_RTP_PORT="5004", VIDEO_PROXY_RTCP_PORT="5005"
        )
    return result


def atomic_json(path, data):
    temporary = path.with_suffix(".tmp")
    with temporary.open("w") as stream:
        stream.write(json.dumps(data, indent=2) + "\n")
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)
    if os.name == "posix":
        descriptor = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


def compose_command(component, override=None):
    spec = DEPLOY_COMPONENTS[component]
    command = [
        "sudo",
        "-n",
        "docker",
        "compose",
        "--project-name",
        spec["project"],
        "-f",
        spec["compose"],
    ]
    private = Path(spec["compose"]).with_name("compose.override.yaml")
    if private.is_file():
        command.extend(["-f", private.as_posix()])
    if override is not None:
        command.extend(["-f", str(override)])
    return command


def publish_static(source, destination):
    files = list(source.rglob("*"))
    if not (source / "index.html").is_file() or not (source / "assets").is_dir():
        raise ValueError("Incomplete frontend artifact")
    if any(path.is_symlink() for path in files):
        raise ValueError("Symlinks are not allowed in the frontend artifact")
    for path in sorted(files, key=lambda item: item.relative_to(source).as_posix() == "index.html"):
        target = destination / path.relative_to(source)
        if path.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name(target.name + ".ci-tmp")
        shutil.copyfile(path, temporary)
        temporary.chmod(0o644)
        temporary.replace(target)


def health(component, container):
    if component in {"processingbackend", "menubuilder-backend", "jwt-issuer-signer"}:
        endpoint = {
            "processingbackend": "api/health",
            "menubuilder-backend": "openapi.json",
            "jwt-issuer-signer": "health",
        }[component]
        docker(
            "exec",
            container,
            "python",
            "-c",
            "import urllib.request; "
            f"r=urllib.request.urlopen('http://127.0.0.1:8000/{endpoint}', timeout=5); "
            "assert r.status == 200",
        )
    elif component == "l4media-janus":
        info = json.loads(
            docker(
                "exec",
                "l4media-ingress",
                "curl",
                "-fsS",
                "--max-time",
                "5",
                "http://janus:8088/janus/info",
                capture=True,
            )
        )
        if "janus.plugin.streaming" not in info.get("plugins", {}):
            raise RuntimeError("Janus streaming plugin is unavailable")
    elif component in {"l4media-ingress", "l4media-ingress-ready"}:
        # A previous image restored on rollback may only support /health.
        endpoint = "ready" if component == "l4media-ingress-ready" else "health"
        docker(
            "exec",
            container,
            "curl",
            "--fail",
            "--silent",
            "--max-time",
            "5",
            f"http://127.0.0.1:9100/{endpoint}",
        )
    elif component == "l4media-nginx":
        docker("exec", container, "/docker-entrypoint.d/40-verify-media-certificate.sh")
        docker("exec", container, "nginx", "-t")
    elif component == "l4mcp":
        docker(
            "exec",
            container,
            "python",
            "-c",
            "import urllib.request; "
            "r=urllib.request.urlopen('http://127.0.0.1:8001/health', timeout=5); "
            "assert r.status == 200",
        )
    elif component == "app1":
        docker(
            "exec",
            container,
            "python",
            "-c",
            "import urllib.request; "
            "r=urllib.request.urlopen('http://127.0.0.1:8000/docs', timeout=5); "
            "assert r.status == 200",
        )
    state = json.loads(docker("inspect", "--format", "{{json .State}}", container, capture=True))
    if not state["Running"] or state.get("Restarting"):
        raise RuntimeError("Container is not running")


def wait_healthy(component, container):
    for attempt in range(24):
        try:
            health(component, container)
            return
        except (subprocess.CalledProcessError, RuntimeError):
            if attempt == 23:
                raise
            time.sleep(5)


def verify_media_images(model, expected):
    services = model.get("services", {})
    if model.get("name") != "l4media" or set(services) != set(expected):
        raise RuntimeError("Unexpected media project or service set")
    for service, image in expected.items():
        if not re.fullmatch(r"[^@\s]+@sha256:[0-9a-f]{64}", image):
            raise RuntimeError(f"Missing immutable digest for {service}")
        if services[service].get("image") != image:
            raise RuntimeError(f"Media release mismatch for {service}")


def check_media_candidate(command, component, image):
    # Validate the resolved model without printing private environment variables.
    model = json.loads(run(*command, "config", "--format", "json", capture=True))
    expected = {}
    for service in ("nginx", "janus", "ingress"):
        if service == DEPLOY_COMPONENTS[component]["service"]:
            expected[service] = image
        else:
            container = run(*command, "ps", "-q", service, capture=True)
            expected[service] = docker(
                "inspect", "--format", "{{.Config.Image}}", container, capture=True
            )
    verify_media_images(model, expected)
    for service, ref in expected.items():
        digests = json.loads(
            docker("image", "inspect", "--format", "{{json .RepoDigests}}", ref, capture=True)
        )
        if ref not in (digests or []):
            raise RuntimeError(f"Local digest mismatch for {service}")


def deploy_service(component, image, revision):
    spec = DEPLOY_COMPONENTS[component]
    override = STATE / (spec["project"] + "-images.json")
    base = compose_command(component)
    managed = Path(spec["compose"]).with_name("compose.override.yaml").is_file()
    # Private settings stay in the root-owned file. A scoped candidate must
    # never reintroduce overrides from another service's previous deployment.
    if managed:
        override = STATE / (component + "-images.json")
    previous = (
        json.loads(override.read_text()) if not managed and override.exists() else {"services": {}}
    )
    services = [spec["service"]]
    if (
        component == "menubuilder-backend"
        and "jwt-issuer-signer" in run(*base, "config", "--services", capture=True).splitlines()
    ):
        services.insert(0, "jwt-issuer-signer")
    updated = copy.deepcopy(previous)
    if (
        component == "app1"
        and managed
        and "camera-runtime" in run(*base, "config", "--services", capture=True).splitlines()
    ):
        services.append("camera-runtime")
    for service in services:
        container = run(*base, "ps", "-q", service, capture=True)
        if not container or "\n" in container:
            raise RuntimeError("Expected exactly one existing service container")
        old_image = docker("inspect", "--format", "{{.Config.Image}}", container, capture=True)
        previous = update_override(previous, service, old_image)
        updated = update_override(updated, service, image, candidate=True)
    if component == "l4media-ingress" and managed:
        updated["services"]["ingress"]["environment"] = {"L4MEDIA_SOURCE_REVISION": revision}
    candidate = STATE / (component + "-candidate.json")
    atomic_json(candidate, updated)
    command = compose_command(component, candidate)
    run(*command, "config", "--quiet")
    if spec["project"] == "l4media":
        check_media_candidate(command, component, image)
    if component == "l4media-nginx":
        # Inspect the candidate image's actual mounts before replacing live TLS.
        run(
            *command,
            "run",
            "--rm",
            "--no-deps",
            "--entrypoint",
            "/docker-entrypoint.d/40-verify-media-certificate.sh",
            spec["service"],
        )
    if component == "processingbackend":
        # Migrate using the new image before replacing the running application.
        # Image rollback deliberately never downgrades the database schema.
        run(
            *command,
            "run",
            "--rm",
            "--no-deps",
            "--entrypoint",
            "alembic",
            spec["service"],
            "upgrade",
            "head",
        )
    try:
        run(
            *command,
            "up",
            "-d",
            "--no-deps",
            "--no-build",
            "--pull",
            "never",
            *services,
        )
        expected = docker("image", "inspect", "--format", "{{.Id}}", image, capture=True)
        for service in services:
            container = run(*command, "ps", "-q", service, capture=True)
            wait_healthy(
                service if service in {"jwt-issuer-signer", "camera-runtime"} else component,
                container,
            )
            actual = docker("inspect", "--format", "{{.Image}}", container, capture=True)
            if actual != expected:
                raise RuntimeError("Running image does not match the published digest")
            if component == "l4media-ingress":
                wait_healthy("l4media-ingress-ready", container)
    except Exception:
        print(
            "Deployment failed; restoring the previous service image (no schema downgrade).",
            flush=True,
        )
        atomic_json(candidate, previous)
        run(
            *command,
            "up",
            "-d",
            "--no-deps",
            "--no-build",
            "--pull",
            "never",
            *services,
        )
        for service in services:
            container = run(*command, "ps", "-q", service, capture=True)
            wait_healthy(
                service if service in {"jwt-issuer-signer", "camera-runtime"} else component,
                container,
            )
        raise
    atomic_json(override, updated)
    atomic_json(STATE / (component + "-previous.json"), previous)
    print(f"Verified {component}: revision={revision} image={image}", flush=True)


def deploy_frontend(image, revision):
    mounts = json.loads(
        docker("inspect", "--format", "{{json .Mounts}}", "nginx-default", capture=True)
    )
    if not any(
        mount["Source"] == str(STATIC) and mount["Destination"] == "/usr/share/nginx/html"
        for mount in mounts
    ):
        raise RuntimeError("Unexpected frontend mount; refusing to change live files")
    with tempfile.TemporaryDirectory(dir=STATE) as temporary:
        release = Path(temporary) / "dist"
        container = docker("create", "--entrypoint", "/unused", image, capture=True)
        try:
            archive = subprocess.check_output(
                ["sudo", "-n", "docker", "cp", container + ":/dist/.", "-"]
            )
            with tarfile.open(fileobj=io.BytesIO(archive)) as bundle:
                bundle.extractall(release, filter="data")
        finally:
            docker("rm", container)
        backup = STATE / ("frontend-before-" + revision + ".html")
        shutil.copyfile(STATIC / "index.html", backup)
        try:
            publish_static(release, STATIC)
            served = docker(
                "exec",
                "nginx-default",
                "curl",
                "--fail",
                "--silent",
                "--show-error",
                "--max-time",
                "15",
                "--resolve",
                "dev.leo4.ru:3000:127.0.0.1",
                "https://dev.leo4.ru:3000/",
                capture=True,
            )
            if served != (release / "index.html").read_text().strip():
                raise RuntimeError("Nginx is not serving the new frontend")
        except Exception:
            shutil.copyfile(backup, STATIC / "index.html.ci-tmp")
            (STATIC / "index.html.ci-tmp").replace(STATIC / "index.html")
            raise
    print(
        f"Verified frontend: revision={revision}; nginx-default was not restarted.",
        flush=True,
    )


ROTATING = {
    "app1",
    "l4mcp",
    "l4media-ingress",
    "menubuilder-backend",
    "menubuilder-frontend",
    "processingbackend",
}


def rotation_candidates(component, rows, protected, cutoff):
    """Only unaliased registry digests. Keep the two newest builds even after rollback."""
    prefix = f"{REGISTRY}/{component}@"
    builds = {}
    for line in rows:
        digest, created, tags, refs = line.split("|")
        image = prefix + digest
        if (
            re.fullmatch(r"sha256:[0-9a-f]{64}", digest)
            and json.loads(refs) == [image]
            and set(json.loads(tags) or []) <= {image}
        ):
            builds[image] = datetime.fromisoformat(created)
    newest = sorted(builds, key=builds.__getitem__, reverse=True)
    return [ref for ref in newest[2:] if ref not in protected and builds[ref] < cutoff]


def image_plan(component):
    if component not in ROTATING:
        return []
    release = json.loads((STATE / f"{component}-release.json").read_text())
    protected = {release["image"], release.get("previous")}
    prior = STATE / f"{component}-previous.json"
    if component != "menubuilder-frontend":
        for service in json.loads(prior.read_text())["services"].values():
            protected.add(service.get("image"))
    protected.update(
        run(*compose_command(component), "config", "--images", capture=True).splitlines()
    )
    containers = docker("ps", "-aq", "--no-trunc", capture=True).splitlines()
    if not containers:
        return []
    used = docker("inspect", "--format", "{{.Image}}", *containers, capture=True)
    repo = f"{REGISTRY}/{component}"
    protected.update(f"{repo}@{digest}" for digest in used.splitlines())
    ids = set(docker("image", "ls", "-aq", "--no-trunc", repo, capture=True).splitlines())
    if len(ids) <= 2:
        return []
    rows = docker(
        "image",
        "inspect",
        "--format",
        "{{.Id}}|{{.Created}}|{{json .RepoTags}}|{{json .RepoDigests}}",
        *ids,
        capture=True,
    )
    return rotation_candidates(
        component, rows.splitlines(), protected, datetime.now(UTC) - timedelta(days=7)
    )


def rotate_images(component):
    # The release is already verified. A maintenance failure must not roll it back.
    try:
        for ref in image_plan(component):
            docker("image", "rm", "--no-prune", ref)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
        print(f"WARNING: image retention interrupted for {component} ({type(error).__name__})")


def preflight():
    # The public address is NATed; SSH pins the host key and public destination.
    if run("hostname", capture=True) != "etranprocessing":
        raise RuntimeError("This script is restricted to production 87.242.100.34")
    available = next(
        int(line.split()[1])
        for line in Path("/proc/meminfo").read_text().splitlines()
        if line.startswith("MemAvailable:")
    )
    disk = shutil.disk_usage("/")
    if available <= 300 * 1024 or disk.used / disk.total >= 0.9 or os.getloadavg()[0] >= 2.0:
        raise RuntimeError(
            "Production resource safety thresholds exceeded; no deployment performed"
        )
    docker("compose", "version", "--short")


def main():
    import fcntl

    parser = argparse.ArgumentParser()
    parser.add_argument("component", choices=DEPLOY_COMPONENTS)
    parser.add_argument("revision")
    parser.add_argument("digest")
    args = parser.parse_args()
    image = image_reference(args.component, args.revision, args.digest)
    preflight()
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE / "deploy.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        docker("pull", image)
        revision = docker(
            "image",
            "inspect",
            "--format",
            '{{index .Config.Labels "org.opencontainers.image.revision"}}',
            image,
            capture=True,
        )
        if revision != args.revision:
            raise RuntimeError("Image revision label does not match the workflow commit")
        record = {"revision": args.revision, "image": image}
        path = STATE / (args.component + "-release.json")
        if args.component in ROTATING and path.exists():
            old = json.loads(path.read_text())
            previous = old["image"] if old["image"] != image else old.get("previous")
            if previous:
                record["previous"] = previous
        if args.component == "menubuilder-frontend":
            deploy_frontend(image, args.revision)
        else:
            deploy_service(args.component, image, args.revision)
        atomic_json(path, record)
        rotate_images(args.component)


if __name__ == "__main__":
    main()
