"""Run the worker step against a fake AWS CLI. Never call a real SSM endpoint."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest


WORKFLOW = Path(__file__).resolve().parents[3] / ".github/workflows/mcp-deploy.yml"
WORKER = textwrap.dedent(WORKFLOW.read_text().split("  worker:\n", 1)[1].split("        run: |\n", 1)[1])
FAKE = """
aws() {
  case "$2" in
    send-command)
      printf '%s' "$*" > "$TRACE"
      echo aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa ;;
    get-command-invocation) echo "$RESPONSE" ;;
    *) return 1 ;;
  esac
}
sleep() { :; }
"""


class ManualWorkflow(unittest.TestCase):
    def invoke(self, mode, status, message, success):
        with tempfile.TemporaryDirectory() as tmp:
            trace = Path(tmp) / "trace"
            env = dict(os.environ, TRACE=str(trace), REQUESTED_MODE=mode,
                       INSTANCE_ID="i-" + "1" * 17, DIGEST="sha256:" + "a" * 64,
                       RESPONSE=json.dumps([status, message]), GITHUB_STEP_SUMMARY=tmp + "/summary")
            result = subprocess.run(["bash", "-c", FAKE + WORKER], env=env,
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode == 0, success, result.stderr)
            self.assertNotIn("untrusted-output", result.stdout + result.stderr)
            return trace.read_text() if trace.exists() else None

    def test_dispatch_modes(self):
        self.assertIn("Mode=verify", self.invoke("verify", "Success", "Verified without replacement", True))
        self.assertIn("Mode=rollout", self.invoke("deploy", "Success", "Worker ready", True))
        self.invoke("deploy", "Success", "Verified without replacement", True)
        self.assertIsNone(self.invoke("rollout", "Success", "Worker ready", False))

    def test_fail_closed(self):
        self.invoke("verify", "Success", "Worker ready", False)
        self.invoke("deploy", "Success", "untrusted-output", False)
        for message in ("Worker busy", "Previous worker restored", "untrusted-output",
                        "Rollback failed; admission remains closed"):
            self.invoke("deploy", "Failed", message, False)
