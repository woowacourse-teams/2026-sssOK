import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import central_rollout as r


class Delivery(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "central"
        self.path.mkdir()
        self.file = self.path / "file"
        self.file.write_text("candidate")
        self.revision = "a" * 40
        self.digest = r.digest(r.encode(self.path, self.revision))

    def send(self):
        r.dispatch(self.path, self.revision, self.digest, "i-" + "1" * 17)

    @patch("central_rollout.subprocess.check_output")
    def test_changed_artifact(self, aws):
        self.file.write_text("changed")
        with self.assertRaises(ValueError):
            self.send()
        aws.assert_not_called()

    @patch("central_rollout.subprocess.run")
    @patch("central_rollout.subprocess.check_output", return_value="123456789012")
    @patch("central_rollout.ssm")
    def test_only_explicit_success(self, ssm, account, upload):
        for status, message in [("Success", "DEPLOYED"), ("Success", "unknown"),
                                ("Failed", "ROLLED_BACK"), ("Failed", "RECOVERY_REQUIRED")]:
            ssm.side_effect = [SimpleNamespace(returncode=0, stdout=json.dumps("a" * 36)),
                               SimpleNamespace(returncode=0, stdout=json.dumps([status, message]))]
            if message == "DEPLOYED":
                self.send()
            else:
                with self.assertRaises(RuntimeError):
                    self.send()


if __name__ == "__main__":
    unittest.main()
