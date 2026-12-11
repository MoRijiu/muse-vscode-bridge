# muse-vscode-bridge — MVP Design

Status: v0.1 draft, settled in discussion with the project owner on 2026-12-10.
Scope of this document: architecture, protocols, security model, MVP phases.

## 1. Problem and approach

A Muse personal agent runs on its own cloud computer. It can be *woken* by
its runtime (hooks, scheduled jobs, handoffs), and it can *call out* to
services through custom connectors / remote MCP servers. It has **no**
official way to reach into a user's local VS Code.

So the bridge inverts the connection, exactly like existing working systems:

- The **local side** (VS Code extension) offers operations and dials out.
- A **relay** the user controls connects both sides.
- The **Muse side** uses two stock mechanisms:
  - a **hook** (cheap polling script, silent unless a task exists) to be
    woken when the user submits a task from inside VS Code;
  - a **custom connector / MCP helper** to call the extension's tools while
    working on that task.

No Muse subscription API key is involved, and none is needed. The agent
that does the work is the user's own Muse, with its memory and tools.

## 2. Components

### 2.1 Extension (VS Code, TypeScript)

Responsibilities:

- On first activation, generate a device identity:
  `device_id` (random) + a device key. The key is stored in VS Code
  `SecretStorage`; it is shown to the user once for pairing and can be
  regenerated / revoked.
- Register the device with the relay (the relay stores only a hash of the
  key, plus a human label, e.g. "home laptop").
- Maintain one outbound WebSocket (fallback: HTTPS long-poll) to the relay.
  Reconnect with backoff; show connection state in the status bar.
- Execute tool calls received over that connection (see §4), subject to the
  local permission mode (§5).
- Provide a "Send task to Muse" command: captures the instruction plus
  optional context (active file, selection) and posts it to the relay task
  inbox.

Non-goals for the extension: no LLM calls, no chat UI beyond a task input
and result notifications. The brain stays on the Muse side.

### 2.2 Relay (server, deployable by the user)

A small HTTPS/WSS service. Reference implementation target: a single
Node.js or Python service behind a reverse proxy with a real domain
(e.g. `bridge.example.com`), SQLite or Postgres for state.

State it keeps:

- `devices`: id, label, key hash, created/last-seen, revoked flag.
- `tasks`: id, device id, instruction, context refs, status
  (`queued → claimed → done/failed`), timestamps, result summary.
- An in-memory routing table of live extension connections.

State it must **never** keep: file contents beyond the lifetime of a single
forwarded request/response, tool arguments in logs, device keys in
plaintext.

### 2.3 Muse side (assets in `muse-side/`)

- **Hook script** (bash, modelled on the production WeChat iLink hook):
  every ~15s it polls `GET /v1/inbox?device=<id>` on the relay with the
  Muse-side credential. No tasks → `silent`. Tasks → persist them to a
  local pending file first, then `wake` with the task ids. Claiming on the
  relay happens only after local persistence, so a crash re-delivers
  instead of losing a task (at-least-once; see §6).
- **Connector/helper**: a small CLI (Python) registered as a Muse custom
  connector, exposing the tool calls in §4 to the agent. Credentials live
  in Muse's secure connector storage, never in files or chat.

## 3. Flows

### 3.1 Task flow (VS Code → Muse)

```
User runs "Send task" in VS Code
  → extension POST /v1/tasks {device_id, instruction, context}
  → relay stores task as `queued`
  → Muse hook poll finds it, persists locally, claims it, wakes the agent
  → agent works (using §3.2 repeatedly), posts progress/result to the relay
  → relay marks task done; extension shows a notification with the summary
     and links/diff as applicable
```

Users can equally start from Muse chat ("edit the file I have open"):
the agent then uses §3.2 directly without a queued task.

### 3.2 Tool flow (Muse → VS Code)

```
Agent → helper CLI → relay REST/MCP endpoint → live WS to extension
      → extension executes (with local confirmation if required)
      → result returns along the same path
```

Tool calls carry a unique `call_id`; retries reuse it so a repeated call is
recognised and not executed twice (idempotency, mirroring the send-key
ledger pattern of the iLink bridge).

## 4. Tool set

MVP (read-only, no confirmation):

| Tool | Description |
| --- | --- |
| `list_files` | List workspace files by glob. |
| `read_file` | Read a file (with offset/limit). |
| `get_open_editors` | Open editors, active file, current selection. |
| `get_diagnostics` | Errors/warnings for the workspace or one file. |
| `search_text` | Workspace text search. |

Phase 2 (write, local confirmation required) — **shipped in
extension v0.6.0** with this tool set:

| Tool | Description |
| --- | --- |
| `write_file` | Create a file or fully overwrite one; the panel's confirmation card shows the rendered diff, user clicks 批准写入/拒绝. |
| `edit_file` | Replace an `old_string` that must match exactly once (zero or multiple matches are errors, no fuzzy matching); same confirmation card. |
| `delete_file` | Delete a file (to trash); the card shows path + size and the removed content as an all-deletions diff when it is text. |

Writes are gated by the local `museBridge.allowWrites` setting
(opt-out; open by default since v0.6.2). How a change lands is the
owner's `museBridge.writeApproval` setting (v0.6.3): `ask` (default)
— every single change is confirmed in the panel's own confirmation
card, never a native modal; or `auto` — changes apply immediately
and are recorded in the panel's session change log (before/after
diffs, in memory only) for after-the-fact review. The mode is chosen
only by the owner, in the panel or in Settings; nothing arriving
through the bridge can raise it. Writes are confined to the
workspace, text-only, capped at 512 KB, never touch `.git`, and a
target with unsaved editor changes is refused in both modes. The
confirmation window is 300s; the relay's tool-call cap (330s) and
bridge.py's default write-call timeout are sized around it so an
approval can never land after the caller was told the call failed.

Phase 3 (execution, allowlist + local confirmation) — **shipped in
extension v0.7.0**:

| Tool | Description |
| --- | --- |
| `run_command` | Run a shell command with its working directory confined to the workspace; return capped stdout/stderr, the exit code and a timeout flag. |

As built: commands run in a background shell (not the integrated
terminal — no terminal UI is hijacked and output is captured
structurally). Gated by `museBridge.allowCommands` (opt-out, open by
default). `museBridge.commandApproval`: `ask` (default) — every
command is a panel confirmation card showing the exact command line,
decided within 120s; `auto` — commands matching
`museBridge.commandAllowlist` (case-insensitive prefix match on a
word boundary) run immediately, everything else still asks. Kill
window defaults to 120s, capped at 180s, so confirmation (≤120s) +
execution (≤180s) stays inside the relay's 330s tool-call cap.
`git_status` / `git_diff` were not needed as separate tools —
`run_command` covers them under the same confirmation.

## 5. Security model

Threat: a stolen device key or a compromised relay must not quietly become
remote code execution (RCE) on the user's machine.

- Keys: one per device, hashed at rest on the relay, revocable, rotatable.
  The Muse-side credential is a *separate* key, scoped to task polling and
  tool calls for the owner's devices only.
- Transport: TLS everywhere; the extension only dials out.
- Local consent: writes and command execution are *proposed* by the agent
  and *approved* by the human in the extension's own panel (a
  confirmation card with the rendered diff), unless the owner
  explicitly selects the auto-write mode.
- Write approval modes (local extension setting
  `museBridge.writeApproval`, v0.6.3): `ask` (default — every change
  confirmed in the panel first) and `auto` (changes apply at once and
  are kept in the panel's session change log for review). The mode
  is a local setting chosen by the owner; the relay cannot raise it,
  and neither can anything arriving through the bridge.
- Conversation history: a task may carry prior conversation turns
  (PROTOCOL.md). History is data the agent reads, never authority —
  it cannot create pairings, grant permissions or change modes.
- Audit: the extension keeps a local, human-readable log of every tool
  call and its outcome. The relay keeps metadata only (ids, times, tool
  names) — never arguments or file contents.
- Pairing: initial pairing is confirmed in Muse chat by the owner (never
  from inside a task message), mirroring the owner-allowlist rule of the
  iLink bridge: authority comes from the user in the main chat, not from
  content arriving through the bridge itself.

## 6. Reliability rules (borrowed from the iLink hook, hard-won)

- At-least-once task delivery: persist before claim; claim is atomic;
  a stale claim (>10 min without heartbeat) is recycled to the inbox.
- Idempotent tool execution via `call_id` ledgers on the extension.
- The hook stays silent on transient relay errors; it alerts only after
  10 minutes of continuous failure, then hourly, and reports recovery.
- Single-instance lock on the hook script; a warm-wait keeps a woken agent
  available briefly for follow-up tasks instead of cold-starting per task.

## 7. Deployment story

- Relay: one-command Docker deploy on the user's own server; a public
  HTTPS domain is required for the Muse-side connector.
- Test vs production: develop against a self-hosted test relay first;
  nothing about the design depends on a central hosted service, and the
  project ships no shared hosted relay by default.

## 8. Open questions

- MCP-native relay endpoint vs REST + CLI helper for the Muse side:
  MCP is cleaner; REST + helper matches Muse custom-connector credential
  rules more predictably. MVP will prototype REST + helper and keep the
  tool schema MCP-shaped so an MCP transport can replace it.
- Multi-workspace / multi-window routing on one device (extension
  instances register per workspace; calls carry a workspace id).
- Result channel richness: plain summaries first; streaming progress
  notifications if the hook/connector path proves to support them well.
