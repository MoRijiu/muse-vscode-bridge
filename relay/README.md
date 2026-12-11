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

## Run with Docker

The image is Node 24 (Alpine) and stores its SQLite database on a
`/data` volume, so devices and tasks survive container rebuilds.

With Compose (recommended):

```bash
cd relay
cp .env.example .env   # replace both tokens with long random strings
docker compose up -d --build
```

Or plain Docker:

```bash
cd relay
docker build -t muse-vscode-bridge-relay .
docker run -d --name muse-bridge-relay --restart unless-stopped \
  -e BRIDGE_ADMIN_TOKEN=<operator token> \
  -e BRIDGE_MUSE_TOKEN=<muse-side token> \
  -p 8787:8787 -v muse-bridge-data:/data \
  muse-vscode-bridge-relay
```

The container exposes `GET /health` and the Dockerfile wires it as a
healthcheck. Either way, put the relay behind HTTPS (reverse proxy)
before exposing it, then open the admin console at
`https://<your-relay-host>/admin`.

Environment: `PORT`, `HOST`, `BRIDGE_ADMIN_TOKEN`, `BRIDGE_MUSE_TOKEN`
(must differ — separate scopes), optional `BRIDGE_DB_FILE` (SQLite file
for device/task persistence; in-memory when unset). Tokens are read from
the environment only and never logged. Put the relay behind HTTPS
(reverse proxy) before exposing it: the Muse side reaches it over the
public internet.

Persistence uses Node's built-in `node:sqlite` (WAL mode), so the relay
needs **Node.js >= 23.4 — Node 24 LTS recommended** (on Node 22.x the
module stays behind `--experimental-sqlite`). Upgrading a JSON-era
deployment needs no manual step: keep `BRIDGE_DATA_FILE` set and the
relay creates `relay.db` next to it, imports devices and tasks once,
and renames the JSON file to `<name>.migrated.bak`.

## Test

```bash
npm test   # node --test: full flow with a mock extension over WebSocket
```

## Operator console

`GET /` serves a minimal landing page and `GET /admin` a self-contained
admin console (devices, tasks, revoke). The pages are static; the console
calls the API with the admin token, kept only in the browser tab's
session storage.

## Layout

- `src/index.js` — entry point (env config, startup checks)
- `src/server.js` — HTTP API + WebSocket routing, auth scopes, idempotent
  tool calls, stale-claim recycling
- `src/adminConsole.js` — the static landing/admin console pages
- `src/store.js` — device/task store (SQLite via `node:sqlite`, or
  in-memory; one-time import from a legacy JSON data file)
