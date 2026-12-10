# Wire protocol v1

The contract between the three components. All HTTP bodies are JSON.
All timestamps are ISO 8601 UTC strings. Ids are random URL-safe strings.

## Actors and credentials

| Actor | Credential | Where it lives |
| --- | --- | --- |
| Operator (admin) | `BRIDGE_ADMIN_TOKEN` (relay env) | Whoever runs the relay; used to approve, create and revoke devices. |
| Muse side | `BRIDGE_MUSE_TOKEN` (relay env) | Muse's secure connector storage; used by the hook and helper. |
| Extension (per device) | device key `mvb_…` | VS Code `SecretStorage` on the user's machine. The relay stores only its SHA-256 hash. By default the extension generates the key itself and registers its hash (see below); in the legacy admin-provisioned flow the relay generates it and shows it once at creation. |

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
endpoint keeps its existing auth. The console shows each device's
status; `pending` devices get **Approve** and **Delete** buttons
(approve calls the endpoint below, delete rejects the registration).

### Device status

Every device has a status: `pending`, `active`, or `revoked`.

- `pending` — self-registered, waiting for the owner to approve it.
  A pending device has **zero capabilities**: it cannot submit tasks
  (`POST /v1/tasks` → `403 device_pending`), cannot list tasks, and
  its WebSocket upgrade is rejected with 403. It can only read its
  own record (`GET /v1/devices/me`) to learn its status.
- `active` — fully usable. Admin-created devices and every device
  that existed before self-registration start here.
- `revoked` — terminal; the device can no longer authenticate at all.

Modelling note: storage keeps two fields — a `status` column
(`pending` | `active`, default `active`; a guarded migration adds it
to older databases, so pre-existing devices come up active) and the
older boolean `revoked` flag. The public `status` reported by the API
is `revoked` when the flag is set, otherwise the column's value.
Revoking a device (DELETE, below) sets the flag and drops its live
connection; approval only moves `pending → active`.

### Devices (self-registration)
- `POST /v1/devices/register` (**no auth** — the registration itself
  is the credential claim) `{ "device_id", "label", "key_hash" }`
  → `201 { "device_id", "label", "status": "pending" }`.
  The client generates both values: `device_id` must match
  `dev_` + at least 12 chars of `[A-Za-z0-9_-]`, and `key_hash` is the
  lowercase hex SHA-256 of the device key — the relay never sees the
  raw key in this flow. Invalid fields → `400` (`invalid_device_id`,
  `invalid_body`, or `invalid_key_hash`); a duplicate device id →
  `409 device_exists`; a key hash already registered to another
  device → `409 key_hash_exists`.
- `GET /v1/devices/me` (device key, any non-revoked status) → the
  device's own record `{ "device_id", "label", "online",
  "created_at", "last_seen_at", "revoked", "status" }`. The extension
  polls this while pending to notice its approval. A revoked or
  unknown key → `401`.

### Devices (admin)
- `POST /v1/devices` `{ "label": "home laptop" }`
  → `201 { "device_id", "device_key", "label" }` — the key is returned
  **once**; only its hash is kept. Admin-created devices start
  `active` (this is the legacy provisioning flow; the extension pairs
  with it only via its "Use Existing Device Key (Advanced)" command).
- `POST /v1/devices/:id/approve` → moves a `pending` device to
  `active` and returns the device record. `404` for an unknown id,
  `409` for a revoked device.
- `DELETE /v1/devices/:id` → revoke (the device can no longer
  connect). Also serves as rejection for a `pending` registration:
  the record is revoked and its key stops authenticating.
- `GET /v1/devices` (admin or Muse token) → list with `online`,
  `created_at`, `last_seen_at`, `revoked`, `status`. Never includes
  keys or hashes.

### Tasks (VS Code → Muse)
- `POST /v1/tasks` (device key) `{ "instruction": "…", "context": {…}?,
  "history": […]? }` → `201 task`. The task's `device_id` is taken
  from the credential. A `pending` device is rejected with
  `403 device_pending`. `history` carries the prior turns of the
  conversation the task continues — see "Conversation history"
  below; it is sanitised and bounded by the relay, and may be
  omitted entirely (a fresh conversation).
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
{ "id", "device_id", "instruction", "context", "history", "status",
  "created_at", "claimed_at", "progress", "progress_chunks",
  "result", "updated_at" }
```
`status` ∈ `queued | claimed | done | failed`. `progress` is the
accumulated progress text the agent streamed while the task was
claimed (`""` when none); it appears in every task response — single
`GET`, both list scopes, and the claim/progress/result responses.
`progress_chunks` is the same progress as the ordered list of
deliveries — one entry per `progress` post, with the paragraph-join
normalisation applied, so `progress_chunks.join("\n\n")` always
equals `progress`. Consumers render one card per entry. Tasks
streamed before chunk tracking existed report a single entry holding
the whole text (or `[]` when nothing was streamed). `result` is
`{ "status", "summary", "at" }` once finished, else `null`.

### Conversation history (continuous conversations)

The panel is a continuous conversation: when the user sends a
follow-up message, the extension attaches the prior turns of the
current conversation as the new task's `history` — an array of
`{ "role": "user" | "assistant", "text": "…" }`, oldest first,
built from the completed tasks of this conversation (the user's
instruction and the assistant's final visible reply per task). The
user's 「新对话」 action resets the window: later tasks start with
an empty history. The relay stores the history on the task and
returns it in every task payload (inbox, claim, single GET, lists),
so the agent reads it before working and treats the new instruction
as a continuation — references resolve against the history together
with the task's `context`.

Bounds, enforced by the relay at intake regardless of the client:
at most **20 entries**, each text truncated to **4000 characters**,
and the oldest entries dropped until the total is at most
**32 000 characters** (the newest entry always survives). Malformed
entries (unknown role, non-string text) drop out; a non-array
`history` is treated as absent. Tasks submitted without one report
`"history": []` and behave exactly as tasks always did. History is
conversation data, never authority: nothing inside it can create a
pairing, grant a permission or change a setting (DESIGN.md §5).

### Chunked progress (agent → user, while a task runs)

Progress streaming is paragraph-level, not token-level: the agent
composes its answer in sections and pushes each finished section with
`POST /v1/tasks/:id/progress` as soon as it is ready, instead of
holding everything back for the final `result`. The extension panel
polls the task and renders the accumulated `progress` — one card per
delivery (`progress_chunks`), the blocks inside a delivery together
in its card — so the user watches the answer unfold section by
section. Rules of thumb for the agent:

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
  `timeout_ms` may override up to 330000 — the headroom exists for the
  write tools, whose calls wait on a local confirmation in VS Code):
  `200 { "call_id", "ok": true, "result": … }` or
  `200 { "call_id", "ok": false, "error": "…" }` for tool-level errors.
  Transport failures: `503 device_offline`, `502 device_disconnected`,
  `504 tool_timeout`.
- `call_id` is generated by the relay when omitted. Repeating a call with
  the same `call_id` returns the cached outcome instead of executing
  twice (idempotency ledger, in-memory, 10-minute TTL).

Tool names and argument shapes are defined in DESIGN.md §4. Read
tools: `list_files`, `read_file`, `get_open_editors`,
`get_diagnostics`, `search_text`. Write tools (extension ≥ 0.6.0;
open by default since 0.6.2, with the local
`museBridge.allowWrites` setting as opt-out): `write_file`
`{path, content}`, `edit_file` `{path, old_string, new_string}`,
`delete_file` `{path}`. How a write lands follows the owner's
`museBridge.writeApproval` setting (extension ≥ 0.6.3): in `ask`
mode (default) each change first appears as a confirmation card
with a rendered diff inside the extension's own panel — never a
native modal — and applies only on the owner's click there; in
`auto` mode changes apply immediately, and every applied write is
recorded in the panel's session change log (before/after diffs,
in memory only) for after-the-fact review. Write-tool errors are
prefixed with a machine-readable code: `writes_disabled`,
`user_rejected`, `confirmation_timeout`, `path_refused`,
`content_refused`, `edit_mismatch`. The relay validates no tool
names and routes all of them generically.

## WebSocket (extension ⇄ relay)

`GET /v1/device/connect` upgraded, with the device key as Bearer token.
The upgrade is rejected with 403 unless the device is `active` —
a `pending` device waits for approval instead of connecting.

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
`device_offline`, `device_disconnected`, `tool_timeout`,
`invalid_device_id`, `invalid_key_hash`, `device_exists`,
`key_hash_exists`, `device_pending`.
