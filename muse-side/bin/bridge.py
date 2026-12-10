#!/usr/bin/env python3
"""bridge.py — Muse-side helper CLI for muse-vscode-bridge.

Talks to the relay (docs/PROTOCOL.md) with the Muse-side credential and
prints exactly one JSON value per invocation on stdout, so both the agent
and the hook script can consume it mechanically.

Configuration (environment only — never files, never arguments):
  BRIDGE_RELAY_URL    base URL of the relay, e.g. https://bridge.example.com
  BRIDGE_MUSE_TOKEN   the Muse-side token issued for this relay

Subcommands:
  devices                                   GET  /v1/devices
  inbox                                     GET  /v1/inbox
  claim  <task_id>                          POST /v1/tasks/:id/claim
  result <task_id> <done|failed> <summary>  POST /v1/tasks/:id/result
  call   <device_id> <tool> [args_json] [--timeout-ms N]
                                            POST /v1/tools/call
  task   <task_id>                          GET  /v1/tasks/:id

On any failure a JSON object {"error": "..."} is printed to stderr and the
exit code is non-zero (2 = usage/config, 1 = relay/transport failure).
The token is never printed anywhere.
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

USER_AGENT = "muse-vscode-bridge/0.1 (muse-side bridge.py)"
DEFAULT_TIMEOUT_S = 30
CALL_TIMEOUT_S = 130  # relay caps tool calls at 120s; leave headroom


def fail(message, code=1):
    print(json.dumps({"error": message}), file=sys.stderr)
    sys.exit(code)


def config():
    base = os.environ.get("BRIDGE_RELAY_URL", "").rstrip("/")
    token = os.environ.get("BRIDGE_MUSE_TOKEN", "")
    if not base or not token:
        fail("BRIDGE_RELAY_URL and BRIDGE_MUSE_TOKEN must both be set", code=2)
    return base, token


def request(method, path, body=None, timeout=DEFAULT_TIMEOUT_S):
    base, token = config()
    data = None
    headers = {
        "Authorization": f"Bearer {token}",
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
    }
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            payload = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            payload = {}
        fail(payload.get("error") or f"http_{e.code}")
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        fail(f"relay_unreachable: {getattr(e, 'reason', e)}")
    try:
        return json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        fail("relay_returned_invalid_json")


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False))
    return 0


def parse_call_args(argv):
    """Split `call` argv into positionals and the --timeout-ms option."""
    timeout_ms = None
    positional = []
    i = 0
    while i < len(argv):
        if argv[i] == "--timeout-ms":
            if i + 1 >= len(argv):
                fail("--timeout-ms needs a value", code=2)
            try:
                timeout_ms = int(argv[i + 1])
            except ValueError:
                fail("--timeout-ms must be an integer", code=2)
            i += 2
        else:
            positional.append(argv[i])
            i += 1
    return positional, timeout_ms


def main(argv):
    if not argv:
        fail("usage: bridge.py <devices|inbox|claim|result|call|task> ...", code=2)
    cmd, rest = argv[0], argv[1:]

    if cmd == "devices" and not rest:
        return emit(request("GET", "/v1/devices"))

    if cmd == "inbox" and not rest:
        return emit(request("GET", "/v1/inbox"))

    if cmd == "claim" and len(rest) == 1:
        task_id = urllib.parse.quote(rest[0], safe="")
        return emit(request("POST", f"/v1/tasks/{task_id}/claim"))

    if cmd == "result" and len(rest) == 3:
        task_id, status, summary = rest
        if status not in ("done", "failed"):
            fail("result status must be 'done' or 'failed'", code=2)
        task_id = urllib.parse.quote(task_id, safe="")
        return emit(request("POST", f"/v1/tasks/{task_id}/result",
                            body={"status": status, "summary": summary}))

    if cmd == "task" and len(rest) == 1:
        task_id = urllib.parse.quote(rest[0], safe="")
        return emit(request("GET", f"/v1/tasks/{task_id}"))

    if cmd == "call":
        positional, timeout_ms = parse_call_args(rest)
        if len(positional) not in (2, 3):
            fail("usage: bridge.py call <device_id> <tool> [args_json] [--timeout-ms N]",
                 code=2)
        device_id, tool = positional[0], positional[1]
        args = {}
        if len(positional) == 3:
            try:
                args = json.loads(positional[2])
            except json.JSONDecodeError:
                fail("args_json is not valid JSON", code=2)
            if not isinstance(args, dict):
                fail("args_json must be a JSON object", code=2)
        body = {"device_id": device_id, "tool": tool, "args": args}
        if timeout_ms is not None:
            body["timeout_ms"] = timeout_ms
        http_timeout = CALL_TIMEOUT_S
        if timeout_ms:
            http_timeout = max(CALL_TIMEOUT_S, timeout_ms / 1000 + 10)
        return emit(request("POST", "/v1/tools/call", body=body, timeout=http_timeout))

    fail(f"unknown or malformed subcommand: {cmd}", code=2)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
