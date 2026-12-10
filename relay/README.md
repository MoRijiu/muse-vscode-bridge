# relay/

The relay service: device registry (key hashes only), task inbox with
at-least-once claiming, and routing of tool calls to online extensions.
Wire contract: [`../docs/PROTOCOL.md`](../docs/PROTOCOL.md).

## Run

```bash
cd relay
npm install
BRIDGE_ADMIN_TOKEN=<operator token> \
BRIDGE_MUSE_TOKEN=<muse-side token> \
PORT=8787 npm start
```

Or with Docker (pass the same two tokens via `--env` / compose):

```bash
docker build -t muse-vscode-bridge-relay .
```

Environment: `PORT`, `HOST`, `BRIDGE_ADMIN_TOKEN`, `BRIDGE_MUSE_TOKEN`
(must differ — separate scopes), optional `BRIDGE_DATA_FILE` (JSON file
for device/task persistence; in-memory when unset). Tokens are read from
the environment only and never logged. Put the relay behind HTTPS
(reverse proxy) before exposing it: the Muse side reaches it over the
public internet.

## Test

```bash
npm test   # node --test: full flow with a mock extension over WebSocket
```

## Layout

- `src/index.js` — entry point (env config, startup checks)
- `src/server.js` — HTTP API + WebSocket routing, auth scopes, idempotent
  tool calls, stale-claim recycling
- `src/store.js` — device/task store (in-memory or JSON file)
