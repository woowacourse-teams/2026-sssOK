"""Start the local preview with python3 prototypes/release-console/serve.py."""
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import BoundedSemaphore
import json
import os
import subprocess
import verification
import webhooks
import pr_preview

PORT = 4873
ROOT = Path(__file__).resolve().parent
FRONTEND = ROOT.parents[1] / "frontend"
ASSETS = {
    "/": (ROOT / "index.html", "text/html; charset=utf-8"),
    "/vendor/markdown-it/markdown-it.min.js": (ROOT / "vendor/markdown-it/markdown-it.min.js", "text/javascript; charset=utf-8"),
    "/markdown.js": (ROOT / "markdown.js", "text/javascript; charset=utf-8"),
    "/console.js": (ROOT / "console.js", "text/javascript; charset=utf-8"),
    "/pr-review.js": (ROOT / "pr-review.js", "text/javascript; charset=utf-8"),
    "/verification.js": (ROOT / "verification.js", "text/javascript; charset=utf-8"),
    "/activity.js": (ROOT / "activity.js", "text/javascript; charset=utf-8"),
    "/console.css": (ROOT / "console.css", "text/css; charset=utf-8"),
    "/frontend/public/icons/icon-192.png": (FRONTEND / "public/icons/icon-192.png", "image/png"),
    "/frontend/src/shared/assets/mascot-wave.png": (FRONTEND / "src/shared/assets/mascot-wave.png", "image/png"),
}
HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
PROVIDERS = {"codex": "Codex", "claude": "Claude Code"}
BUNDLED_CODEX = Path("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")
SLOT = BoundedSemaphore(1)
CHECKS = verification.Checks()
TASK = "쏙 릴리스 담당자를 위해 아래 시연 자료만 사용해 한국어 세 문장 이내로 정리하세요. 관찰한 사실, 원인 후보, 다음 확인을 구분하세요. 도구를 호출하지 마세요."
BRIEFING = "v1.18.0 주요 변경: WebP·HEIC·HEIF 업로드 지원 (#894, #883). 시연 검증: sample.heic 업로드에 2xx 응답이 오는지 확인."
CI_LOG = "시연 로그 · HEIC 업로드\n파일: sample.heic (image/heic)\n예상: 업로드 성공 (2xx)\n실제: HTTP 415 Unsupported Media Type"


def executable(provider):
    # A stale npm shim can precede a working app-provided binary on PATH.
    candidates = [Path(folder) / provider for folder in os.get_exec_path() if os.path.isabs(folder)]
    if provider == "codex":
        candidates.append(BUNDLED_CODEX)
    for path in dict.fromkeys(candidates):
        if path.is_file() and os.access(path, os.X_OK):
            try:
                if run([path, "--version"], timeout=5).returncode == 0:
                    return path
            except (OSError, subprocess.TimeoutExpired):
                continue
    return None


def run(args, *, cwd=None, prompt=None, timeout=10):
    return subprocess.run(args, cwd=cwd, input=prompt or "", text=True, capture_output=True,
                          errors="replace", timeout=timeout, check=False)


def provider_status(provider):
    path = executable(provider)
    if not path:
        return {"id": provider, "status": "missing"}
    args = ["login", "status"] if provider == "codex" else ["auth", "status", "--json"]
    try:
        result = run([path, *args])
        if provider == "claude":
            ready = json.loads(result.stdout)["loggedIn"]
        else:
            ready = result.returncode == 0
        status = "ready" if ready else "login"
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
        status = "unknown"
    return {"id": provider, "status": status}


def analyze(provider, prompt):
    path = executable(provider)
    if not path:
        raise ValueError("선택한 CLI를 찾을 수 없습니다. 설치 후 다시 확인하세요.")
    with TemporaryDirectory(prefix="sssok-analysis-") as folder:
        if provider == "codex":
            output = Path(folder) / "answer.txt"
            command = [path, "-a", "never", "exec", "--ephemeral", "--skip-git-repo-check",
                       "--sandbox", "read-only", "-c", 'web_search="disabled"',
                       "-c", "features.shell_tool=false", "-o", output, "-"]
            # This option is available on newer Codex versions. It preserves login credentials.
            if "--ignore-user-config" in run([path, "exec", "--help"]).stdout:
                command.insert(-1, "--ignore-user-config")
        else:
            command = [path, "-p", "--tools", "", "--strict-mcp-config", "--disable-slash-commands",
                       "--settings", '{"disableAllHooks":true}', "--no-session-persistence",
                       "--output-format", "text"]
        result = run(command, cwd=folder, prompt=prompt, timeout=120)
        if result.returncode:
            detail = (result.stdout + result.stderr).lower()
            if any(s in detail for s in ("not logged in", "unauthorized", "authentication", "401")):
                raise ValueError("CLI 로그인이 필요합니다. 로그인 후 다시 확인하세요.")
            if any(s in detail for s in ("rate limit", "usage limit", "quota", "429")):
                raise ValueError("계정의 사용 한도에 도달했습니다. 잠시 후 다시 실행하거나 다른 AI를 선택하세요.")
            raise ValueError("응답을 받지 못했습니다. 터미널에서 선택한 CLI의 로그인, 네트워크와 사용 한도를 확인하세요.")
        answer = output.read_text() if provider == "codex" else result.stdout
        if not answer.strip():
            raise ValueError("빈 응답을 받았습니다. 한 번 더 실행하세요.")
        return answer.strip()


class Console(BaseHTTPRequestHandler):
    def reply(self, status, content_type, body):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' https://cdn.jsdelivr.net; font-src 'self' https://cdn.jsdelivr.net; frame-ancestors 'none'; object-src 'none'")
        self.end_headers()
        self.wfile.write(body)

    def payload(self, status, value):
        self.reply(status, "application/json", json.dumps(value, ensure_ascii=False).encode())

    def do_GET(self):
        if self.headers.get("Host") not in HOSTS:
            return self.send_error(403)
        if self.path == "/api/release-reference":
            return self.payload(200, pr_preview.REFERENCES)
        if self.path == "/api/checks":
            try:
                return self.payload(200, CHECKS.snapshot() or verification.plan()[0])
            except (OSError, subprocess.SubprocessError):
                return self.payload(409, {"error":"Git 변경 범위를 읽지 못했습니다. origin/main 참조를 확인하세요."})
        if self.path == "/api/activity":
            return self.payload(200, webhooks.feed.snapshot(self.server.webhook_enabled))
        if self.path == "/api/providers":
            with ThreadPoolExecutor(max_workers=2) as pool:
                return self.payload(200, {"providers": list(pool.map(provider_status, PROVIDERS))})
        if self.path not in ASSETS:
            return self.send_error(404)
        file, content_type = ASSETS[self.path]
        self.reply(200, content_type, file.read_bytes())

    def do_POST(self):
        host = self.headers.get("Host")
        if host not in HOSTS or self.headers.get("Origin") != f"http://{host}":
            return self.send_error(403)
        if self.path not in ("/api/analyze", "/api/pr-draft", "/api/checks", "/api/observation"):
            return self.send_error(404)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 512 or self.headers.get_content_type() != "application/json":
                return self.send_error(400)
            data = json.loads(self.rfile.read(size))
            if self.path == "/api/checks":
                try:
                    return self.payload(202, CHECKS.start())
                except (OSError, subprocess.SubprocessError):
                    return self.payload(409, {"error":"Git 변경 범위를 읽지 못했습니다. origin/main 참조를 확인하세요."})
            if self.path == "/api/observation":
                try:
                    return self.payload(200, verification.observation(data["at"]))
                except ValueError as exc:
                    return self.payload(422, {"error":str(exc)})
            provider = data["provider"]
            if provider not in PROVIDERS:
                return self.send_error(400)
            if self.path == "/api/pr-draft":
                stage = data["stage"]
                if stage not in pr_preview.STAGES:
                    return self.send_error(400)
            elif data["type"] == "checks":
                result = CHECKS.snapshot()
                if not result or data.get("id") != result["id"]:
                    return self.payload(409, {"error":"현재 실행 결과를 다시 확인하세요."})
                try:
                    evidence = json.dumps(verification.test_evidence(result), ensure_ascii=False)
                except ValueError as exc:
                    return self.payload(409, {"error":str(exc)})
            elif data["type"] == "failure":
                evidence = CI_LOG
            elif data["type"] == "briefing" and data.get("status") in ("통과", "실패", "대기", "진행 중"):
                evidence = BRIEFING + " 현재 시연 상태: " + data["status"]
            else:
                return self.send_error(400)
        except (TypeError, KeyError, ValueError):
            return self.send_error(400)
        if not SLOT.acquire(blocking=False):
            return self.payload(409, {"error": "이 컴퓨터에서 이미 분석 중입니다. 완료 후 다시 실행하세요."})
        try:
            if self.path == "/api/pr-draft":
                draft = analyze(provider, pr_preview.draft_prompt(stage))
                return self.payload(200, {"answer": pr_preview.validate_draft(draft)})
            task = ("로컬 작업 사본의 실행 결과를 한국어로 요약하세요. 검사 실패, 실행 오류와 미검증 범위를 구분하고 "
                    "로그가 없으므로 원인을 추측하지 마세요. 통과한 검사만으로 배포 안전을 단정하지 마세요."
                    if data["type"] == "checks" else TASK)
            self.payload(200, {"answer": analyze(provider, task + "\n\n" + evidence)})
        except subprocess.TimeoutExpired:
            self.payload(504, {"error": "2분 동안 응답이 없습니다. CLI 연결을 확인하고 다시 실행하세요."})
        except ValueError as error:
            self.payload(502, {"error": str(error)})
        except OSError:
            self.payload(502, {"error": "CLI 실행에 실패했습니다. 설치 상태를 확인하세요."})
        finally:
            SLOT.release()


def main():
    with ThreadingHTTPServer(("127.0.0.1", PORT), Console) as server:
        listener = webhooks.start()
        server.webhook_enabled = listener is not None
        print(f"http://127.0.0.1:{PORT}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
