"""Publish exactly the approved candidate and wait for the server-side transaction."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

from central_compare import ssm


def encode(folder, revision):
    if not re.fullmatch("[a-f0-9]{40}", revision):
        raise ValueError("Invalid revision")
    files = {}
    for path in sorted(folder.rglob("*")):
        if path.is_symlink():
            raise ValueError("Unexpected link")
        if path.is_file():
            files[path.relative_to(folder).as_posix()] = path.read_text()
    return json.dumps({"revision": revision, "files": files}, sort_keys=True,
                      ensure_ascii=False, separators=(",", ":")).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def dispatch(folder, revision, expected, instance):
    data = encode(folder, revision)
    if digest(data) != expected or not re.fullmatch("i-[0-9a-f]{17}", instance):
        raise ValueError("Artifact or instance mismatch")
    account = subprocess.check_output(["aws", "sts", "get-caller-identity", "--query",
                                       "Account", "--output", "text"], text=True).strip()
    bundle = folder.parent / "central.json"
    bundle.write_bytes(data)
    subprocess.run(["aws", "s3api", "put-object", "--bucket",
                    f"ssssok-central-release-{account}-ap-northeast-2", "--key",
                    f"central/{expected}.json", "--body", str(bundle), "--server-side-encryption",
                    "AES256"], capture_output=True, check=True, timeout=90)
    sent = ssm("send-command", "--instance-ids", instance, "--document-name",
               "ssssok-central-rollout", "--parameters", f"Digest={expected},Revision={revision}",
               "--timeout-seconds", "120", "--query", "Command.CommandId")
    if sent.returncode:
        raise RuntimeError("SSM submission failed")
    command = json.loads(sent.stdout)
    if not re.fullmatch("[a-f0-9-]{36}", command):
        raise ValueError("Unexpected command ID")
    print("SSM", command, flush=True)
    for attempt in range(390):
        result = ssm("get-command-invocation", "--command-id", command, "--instance-id", instance,
                     "--query", "[Status,StandardOutputContent]")
        if result.returncode:
            if attempt > 5 or "InvocationDoesNotExist" not in result.stderr:
                raise RuntimeError("Check the SSM command before retrying")
        else:
            state, message = json.loads(result.stdout)
            if state == "Success" and message.strip() == "DEPLOYED":
                return
            if state not in ("InProgress", "Pending", "Delayed"):
                outcome = message.strip()
                if outcome in ("ROLLED_BACK", "RECOVERY_REQUIRED", "REJECTED"):
                    raise RuntimeError(outcome)
                raise RuntimeError("Check the SSM command before retrying")
        time.sleep(10)
    raise TimeoutError("Check the SSM command before retrying")


if __name__ == "__main__":
    source = Path(os.environ["RUNNER_TEMP"]) / "central-release"
    revision = os.environ["COMMIT"]
    if sys.argv[1] == "digest":
        print(digest(encode(source, revision)))
    elif sys.argv[1] == "deploy":
        try:
            dispatch(source, revision, os.environ["DIGEST"], os.environ["INSTANCE_ID"])
        except RuntimeError as exc:
            raise SystemExit(str(exc)) from None
        except Exception:
            raise SystemExit("Deployment not confirmed. Check SSM before retrying.") from None
        print("DEPLOYED")
    else:
        raise SystemExit("Unexpected operation")
