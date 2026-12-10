// Relay entry point. Configuration via environment:
//   PORT              listen port (default 8787)
//   HOST              listen host (default 0.0.0.0)
//   BRIDGE_ADMIN_TOKEN  operator token: create/revoke devices
//   BRIDGE_MUSE_TOKEN   Muse-side token: inbox, claim, result, tool calls
//   BRIDGE_DB_FILE      optional SQLite file for device/task persistence
//                       (in-memory when unset and BRIDGE_DATA_FILE is too)
//   BRIDGE_DATA_FILE    legacy JSON data file. When set without
//                       BRIDGE_DB_FILE, the SQLite database is created
//                       next to it (relay.db) and the JSON contents are
//                       imported once; the JSON file is kept as
//                       <name>.migrated.bak.
// Tokens are read from the environment only and are never logged.
// Persistence uses Node's built-in node:sqlite, which needs
// Node.js >= 23.4 (Node 24 LTS recommended); on Node 22.x it stays
// behind --experimental-sqlite.

import { dirname, join } from 'node:path';

let createRelay;
try {
  ({ createRelay } = await import('./server.js'));
} catch (err) {
  if (/sqlite/i.test(String((err && err.message) || err))) {
    console.error(
      'could not load node:sqlite — this relay needs Node.js >= 23.4 ' +
        '(Node 24 LTS recommended); Node 22.x exposes it only via --experimental-sqlite',
    );
    process.exit(1);
  }
  throw err;
}

const adminToken = process.env.BRIDGE_ADMIN_TOKEN || '';
const museToken = process.env.BRIDGE_MUSE_TOKEN || '';
if (!adminToken || !museToken) {
  console.error('BRIDGE_ADMIN_TOKEN and BRIDGE_MUSE_TOKEN must both be set');
  process.exit(1);
}
if (adminToken === museToken) {
  console.error('BRIDGE_ADMIN_TOKEN and BRIDGE_MUSE_TOKEN must differ (separate scopes)');
  process.exit(1);
}

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '0.0.0.0';
const dataFile = process.env.BRIDGE_DATA_FILE || null;
let dbFile = process.env.BRIDGE_DB_FILE || null;
if (!dbFile && dataFile) {
  // Upgrade in place: an existing JSON deployment gains its SQLite
  // database next to the JSON file, which is imported on first boot.
  dbFile = join(dirname(dataFile), 'relay.db');
}
const relay = createRelay({
  adminToken,
  museToken,
  dataFile,
  dbFile,
});
const addr = await relay.listen(port, host);
console.log(`muse-vscode-bridge relay listening on ${addr.address}:${addr.port}`);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await relay.close();
    process.exit(0);
  });
}
