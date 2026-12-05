"""Run with python3 -B -m unittest discover -s prototypes/release-console."""
import hashlib
import hmac
import json
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from threading import Thread

from webhooks import ActionsFeed, REPOSITORY, receiver


class DeliveriesTest(unittest.TestCase):
    def setUp(self):
        self.feed = ActionsFeed()
        self.secret = b"fixture-secret"
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), receiver(self.secret, self.feed))
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def send(self, event, delivery, item, repo=REPOSITORY, valid=True):
        body = json.dumps({"repository": {"full_name": repo}, event: item}).encode()
        signature = hmac.new(self.secret, body, hashlib.sha256).hexdigest() if valid else "invalid"
        connection = HTTPConnection(*self.server.server_address, timeout=2)
        try:
            connection.request("POST", "/github/webhook", body, {
                "X-Hub-Signature-256": "sha256=" + signature,
                "X-GitHub-Event": event,
                "X-GitHub-Delivery": delivery
            })
            return connection.getresponse().status
        finally:
            connection.close()

    def test_changes_redelivery_late_events_and_retry(self):
        job = {"id": 42, "run_id": 7, "run_attempt": 1, "name": "Test", "status": "queued"}
        self.assertEqual(self.send("workflow_job", "first", job), 202)
        self.send("workflow_job", "again", {**job, "status": "in_progress"})
        self.send("workflow_job", "done", {**job, "status": "completed", "conclusion": "failure"})
        self.send("workflow_job", "done", {**job, "status": "completed", "conclusion": "failure"})
        self.send("workflow_job", "late", job)
        run = {"id": 7, "run_attempt": 1, "name": "Backend CI", "status": "completed",
               "conclusion": "failure", "pull_requests": [{"number":101, "head": {"ref": "develop"}, "base": {"ref": "main"}}]}
        self.send("workflow_run", "parent", run)
        self.send("workflow_run", "retry", {**run, "run_attempt": 2, "status": "in_progress"})
        second, first = self.feed.snapshot(True)["runs"]
        self.assertEqual(first["prs"], [101])
        self.assertEqual(second["status"], "in_progress")
        self.assertEqual((first["jobs"][0]["status"], first["stage"]), ("failure", "메인 승격"))
        self.assertEqual([(c["from"],c["to"]) for c in reversed(first["changes"]) if c["name"]=="Test"],
                         [(None, "queued"), ("queued", "in_progress"), ("in_progress", "failure")])

    def test_signature_and_repo_scope(self):
        self.assertEqual(self.send("ping", "bad", {}, valid=False), 403)
        self.assertEqual(self.send("ping", "other", {}, repo="another/repo"), 202)
        self.assertIsNone(self.feed.snapshot(True)["lastReceived"])
        self.assertEqual(self.send("ping", "good", {}), 202)
        self.assertIsNotNone(self.feed.snapshot(True)["lastReceived"])
