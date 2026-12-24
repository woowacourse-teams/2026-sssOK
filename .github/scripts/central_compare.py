"""Compare committed files with the central host. Never print raw SSM output."""
import hashlib
import json
import os
import re
import subprocess
import sys
import time

FILES = (
    "compose.yml", "compose.web.yml", "compose.discord.yml", "prometheus.yml",
    "rules.yml", "alertmanager.yml", "loki.yml", "datasources.yml", "dashboards.yml",
    "nginx.conf", "host-overview.json", "backend-overview.json", "logs.json",
    "media-transfer.json", "log-transfer.json", "upload-stages.json", "trace-overview.json",
)
EXTRA = "compose.override.yml"


def manifest(commit):
    if not re.fullmatch("[0-9a-f]{40}", commit):
        raise ValueError("Invalid commit")
    items = []
    for name in FILES:
        path = "backend/monitoring/central/" + name
        entry = subprocess.check_output(["git", "ls-tree", commit, "--", path])
        if not entry.startswith(b"100644 blob "):
            raise ValueError("Missing or unexpected file type: " + name)
        data = subprocess.check_output(["git", "cat-file", "blob", commit + ":" + path])
        items.append(name + "=" + hashlib.sha256(data).hexdigest())
    return ",".join(items)


def ssm(*args):
    return subprocess.run(["aws", "ssm", *args, "--output", "json"], text=True,
                          capture_output=True, timeout=30)


def compare(instance, hashes):
    if not re.fullmatch("i-[0-9a-f]{17}", instance):
        raise ValueError("Invalid instance")
    sent = ssm("send-command", "--document-name", "ssssok-central-compare",
               "--instance-ids", instance, "--timeout-seconds", "90",
               "--parameters", json.dumps({"Manifest": [hashes]}), "--query", "Command.CommandId")
    if sent.returncode:
        raise RuntimeError("SSM request failed")
    command = json.loads(sent.stdout)
    if not re.fullmatch("[a-f0-9-]{36}", command):
        raise ValueError("Invalid command ID")
    for attempt in range(45):
        response = ssm("get-command-invocation", "--command-id", command, "--instance-id", instance,
                       "--query", "[Status,StandardOutputContent]")
        if response.returncode:
            if attempt >= 5 or "InvocationDoesNotExist" not in response.stderr:
                raise RuntimeError("SSM lookup failed")
        else:
            status, output = json.loads(response.stdout)
            if status == "Success":
                return json.loads(output)
            if status not in ("Pending", "InProgress", "Delayed"):
                raise RuntimeError("SSM comparison failed")
        time.sleep(5)
    raise TimeoutError("SSM comparison timed out")


def report(result, commit):
    if not isinstance(result, dict) or not re.fullmatch("[a-f0-9]{40}", commit):
        raise ValueError("Invalid comparison")
    if set(result) - {EXTRA} != set(FILES) or (EXTRA in result and result[EXTRA] != "server-only"):
        raise ValueError("Unexpected file list")
    labels = {"match": "일치", "different": "차이", "missing": "서버에 없음"}
    rows = [f"| `{name}` | {labels[result[name]]} |" for name in FILES]
    if EXTRA in result:
        rows.append(f"| `{EXTRA}` | 서버에만 있음 |")
    count = len(result) - list(result.values()).count("match")
    return "\n".join([f"## 중앙 설정 비교 결과 ({count}개 차이)", "",
                      f"기준 커밋 `{commit}`", "", "설정 적용이나 재시작은 하지 않았습니다.",
                      "", "| 파일 | 결과 |", "|---|---|", *rows]), count


if __name__ == "__main__":
    if sys.argv[1] == "manifest":
        print(manifest(sys.argv[2]))
    elif sys.argv[1] == "compare":
        try:
            summary, count = report(compare(os.environ["INSTANCE_ID"], os.environ["MANIFEST"]),
                                    os.environ["COMMIT"])
            with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as output:
                print(summary, file=output)
        except Exception as error:
            raise SystemExit("Central comparison failed: " + type(error).__name__) from None
        if count:
            print(f"::warning::중앙 설정 차이 {count}개가 있습니다. 실행 요약을 확인하세요.")
    else:
        raise SystemExit("Unknown operation")
