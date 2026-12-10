# Wire protocol v1

The contract between the three components. All HTTP bodies are JSON.
All timestamps are ISO 8601 UTC strings. Ids are random URL-safe strings.

## Actors and credentials

| Actor | Credential | Where it lives |
| --- | --- | --- |
| Operator (admin) | `BRIDGE_ADMIN_TOKEN` (relay env) | Whoever runs the relay; used only to create/revoke devices. |
| Muse side | `BRIDGE_MUSE_TOKEN` (relay env) | Muse's secure connector storage; used by the hook and helper. |
| Extension (per device) | device key `mvb_…` | VS Code `SecretStorage` on the user's machine. The relay stores only its SHA-256 hash. Shown once at creation. |

Every request carries `Authorization: Bearer <credential>`. A credential
only unlocks its own scope (see DESIGN.md §5); the relay rejects
cross-scope use with 403.

## HTTP API

### Health
`GET /health` → `{ "ok": true, "devices_online": <int> }` (no auth).

### Operator console
`GET /` is a minimal landing page and `GET /admin` serves a self-contained
admin console (static HTML, no data of its own). The console calls the
APIs above with the admin token, which it keeps only in the browser tab's
session storage; the pages themselves are public to load and every data
endpoint keeps its existing auth.

### Devices (admin)
- `POST /v1/devices` `{ "label": "home laptop" }`
  → `201 { "device_id", "device_key", "label" }` — the key is returned
  **once**; only its hash is kept.
- `DELETE /v1/devices/:id` → revoke (the device can no longer connect).
- `GET /v1/devices` (admin or Muse token) → list with `online`,
  `created_at`, `last_seen_at`, `revoked`. Never includes keys or hashes.

### Tasks (VS Code → Muse)
- `POST /v1/tasks` (device key) `{ "instruction": "…", "context": {…}? }`
  → `201 task`. The task's `device_id` is taken from the credential.
- `GET /v1/inbox` (Muse token) → queued tasks, oldest first. Claimed
  tasks whose claim is older than 10 minutes are recycled to `queued`
  before listing (at-least-once delivery).
- `POST /v1/tasks/:id/claim` (Muse token) → atomically moves
  `queued → claimed`; `409` if not queued.
- `POST /v1/tasks/:id/progress` (Muse token) `{ "text": "…" }` →
  appends the chunk to the task's accumulated `progress` text and
  returns the task. Only while the task is `claimed`; `409` otherwise.
  A chunk must be a non-empty string of at most 8000 characters, and
  the accumulated total is capped at 200 000 characters (counted on
  the final stored text, paragraph separators included) — violations
  are `400` (`invalid_body` for a bad chunk, `progress_limit` when the
  total cap would be exceeded). Chunks are joined with exactly one
  paragraph break — see "Chunked progress" below.
- `POST /v1/tasks/:id/result` (Muse token)
  `{ "status": "done" | "failed", "summary": "…" }` → final state.
- `GET /v1/tasks/:id` (device key of the owning device, or Muse token)
  → current task state, so the extension can notify the user.
- `GET /v1/tasks` (admin token) → `{ "tasks": [task, …] }`, all tasks,
  newest first; `?limit=` caps the list (default 50, max 200). Backs the
  operator console.
- `GET /v1/tasks` (device key) → `{ "tasks": [task, …] }`, only the tasks
  owned by the authenticated device, newest first. Powers the extension's
  task-history panel. Other scopes are rejected with 403.

Task object:
```json
{ "id", "device_id", "instruction", "context", "status",
  "created_at", "claimed_at", "progress", "result", "updated_at" }
```
`status` ∈ `queued | claimed | done | failed`. `progress` is the
accumulated progress text the agent streamed while the task was
claimed (`""` when none); it appears in every task response — single
`GET`, both list scopes, and the claim/progress/result responses.
`result` is `{ "status", "summary", "at" }` once finished, else
`null`.

### Chunked progress (agent → user, while a task runs)

Progress streaming is paragraph-level, not token-level: the agent
composes its answer in sections and pushes each finished section with
`POST /v1/tasks/:id/progress` as soon as it is ready, instead of
holding everything back for the final `result`. The extension panel
polls the task and renders the accumulated `progress`, so the user
watches the answer unfold section by section. Rules of thumb for the
agent:

- Claim first — progress is only accepted while `claimed`.
- Post per finished section (a paragraph or a list), not per line;
  each chunk is capped at 8000 characters anyway.
- Paragraph joins: the relay stores the first chunk as-is; every
  later chunk is joined with exactly one paragraph break (`"\n\n"`).
  Trailing newlines of the accumulated text and leading newlines of
  the incoming chunk are trimmed before joining, so sections never
  run together into a wall of text and never gain doubled blank
  lines — agents should send plain sections and let the relay own
  the separator. A chunk consisting only of newlines is accepted as
  a no-op.
- Progress is a draft the user watches, not the deliverable: finish
  with `POST /v1/tasks/:id/result` exactly as before. The accumulated
  progress stays on the task afterwards for reference.

### Tool calls (Muse → VS Code)
- `POST /v1/tools/call` (Muse token)
  `{ "device_id", "tool": "read_file", "args": {…}, "call_id": "…"? }`
  → blocks until the extension answers or the timeout (30s default,
  `timeout_ms` may override up to 120000):
  `200 { "call_id", "ok": true, "result": … }` or
  `200 { "call_id", "ok": false, "error": "…" }` for tool-level errors.
  Transport failures: `503 device_offline`, `502 device_disconnected`,
  `504 tool_timeout`.
- `call_id` is generated by the relay when omitted. Repeating a call with
  the same `call_id` returns the cached outcome instead of executing
  twice (idempotency ledger, in-memory, 10-minute TTL).

Tool names and argument shapes are defined in DESIGN.md §4. MVP tools:
`list_files`, `read_file`, `get_open_editors`, `get_diagnostics`,
`search_text`.

## WebSocket (extension ⇄ relay)

`GET /v1/device/connect` upgraded, with the device key as Bearer token.

Messages (JSON text frames):

| Direction | Shape |
| --- | --- |
| relay → ext | `{ "type": "hello", "device_id", "server_time" }` |
| relay → ext | `{ "type": "tool_call", "call_id", "tool", "args" }` |
| ext → relay | `{ "type": "tool_result", "call_id", "ok", "result"?, "error"? }` |
| ext → relay | `{ "type": "ping" }` → relay replies `{ "type": "pong" }` |

The relay also sends WebSocket ping frames; a connection that stops
answering is dropped and the device is marked offline. One live
connection per device: a new connection replaces the old one.

## Errors

HTTP errors are `{ "error": "<machine_readable_code>" }` with a matching
status code. Codes used in v1: `unauthorized`, `forbidden`,
`invalid_body`, `progress_limit`, `not_found`, `conflict`,
`device_offline`, `device_disconnected`, `tool_timeout`.
