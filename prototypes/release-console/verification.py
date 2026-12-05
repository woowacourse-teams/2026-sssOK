"""Local release evidence. Commands and monitored routes are chosen by the server."""
from concurrent.futures import ThreadPoolExecutor
from collections import Counter
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryFile
from threading import Lock, Thread
import math
import os
import signal
import subprocess
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]
CENTRAL = "backend/monitoring/central"
sys.path.insert(0, str(ROOT / CENTRAL))
from ops_report.prometheus import Prometheus, QueryError

HERE = "prototypes/release-console"
PYTHON = sys.executable
# Each tuple carries the label, working directory and argument vector.
SUITES = {
    "web": [
        ("웹 단위 테스트", "frontend", ["pnpm", "test", "--ci", "--runInBand"]),
        ("웹 통합 테스트", "frontend", ["pnpm", "test:integration", "--ci"]),
    ],
    "mobile": [("모바일 타입 검사", "frontend/mobile", ["pnpm", "type-check"]),
               ("모바일 린트", "frontend/mobile", ["pnpm", "lint"])],
    "backend": [("백엔드 기본 테스트", "backend", ["./gradlew", "test", "--rerun-tasks"])],
    "central": [(name, CENTRAL, [PYTHON, "-B", path]) for name, path in [
        ("모니터링 구성 검증", "validate.py"), ("트레이스 수집 검증", "tracing/smoke.py"),
        ("대시보드 등록 검증", "test-dashboards.py"), ("배포 실패 복구 테스트", "test-deploy.py")]],
    "console": [("릴리스 콘솔 테스트", HERE, [PYTHON, "-B", "-m", "unittest", "discover"])],
    "version": [("버전 규칙 테스트", ".", ["bash", ".github/scripts/test-backend-version.sh"]),
                ("PR 버전 규칙 테스트", ".", [PYTHON, "-B", ".github/scripts/test-backend-version-pr.py"])],
}

def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, stderr=subprocess.DEVNULL, timeout=15).decode(errors="replace").strip("\n")

def coverage(path):
    if path.startswith(HERE + "/"):
        return ["console"]
    if path.startswith(CENTRAL + "/") or path.startswith(".github/workflows/monitoring-central-"):
        return ["central"]
    if path.startswith("frontend/mobile/"):
        return ["mobile"]
    if path.startswith("frontend/") or path == ".github/workflows/frontend-ci.yml":
        return ["web", "mobile"]
    if path.startswith(".github/backend-version-intents/") or path.startswith(".github/scripts/") and "version" in path:
        return ["version"]
    if path.startswith(("backend/src/", "backend/gradle", "backend/build.gradle", "backend/settings.gradle")) or path == ".github/workflows/backend-ci.yml":
        return ["backend"]
    return []

def plan():
    base = git("merge-base", "origin/main", "HEAD")
    changed = git("diff", "--name-only", "--no-renames", "-z", base, "--")
    new = git("ls-files", "--others", "--exclude-standard", "-z")
    paths = set((changed + "\0" + new).split("\0")) - {""}
    groups = {group for path in paths for group in coverage(path)}
    commands = [cmd for group, items in SUITES.items() if group in groups for cmd in items]
    unmatched = Counter(p.split("/", 1)[0] if "/" in p else "저장소 루트" for p in paths if not coverage(p))
    return dict(branch=git("branch", "--show-current") or "HEAD", head=git("rev-parse", "--short", "HEAD"),
                base=base[:8], files=len(paths), unmapped=sum(unmatched.values()), uncovered=dict(unmatched.most_common()),
                checks=[dict(name=name, command=" ".join([Path(args[0]).name, *args[1:]]),
                             folder=folder, state="대기") for name, folder, args in commands]), commands

def execute(folder, args):
    with TemporaryFile() as log:
        process = subprocess.Popen(args, cwd=ROOT / folder, stdout=log, stderr=subprocess.STDOUT,
                                   start_new_session=True, env={**os.environ, "CI":"true"})
        try:
            code = process.wait(timeout=900)
            state = "통과" if code == 0 else "실패"
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            state = "시간 초과"
        log.seek(max(0, log.tell() - 2400))
        return state, log.read().decode(errors="replace").strip()

class Checks:
    def __init__(self):
        self.lock = Lock()
        self.result = None

    def snapshot(self):
        with self.lock:
            return deepcopy(self.result)

    def start(self):
        with self.lock:
            if self.result and self.result["running"]:
                return deepcopy(self.result)
            info, commands = plan()
            self.result = dict(info, id=uuid.uuid4().hex, running=bool(commands), started=int(time.time()))
            snapshot = deepcopy(self.result)
            if commands:
                Thread(target=self.work, args=(commands,), daemon=True).start()
            return snapshot

    def work(self, commands):
        try:
            for index, (_, folder, args) in enumerate(commands):
                with self.lock:
                    row = self.result["checks"][index]
                    row["state"] = "실행 중"
                start = time.monotonic()
                try:
                    state, log = execute(folder, args)
                except OSError as exc:
                    state, log = "실행 오류", str(exc)
                reason = ""
                if state == "실패" and folder == CENTRAL and args[-1] in ("validate.py", "tracing/smoke.py", "test-dashboards.py"):
                    try:
                        docker = subprocess.run(["docker", "info", "--format", "{{.ServerVersion}}"], timeout=6,
                                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                        available = docker.returncode == 0
                    except (OSError, subprocess.TimeoutExpired):
                        available = False
                    if not available:
                        state, reason = "검증 미완료", "Docker 엔진 연결 불가"
                with self.lock:
                    row.update(state=state, reason=reason, log=log, seconds=round(time.monotonic()-start, 1))
        finally:
            with self.lock:
                self.result["running"] = False

def test_evidence(result):
    if not result or result["running"] or not result["checks"]:
        raise ValueError("로컬 테스트가 끝난 뒤 브리핑을 생성하세요.")
    return {key: result[key] for key in ("branch", "head", "base", "files", "unmapped", "started")} | {
        "checks": [{k: row[k] for k in ("name", "state", "reason", "seconds")} for row in result["checks"]]}

SCOPE = 'job="sssok-backend",environment="prod",server="prod"'
ROUTES = [("전체 API", 'uri!~"/actuator.*"'),
          ("방 미디어 조회", 'method="GET",uri=~"(/api/v1)?/rooms/[^/]+/media"'),
          ("미디어 업로드", 'method="POST",uri=~"(/api/v1)?/rooms/[^/]+/media(/upload-urls|/[^/]+/upload-url)?"')]

def observation(at, client=None):
    if not isinstance(at, int) or at <= 0 or at > time.time()-300:
        raise ValueError("배포 후 5분이 지난 전환 시각을 선택하세요.")
    if client is None:
        url = os.environ.get("SSSOK_PROMETHEUS_URL")
        if not url:
            raise ValueError("운영 지표 미연결 · 서버 시작 시 SSSOK_PROMETHEUS_URL에 중앙 Prometheus 조회 주소를 설정하세요.")
        client = Prometheus(url, timeout=6, token=os.environ.get("SSSOK_PROMETHEUS_TOKEN"))
    def number(query, stamp):
        values = client.instant(query, stamp)
        if not values:
            return None
        value = float(values[0]["value"][1])
        return value if math.isfinite(value) else None

    def window(end):
        # Require successful scrapes throughout each window before interpreting a missing error series as zero.
        up = number(f'min(min_over_time(up{{{SCOPE}}}[5m]))', end)
        samples = number(f'min(count_over_time(up{{{SCOPE}}}[5m]))', end)
        collected = up == 1 and samples is not None and samples >= 18
        rows = []
        for name, route in ROUTES:
            def count(extra=""):
                return number(f'sum(increase(http_server_requests_seconds_count{{{SCOPE},{route}{extra}}}[5m]))', end)
            total = count()
            errors = count(',status=~"5.."') if collected and total else None
            client_errors = count(',status=~"4.."') if collected and total else None
            rows.append(dict(name=name, requests=total, rate=(errors or 0)*100/total if collected and total else None,
                             clientRate=(client_errors or 0)*100/total if collected and total else None))
        return dict(collected=collected, routes=rows)

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            before, after = pool.map(window, [at, at+300])
    except (QueryError, KeyError, TypeError, OSError, ValueError) as exc:
        raise ValueError("운영 지표 조회 실패 · 연결 주소, 권한과 Prometheus 응답을 확인하세요.") from exc
    overall = after["routes"][0]
    if not after["collected"] or overall["requests"] is None or overall["requests"] < 20:
        verdict = "판단 보류 · 수집 또는 요청 표본 부족"
    elif overall["rate"] > 5:
        previous = before["routes"][0]
        already_high = (before["collected"] and previous["requests"] is not None and
                        previous["requests"] >= 20 and previous["rate"] > 5)
        verdict = ("기존 장애 확인 · 배포 전후 모두 5xx 경보 기준 초과" if already_high else
                   "롤백 검토 · 운영 5xx 경보 기준 초과")
    else:
        verdict = "전체 5xx 경보 기준 이내"
    return dict(at=at, before=before, after=after, verdict=verdict)
