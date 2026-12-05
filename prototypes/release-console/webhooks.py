"""Read-only GitHub Actions delivery receiver. Forward only this listener."""
from collections import OrderedDict, deque
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock, Thread
import hashlib
import hmac
import json
import os

REPOSITORY = "woowacourse-teams/2026-sssOK"
PORT = 4874
TERMINAL = {"success", "failure", "cancelled", "skipped", "timed_out", "neutral", "action_required", "stale", "startup_failure", "completed"}
WAITING = {"waiting", "queued", "requested", "pending"}


def positive_id(value):
    if type(value) is not int or value <= 0:
        raise ValueError("invalid identifier")
    return value


class ActionsFeed:
    def __init__(self):
        self.runs = OrderedDict()
        self.deliveries = OrderedDict()
        self.lock = Lock()
        self.revision = 0
        self.last_received = None

    def receive(self, event, delivery, data):
        if not isinstance(data, dict) or not isinstance(data.get("repository"), dict):
            raise ValueError("missing repository")
        if data["repository"].get("full_name") != REPOSITORY:
            return
        if event not in {"ping", "workflow_run", "workflow_job"}:
            return
        now = datetime.now(timezone.utc).isoformat()
        with self.lock:
            if delivery in self.deliveries:
                return
            if event != "ping":
                self.update(event, data, now)
            self.last_received = now
            self.revision += 1
            self.deliveries[delivery] = True
            if len(self.deliveries) > 4096:
                self.deliveries.popitem(last=False)

    def update(self, event, data, now):
        item = data[event]
        is_run = event == "workflow_run"
        if not isinstance(item, dict):
            raise ValueError("invalid item")
        run_id = positive_id(item["id"] if is_run else item["run_id"])
        attempt = positive_id(item.get("run_attempt") or 1)
        item_id = positive_id(item["id"])
        status = item["status"]
        if status == "completed":
            status = item.get("conclusion") or "completed"
        if status not in WAITING | TERMINAL | {"in_progress"}:
            return
        key = (run_id, attempt)
        if key not in self.runs:
            self.runs[key] = {
                "id": run_id, "attempt": attempt, "name": "워크플로", "branch": "", "sha": "",
                "status": None, "stage": "", "prs": [], "jobs": {}, "changes": deque(maxlen=80)
            }
        run = self.runs[key]
        name = item.get("name") if is_run else item.get("workflow_name")
        if name:
            run["name"] = str(name)[:200]
        if item.get("head_branch"):
            run["branch"] = str(item["head_branch"])[:200]
        if item.get("head_sha"):
            run["sha"] = str(item["head_sha"])[:12]
        if is_run:
            prs = item.get("pull_requests") or []
            if prs:
                run["prs"] = [pr["number"] for pr in prs if type(pr.get("number")) is int and pr["number"] > 0]
            for pr in prs:
                head, base = pr["head"]["ref"], pr["base"]["ref"]
                if (head, base) == ("develop", "main"):
                    run["stage"] = "메인 승격"
                elif (head, base) == ("main", "deploy"):
                    run["stage"] = "운영 배포 PR"
                elif base == "develop" and "release" in head:
                    run["stage"] = "릴리스 준비"
            if item.get("path") == ".github/workflows/deploy-prod.yml" and run["branch"] == "deploy":
                run["stage"] = "운영 배포"
        target = run if is_run else run["jobs"].setdefault(item_id, {
            "id": item_id, "name": str(item.get("name") or "작업")[:200], "status": None
        })
        previous = target["status"]
        if previous == status or previous in TERMINAL or (previous == "in_progress" and status in WAITING):
            return
        target["status"] = status
        run["changes"].appendleft({"time": now, "name": target["name"], "from": previous, "to": status})
        self.runs.move_to_end(key)
        if len(self.runs) > 40:
            self.runs.popitem(last=False)

    def snapshot(self, enabled):
        with self.lock:
            return {"enabled": enabled, "repository": REPOSITORY, "lastReceived": self.last_received,
                    "revision": self.revision, "runs": [
                        {**run, "jobs": [job.copy() for job in run["jobs"].values()], "changes": list(run["changes"])}
                        for run in reversed(self.runs.values())
                    ]}


feed = ActionsFeed()


def receiver(secret, store=feed):
    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != "/github/webhook":
                return self.send_error(404)
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 25 * 1024 * 1024:
                    return self.send_error(413)
                body = self.rfile.read(size)
                expected = "sha256=" + hmac.new(secret, body, hashlib.sha256).hexdigest()
                if not hmac.compare_digest(expected.encode(), self.headers.get("X-Hub-Signature-256", "").encode()):
                    return self.send_error(403)
                delivery = self.headers.get("X-GitHub-Delivery")
                if not delivery:
                    return self.send_error(400)
                store.receive(self.headers.get("X-GitHub-Event"), delivery, json.loads(body))
            except (KeyError, TypeError, ValueError):
                return self.send_error(400)
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
    return Receiver


def start():
    secret = os.environ.get("SSSOK_WEBHOOK_SECRET")
    if not secret:
        return None
    server = ThreadingHTTPServer(("127.0.0.1", PORT), receiver(secret.encode()))
    Thread(target=server.serve_forever, daemon=True).start()
    return server
