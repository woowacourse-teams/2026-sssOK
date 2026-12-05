import sys
import time
import unittest
from unittest.mock import Mock, patch

import verification as v


class VerificationTests(unittest.TestCase):
    def test_changes_select_suites_without_command_input(self):
        self.assertEqual(v.coverage("frontend/src/photo.ts"), ["web", "mobile"])
        self.assertEqual(v.coverage("backend/src/main/Upload.java"), ["backend"])
        self.assertEqual(v.coverage("backend/monitoring/central/deploy.py"), ["central"])
        self.assertEqual(v.coverage("elsewhere.sh"), [])

    def test_execute_uses_exit_status_and_retains_output(self):
        result, log = v.execute(".", [sys.executable, "-c", "print('sample failure'); raise SystemExit(3)"])
        self.assertEqual((result, log), ("실패", "sample failure"))

    def test_incomplete_runs_cannot_be_briefed(self):
        with self.assertRaises(ValueError):
            v.test_evidence({"running": True})

    def observe(self, total, errors, samples=20):
        at = int(time.time()) - 600
        def query(expr, stamp):
            if "min_over_time" in expr:
                value = 1
            elif "count_over_time" in expr:
                value = samples
            elif 'status=~"5.."' in expr:
                value = errors if stamp > at else 0
            elif 'status=~"4.."' in expr:
                value = None
            else:
                value = total
            return [] if value is None else [{"value":[stamp, str(value)]}]
        return v.observation(at, Mock(instant=query))

    def test_baseline_threshold_and_sparse_samples(self):
        high = self.observe(20, 2)
        self.assertEqual(high["before"]["routes"][0]["rate"], 0)
        self.assertEqual(high["after"]["routes"][0]["rate"], 10)
        self.assertIn("롤백 검토", high["verdict"])
        self.assertIn("기준 이내", self.observe(20, 1)["verdict"])
        for args in [(19, 10), (20, 2, 12), (None, None), (0, None)]:
            self.assertIn("판단 보류", self.observe(*args)["verdict"])

    def test_missing_metrics_connection_is_explicit(self):
        with patch.dict("os.environ", {}, clear=True), self.assertRaisesRegex(ValueError, "미연결"):
            v.observation(int(time.time())-360)
