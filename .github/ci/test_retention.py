import json
import sys
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import MagicMock, patch

import deploy

COMPONENT = "app1"
CUTOFF = datetime(2026, 12, 1, tzinfo=UTC)


def image(n):
    return deploy.image_reference(COMPONENT, "a" * 40, f"sha256:{n:064x}")


def row(n, *aliases):
    ref = image(n)
    created = (CUTOFF - timedelta(days=n)).isoformat()
    return "|".join([ref.split("@")[1], created, json.dumps([ref, *aliases]), json.dumps([ref])])


class RetentionTests(unittest.TestCase):
    def test_frontend_repeat_and_failure(self):
        frontend = "menubuilder-frontend"
        revision = "b" * 40
        digest = "sha256:" + "c" * 64
        current = deploy.image_reference(frontend, revision, digest)
        previous = deploy.image_reference(frontend, revision, "sha256:" + "a" * 64)
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(deploy, "STATE", Path(tmp)),
            patch.dict(sys.modules, {"fcntl": MagicMock()}),
            patch.object(sys, "argv", ["deploy.py", frontend, revision, digest]),
            patch.object(deploy, "preflight"),
            patch.object(deploy, "docker", return_value=revision),
            patch.object(deploy, "deploy_frontend") as publish,
            patch.object(deploy, "rotate_images") as rotate,
        ):
            path = Path(tmp) / f"{frontend}-release.json"
            deploy.atomic_json(path, {"image": previous})
            publish.side_effect = RuntimeError("health check failed")
            with self.assertRaises(RuntimeError):
                deploy.main()
            rotate.assert_not_called()
            self.assertEqual(json.loads(path.read_text())["image"], previous)
            publish.side_effect = None
            for _ in range(2):
                deploy.main()
                rotate.assert_called_with(frontend)
                self.assertEqual(
                    json.loads(path.read_text()),
                    {"revision": revision, "image": current, "previous": previous},
                )

    def test_age_rollbacks_and_other_registry(self):
        rows = [row(i) for i in [3, 0, 4, 1, 2, 5]]
        rows += [row(6, "rollback"), row(7).replace(deploy.REGISTRY, "other")]
        self.assertEqual(
            deploy.rotation_candidates(COMPONENT, rows, {image(2), image(4)}, CUTOFF),
            [image(3), image(5)],
        )
        self.assertEqual(
            deploy.rotation_candidates(COMPONENT, rows, set(), CUTOFF - timedelta(days=5)), []
        )

    def test_only_component_digests_outside_state_compose_and_all_containers(self):
        def docker(*args, capture=False):
            if args[0] == "ps":
                self.assertIn("-aq", args)
                return "stopped"
            if args[0] == "inspect":
                return image(106).split("@")[1]
            if args[:2] == ("image", "ls"):
                return "a\nb\nc"
            if args[:2] == ("image", "inspect"):
                return "\n".join(row(i) for i in range(100, 107))
            self.assertEqual(args, ("image", "rm", "--no-prune", image(105)))
            return ""

        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(deploy, "STATE", Path(tmp)),
            patch.object(deploy, "docker", side_effect=docker) as cli,
            patch.dict(
                deploy.DEPLOY_COMPONENTS[COMPONENT], compose=str(Path(tmp) / "compose.yaml")
            ),
            patch.object(deploy, "run", return_value=image(104)),
        ):
            deploy.atomic_json(Path(tmp) / "app1-release.json", {"image": image(102)})
            deploy.atomic_json(
                Path(tmp) / "app1-previous.json", {"services": {"app1": {"image": image(103)}}}
            )
            with patch.object(deploy, "datetime", wraps=datetime) as clock:
                clock.now.return_value = CUTOFF
                deploy.rotate_images(COMPONENT)
            cli.assert_called_with("image", "rm", "--no-prune", image(105))

    def test_no_cleanup_on_missing_history_or_unmanaged_component(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(deploy, "STATE", Path(tmp)),
            patch.object(deploy, "docker") as cli,
        ):
            deploy.rotate_images("l4media-nginx")
            deploy.rotate_images(COMPONENT)
            cli.assert_not_called()
