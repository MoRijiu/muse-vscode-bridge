# Muse Bridge for VS Code (extension)

The local half of [muse-vscode-bridge](https://github.com/MoRijiu/muse-vscode-bridge):
it connects this VS Code window to a relay **you** control, answers
tool calls from your Muse personal assistant, and lets you
send tasks to Muse from the editor. Architecture and security model:
[`../docs/DESIGN.md`](../docs/DESIGN.md); wire contract:
[`../docs/PROTOCOL.md`](../docs/PROTOCOL.md).

> Unofficial community project. Not affiliated with Meta.

## Scope

Five read-only tools, always available:

| Tool | What it returns |
| --- | --- |
| `list_files` | Workspace files by glob (relative paths, capped at 500) |
| `read_file` | File contents by line range (`offset`/`limit`, 0-based lines, capped at ~64 KB) |
| `get_open_editors` | Visible editors, the active file and current selections |
| `get_diagnostics` | Errors/warnings for the workspace or one file |
| `search_text` | Literal text matches across the workspace (capped at 100) |

Three write tools, **off by default** (Phase 2, DESIGN.md §4–§5):

| Tool | What it does |
| --- | --- |
| `write_file` | Create a file or fully overwrite one (`path`, `content`) |
| `edit_file` | Replace an `old_string` matching exactly once (`path`, `old_string`, `new_string`) |
| `delete_file` | Delete a file (`path`) |

Write tools only exist when you set `museBridge.allowWrites: true`,
and even then every single change opens a diff in this VS Code and is
applied only when you approve it in the modal dialog (deletes confirm
with path + size). No approval within five minutes, or a rejection,
writes nothing — and there is no auto-approve. Every path a tool call
asks for is confined to the open workspace folders; writes are
text-only, capped at 512 KB, and never touch `.git`. Terminal commands
remain a later phase (allowlist + local confirmation).

## Configuration

1. **Create a device on your relay** (operator step, with the relay's
   admin token):

   ```bash
   curl -X POST https://bridge.example.com/v1/devices \
     -H "Authorization: Bearer <BRIDGE_ADMIN_TOKEN>" \
     -H 'content-type: application/json' \
     -d '{"label":"home laptop"}'
   # → { "device_id": "dev_…", "device_key": "mvb_…", "label": "home laptop" }
   ```

   The `device_key` is shown **once** — the relay stores only its hash.

2. **Set it in VS Code.** Run **Muse Bridge: Connect / Reconnect** from
   the Command Palette; the extension prompts for:
   - relay URL → saved as `museBridge.relayUrl`
   - device id → saved as `museBridge.deviceId`
   - device key → saved in VS Code **SecretStorage** (never in settings)

   Or set the two settings yourself and let the command prompt only for
   the key:

   ```jsonc
   {
     "museBridge.relayUrl": "https://bridge.example.com",
     "museBridge.deviceId": "dev_…",
     "museBridge.mode": "read-only",
     "museBridge.allowWrites": false // set true to let Muse propose writes (each still needs your local approval)
   }
   ```

3. The status bar shows the connection state (connecting / connected /
   offline with automatic reconnect, exponential backoff 1s → 30s).
   **Muse Bridge: Show Log** opens the audit log: every tool call and
   its outcome is recorded there.

## Sending a task

Run **Muse Bridge: Send Task to Muse**, type the instruction, and the
extension posts it to the relay task inbox with context (active file +
current selection, if any). Your Muse picks it up from there; the
extension polls the task and pops a notification with the result
summary when it finishes.

## Sidebar panel

The **Muse Bridge** activity-bar icon opens the panel: a chat view of
this device's tasks. Your instructions sit in right-aligned bubbles
with a chat-style read receipt underneath (sent → read/working →
done), and Muse's answers in left-aligned bubbles (headings, lists
and code blocks rendered from a small safe markdown model). A composer
is docked at the bottom — same submission path as the command — with a
chip showing the active file that will be attached as context. Keys
follow the usual chat convention: **Enter** sends, **Shift+Enter** /
**Ctrl+Enter** inserts a newline. While Muse is working on a task,
the panel polls faster and the answer streams in append-only (no
re-layout flicker); one final markdown render replaces the streamed
plain text when the task completes. The header shows the relay server
currently in use and carries a gear button that opens the extension's
settings. The webview is a pure renderer: all relay traffic and the
device key stay in the extension host.

## Which relay am I connected to?

The `museBridge.relayUrl` setting is the single source of truth for
the relay server address (default `https://bridge.test.morijiu.cn`).
Edit it — via the panel's gear button or Settings — to point the
extension at another relay; the extension disconnects and reconnects
with the new address automatically.

## Security notes

- The extension only dials **out** (WebSocket to the relay); nothing
  listens on your machine and no port needs opening.
- The device key lives in SecretStorage only. It is never written to
  settings or logs, and the log never contains file contents — only
  tool names, short argument summaries and outcomes.
- The relay cannot raise this extension's permission mode. Write tools
  are off unless you enable `museBridge.allowWrites` locally, and each
  write additionally needs your click on a local diff confirmation —
  so a compromised relay or leaked Muse-side token still cannot write
  files or run commands through this extension.
- Revoke a device at any time on the relay
  (`DELETE /v1/devices/:id` with the admin token); its key stops working
  immediately.

## Development

```bash
cd extension
npm install
npm run compile   # tsc, zero errors expected
npm test          # compiles + runs the pathGuard unit tests under node --test
```

Then press F5 in VS Code to launch an Extension Development Host.
Verification so far is compile + unit tests + API review; end-to-end
runs against a live relay happen in an Extension Development Host.
