import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import central_compare as central


def response(value, error=""):
    return SimpleNamespace(stdout=json.dumps(value), stderr=error, returncode=int(bool(error)))


class CentralTest(unittest.TestCase):
    def setUp(self):
        self.match = dict.fromkeys(central.FILES + central.CHECKS, "match")
        self.commit = "a" * 40
        self.instance = "i-" + "1" * 17

    def test_summary(self):
        self.assertEqual(central.report(self.match, self.commit)[1], 0)
        self.match.update({central.CHECKS[0]: "different", central.FILES[0]: "different",
                           central.FILES[1]: "missing"})
        text, count = central.report(self.match, self.commit)
        self.assertEqual(count, 3)
        self.assertIn("서버에 없음", text)
        self.assertIn("targets", text)

    def test_idle_mcp(self):
        self.match["mcp-logs"] = "no-series"
        text, count = central.report(self.match, self.commit)
        self.assertEqual(count, 0)
        self.assertIn("전송 여부 미확인", text)

    def test_reject_untrusted_output(self):
        for invalid in [{}, {**self.match, ".env": "match"}, {**self.match, central.FILES[0]: "raw"}]:
            with self.assertRaises((ValueError, KeyError)):
                central.report(invalid, self.commit)

    @patch("central_compare.time.sleep")
    @patch("central_compare.ssm")
    def test_consistency_delay(self, aws, sleep):
        aws.side_effect = [response("a" * 36), response(None, "InvocationDoesNotExist"),
                           response(["InProgress", ""]), response(["Success", json.dumps(self.match)])]
        self.assertEqual(central.compare(self.instance, "test"), self.match)
        self.assertEqual(sleep.call_count, 2)

    @patch("central_compare.ssm")
    def test_command_failure(self, aws):
        for failure in [response(["Failed", "private"]), response(None, "AccessDenied")]:
            aws.side_effect = [response("a" * 36), failure]
            with self.assertRaises(RuntimeError):
                central.compare(self.instance, "test")

    @patch("central_compare.time.sleep")
    @patch("central_compare.ssm")
    def test_timeout(self, aws, sleep):
        aws.side_effect = [response("a" * 36)] + [response(["Pending", ""])] * 45
        with self.assertRaises(TimeoutError):
            central.compare(self.instance, "test")

    def test_invalid_commit(self):
        with self.assertRaises(ValueError):
            central.package("develop")


if __name__ == "__main__":
    unittest.main()
