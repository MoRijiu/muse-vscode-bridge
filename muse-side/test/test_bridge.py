"""Unit tests for bin/bridge.py against a stub relay HTTP server.

Run from muse-side/:  python3 -m unittest discover -s test -v
"""

import json
import os
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE_PY = os.path.join(HERE, "..", "bin", "bridge.py")
TOKEN = "test-muse-token"

# The conversation history a continuous-conversation task carries;
# the stub relay returns it on inbox/claim so the tests can pin that
# bridge.py surfaces it untouched.
HISTORY = [
    {"role": "user", "text": "earlier question"},
    {"role": "assistant", "text": "earlier answer"},
]

REQUESTS = []  # (method, path, authorization, user_agent, parsed_body)


class StubRelay(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # keep test output clean
        pass

    def _handle(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        body = json.loads(raw.decode("utf-8")) if raw else None
        REQUESTS.append((self.command, self.path,
                         self.headers.get("Authorization"),
                         self.headers.get("User-Agent"), body))
        if self.headers.get("Authorization") != f"Bearer {TOKEN}":
            payload, status = {"error": "forbidden"}, 403
        elif self.path == "/v1/devices":
            payload, status = {"devices": [{"device_id": "dev_1", "online": True}]}, 200
        elif self.path == "/v1/inbox":
            payload, status = {"tasks": [{"id": "task_1", "status": "queued",
                                          "history": HISTORY}]}, 200
        elif self.path == "/v1/tasks/task_1/claim":
            payload, status = {"id": "task_1", "status": "claimed",
                                "history": HISTORY}, 200
        elif self.path == "/v1/tasks/task_1/seen":
            payload, status = {"id": "task_1", "status": "queued",
                                "seen_at": "2026-01-01T00:00:30.000Z"}, 200
        elif self.path == "/v1/tasks/task_1/result":
            payload, status = {"id": "task_1", "status": body["status"],
                                "result": {"summary": body["summary"]}}, 200
        elif self.path == "/v1/tasks/task_1/progress":
            payload, status = {"id": "task_1", "status": "claimed",
                                "progress": body["text"]}, 200
        elif self.path == "/v1/tasks/task_1":
            payload, status = {"id": "task_1", "status": "done"}, 200
        elif self.path == "/v1/tools/call":
            payload, status = {"call_id": "call_1", "ok": True,
                                "result": {"echo_tool": body["tool"],
                                           "echo_args": body["args"]}}, 200
        else:
            payload, status = {"error": "not_found"}, 404
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = _handle
    do_POST = _handle


class BridgeCliTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), StubRelay)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        REQUESTS.clear()

    def run_cli(self, *args, token=TOKEN, extra_env=None, stdin_text=None):
        env = dict(os.environ)
        env["BRIDGE_RELAY_URL"] = f"http://127.0.0.1:{self.port}"
        if token is None:
            env.pop("BRIDGE_MUSE_TOKEN", None)
        else:
            env["BRIDGE_MUSE_TOKEN"] = token
        if extra_env:
            env.update(extra_env)
        return subprocess.run([sys.executable, BRIDGE_PY, *args],
                              capture_output=True, text=True, env=env, timeout=30,
                              input=stdin_text)

    def last_request(self):
        self.assertEqual(len(REQUESTS), 1)
        return REQUESTS[0]

    def test_devices(self):
        r = self.run_cli("devices")
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual(out["devices"][0]["device_id"], "dev_1")
        method, path, auth, ua, _ = self.last_request()
        self.assertEqual((method, path), ("GET", "/v1/devices"))
        self.assertEqual(auth, f"Bearer {TOKEN}")
        self.assertIn("muse-vscode-bridge", ua)

    def test_inbox(self):
        r = self.run_cli("inbox")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["tasks"][0]["id"], "task_1")
        method, path, auth, _, _ = self.last_request()
        self.assertEqual((method, path), ("GET", "/v1/inbox"))
        self.assertEqual(auth, f"Bearer {TOKEN}")

    def test_claim(self):
        r = self.run_cli("claim", "task_1")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["status"], "claimed")
        method, path, auth, _, _ = self.last_request()
        self.assertEqual((method, path), ("POST", "/v1/tasks/task_1/claim"))
        self.assertEqual(auth, f"Bearer {TOKEN}")

    def test_seen(self):
        r = self.run_cli("seen", "task_1")
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual(out["status"], "queued")
        self.assertEqual(out["seen_at"], "2026-01-01T00:00:30.000Z")
        method, path, auth, _, _ = self.last_request()
        self.assertEqual((method, path), ("POST", "/v1/tasks/task_1/seen"))
        self.assertEqual(auth, f"Bearer {TOKEN}")

    def test_history_surfaces_in_inbox_and_claim_output(self):
        # A continuous-conversation task's history must reach the
        # agent verbatim: the inbox listing shows it (so the woken
        # agent can read the conversation before claiming), and the
        # claim response carries it too.
        r = self.run_cli("inbox")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["tasks"][0]["history"], HISTORY)
        REQUESTS.clear()
        r = self.run_cli("claim", "task_1")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["history"], HISTORY)

    def test_result(self):
        r = self.run_cli("result", "task_1", "done", "all fixed")
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual(out["result"]["summary"], "all fixed")
        method, path, _, _, body = self.last_request()
        self.assertEqual((method, path), ("POST", "/v1/tasks/task_1/result"))
        self.assertEqual(body, {"status": "done", "summary": "all fixed"})

    def test_progress(self):
        r = self.run_cli("progress", "task_1", "Section one.")
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual(out["progress"], "Section one.")
        method, path, auth, _, body = self.last_request()
        self.assertEqual((method, path), ("POST", "/v1/tasks/task_1/progress"))
        self.assertEqual(auth, f"Bearer {TOKEN}")
        self.assertEqual(body, {"text": "Section one."})

    def test_progress_from_file_preserves_whitespace(self):
        import tempfile
        code = "def f():\n    return {\n        'a': 1,\n    }\n"
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False,
                                         encoding="utf-8") as fh:
            fh.write(code)
            path = fh.name
        try:
            r = self.run_cli("progress", "task_1", "--file", path)
        finally:
            os.unlink(path)
        self.assertEqual(r.returncode, 0, r.stderr)
        _, _, _, _, body = self.last_request()
        self.assertEqual(body, {"text": code})

    def test_progress_from_stdin_preserves_whitespace(self):
        code = "if (x) {\n      return  y;\n}\n"
        r = self.run_cli("progress", "task_1", "-", stdin_text=code)
        self.assertEqual(r.returncode, 0, r.stderr)
        _, _, _, _, body = self.last_request()
        self.assertEqual(body, {"text": code})

    def test_progress_rejects_empty_text(self):
        r = self.run_cli("progress", "task_1", "")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("error", json.loads(r.stderr))
        self.assertEqual(REQUESTS, [])  # rejected before any HTTP call

    def test_result_rejects_bad_status(self):
        r = self.run_cli("result", "task_1", "maybe", "x")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("error", json.loads(r.stderr))
        self.assertEqual(REQUESTS, [])  # rejected before any HTTP call

    def test_task(self):
        r = self.run_cli("task", "task_1")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["status"], "done")
        method, path, _, _, _ = self.last_request()
        self.assertEqual((method, path), ("GET", "/v1/tasks/task_1"))

    def test_call_defaults(self):
        r = self.run_cli("call", "dev_1", "list_files")
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertTrue(out["ok"])
        self.assertEqual(out["result"]["echo_args"], {})
        method, path, _, _, body = self.last_request()
        self.assertEqual((method, path), ("POST", "/v1/tools/call"))
        self.assertEqual(body["device_id"], "dev_1")
        self.assertEqual(body["tool"], "list_files")
        self.assertNotIn("timeout_ms", body)

    def test_call_write_tool_defaults_to_confirmation_window(self):
        # A write call waits on the user approving a diff in VS Code,
        # so bridge.py asks the relay for the full 330s window without
        # being told; an explicit --timeout-ms still wins.
        r = self.run_cli("call", "dev_1", "write_file",
                         '{"path": "a.txt", "content": "hi"}')
        self.assertEqual(r.returncode, 0, r.stderr)
        _, _, _, _, body = self.last_request()
        self.assertEqual(body["tool"], "write_file")
        self.assertEqual(body["timeout_ms"], 330000)
        REQUESTS.clear()
        r = self.run_cli("call", "dev_1", "edit_file",
                         '{"path": "a.txt", "old_string": "a", "new_string": "b"}',
                         "--timeout-ms", "5000")
        self.assertEqual(r.returncode, 0, r.stderr)
        _, _, _, _, body = self.last_request()
        self.assertEqual(body["timeout_ms"], 5000)

    def test_call_run_command_defaults_to_full_window(self):
        # run_command waits on the panel confirmation (and then on
        # the command itself), so it gets the same full-window
        # default as the write tools.
        r = self.run_cli("call", "dev_1", "run_command",
                         '{"command": "npm test"}')
        self.assertEqual(r.returncode, 0, r.stderr)
        _, _, _, _, body = self.last_request()
        self.assertEqual(body["tool"], "run_command")
        self.assertEqual(body["timeout_ms"], 330000)

    def test_call_with_args_and_timeout(self):
        r = self.run_cli("call", "dev_1", "read_file",
                         '{"path": "src/a.ts"}', "--timeout-ms", "5000")
        self.assertEqual(r.returncode, 0, r.stderr)
        _, _, _, _, body = self.last_request()
        self.assertEqual(body["args"], {"path": "src/a.ts"})
        self.assertEqual(body["timeout_ms"], 5000)

    def test_call_rejects_non_object_args(self):
        r = self.run_cli("call", "dev_1", "read_file", '["x"]')
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("error", json.loads(r.stderr))
        self.assertEqual(REQUESTS, [])

    def test_wrong_token_surfaces_relay_error(self):
        r = self.run_cli("inbox", token="wrong-token")
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(json.loads(r.stderr)["error"], "forbidden")

    def test_missing_config_is_usage_error(self):
        r = self.run_cli("inbox", token=None)
        self.assertEqual(r.returncode, 2)
        self.assertIn("error", json.loads(r.stderr))
        self.assertEqual(REQUESTS, [])

    def test_relay_ip_pin_reaches_stub_via_unresolvable_host(self):
        # The URL host does not resolve; only the pinned IP can reach the stub.
        r = self.run_cli(
            "devices",
            extra_env={
                "BRIDGE_RELAY_URL": f"http://relay.invalid:{self.port}",
                "BRIDGE_RELAY_IP": "127.0.0.1",
            },
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        payload = json.loads(r.stdout)
        self.assertEqual(payload["devices"][0]["device_id"], "dev_1")
        method, path, _auth, _ua, _body = self.last_request()
        self.assertEqual((method, path), ("GET", "/v1/devices"))

    def test_relay_ip_invalid_is_usage_error(self):
        r = self.run_cli(
            "devices",
            extra_env={"BRIDGE_RELAY_IP": "not-an-ip"},
        )
        self.assertEqual(r.returncode, 2)
        self.assertIn("error", json.loads(r.stderr))
        self.assertEqual(REQUESTS, [])


if __name__ == "__main__":
    unittest.main()
