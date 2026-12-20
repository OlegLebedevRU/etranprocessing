import sqlite3
import unittest
from unittest.mock import patch

import collector
import configure
import edge
import yaml


class ObservationTest(unittest.TestCase):
    def test_connections_only_mqtt_with_shared_nat_and_reconnect_ports(self):
        first = dict(protocol="MQTT 5-0", peer_host="192.0.2.1", peer_port=4100, user="one")
        peers, ports = collector.mqtt_peers(
            [
                first,
                dict(first, peer_port=4200),
                dict(first, user="two", peer_port=4300),
                dict(first, peer_host="2001:db8::1", protocol="MQTT 3-1-1"),
                {"protocol": "AMQP 0-9-1"},
            ]
        )
        self.assertEqual(peers, {"192.0.2.1": {"one", "two"}, "2001:db8::1": {"one"}})
        self.assertEqual(ports["192.0.2.1", "one"], {4100, 4200})

    def test_failed_or_partial_sample_preserves_last_good_state(self):
        for invalid in ({"items": []}, [{"protocol": "MQTT 5-0"}], [{"protocol": None}]):
            with (
                self.subTest(invalid=invalid),
                patch.object(collector, "connections", return_value=invalid),
                patch.object(collector.time, "sleep", side_effect=InterruptedError),
                patch.object(collector, "sample_at", 99),
                self.assertLogs(level="WARNING"),
                self.assertRaises(InterruptedError),
            ):
                try:
                    collector.sample()
                finally:
                    self.assertEqual(collector.sample_at, 99)

    def test_merge_and_repeat(self):
        source = """services:
  menubuilder-backend:
    image: portal
  rabbitmq:
    image: broker
    healthcheck:
      test:
      - CMD
      - rabbitmq-diagnostics
      - -q
      - ping
      interval: 10s
"""
        overlay = yaml.safe_load(configure.OVERLAY.read_text())["services"]
        result = configure.merge(source, overlay)
        self.assertEqual(configure.merge(result, overlay), result)
        parsed = yaml.safe_load(result)["services"]
        self.assertEqual(parsed["rabbitmq"]["healthcheck"]["interval"], "10s")
        self.assertTrue(all(v["read_only"] for v in parsed[configure.PORTAL]["volumes"]))
        with self.assertRaises(ValueError):
            configure.merge(source.replace("image: portal", "volumes: []"), overlay)

    def test_correlates_multiline_error_once_and_filters_other_ports(self):
        collector.events.clear()
        collector.pending.clear()
        with patch.object(collector.time, "time", return_value=1795510800):
            prefix = "2026-11-24T10:00:00.000000000Z [error] <0.33.0> "
            collector.consume(
                prefix
                + "User 'test-sn' failed to authenticate: user 'test-sn' - invalid credentials"
            )
            collector.consume(prefix + "MQTT connection failed: access refused for user 'test-sn'")
            collector.consume(
                prefix + "Rejected MQTT connection 192.0.2.10:5441 -> 127.0.0.1:8883"
                " with Connect Reason Code"
            )
            collector.consume(prefix + "Rejected MQTT connection 192.0.2.10:5441 -> 127.0.0.1:1883")
            self.assertEqual(len(collector.events), 1)
            key, value = next(iter(collector.events.items()))
            self.assertEqual(key[1:], ("192.0.2.10", "test-sn", "credentials"))
            self.assertEqual(value[0], 1)

    def test_preview_changes_when_neighbor_appears(self):
        obs = dict(
            rows=[dict(ip="192.0.2.1", login="sn", last=1000)],
            active={},
            success=[],
            sample_at=990,
            at=999,
            live=True,
            incomplete=False,
            history_since=0,
        )
        a = edge.preview("192.0.2.1", obs, 1000)
        obs["active"] = {"192.0.2.1": ["another"]}
        b = edge.preview("192.0.2.1", obs, 1000)
        self.assertTrue(a["fresh"])
        self.assertNotEqual(a["token"], b["token"])


class DecisionTest(unittest.TestCase):
    def test_permanent_block_requires_full_validation(self):
        with sqlite3.connect(":memory:") as db, patch.object(edge, "apply") as apply:
            executor = edge.Executor(db)
            with self.assertRaisesRegex(edge.Conflict, "protected_address"):
                executor.command(dict(ip="127.0.0.1", revision=1, expiry=-1))
            apply.assert_not_called()

    def test_newer_release_fences_replayed_block(self):
        db = sqlite3.connect(":memory:")
        calls = []
        with patch.object(edge, "apply", side_effect=lambda ip, expiry: calls.append((ip, expiry))):
            executor = edge.Executor(db)
            executor.command(dict(ip="192.0.2.1", revision=3, expiry=0))
            with self.assertRaises(edge.Conflict):
                executor.command(dict(ip="192.0.2.1", revision=2, expiry=0))
            self.assertEqual(calls, [("192.0.2.1", 0)])
        db.close()


if __name__ == "__main__":
    unittest.main()
