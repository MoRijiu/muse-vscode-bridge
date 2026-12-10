// Relay entry point. Configuration via environment:
//   PORT              listen port (default 8787)
//   HOST              listen host (default 0.0.0.0)
//   BRIDGE_ADMIN_TOKEN  operator token: create/revoke devices
//   BRIDGE_MUSE_TOKEN   Muse-side token: inbox, claim, result, tool calls
//   BRIDGE_DATA_FILE    optional JSON file for device/task persistence
// Tokens are read from the environment only and are never logged.

import { createRelay } from './server.js';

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
const relay = createRelay({
  adminToken,
  museToken,
  dataFile: process.env.BRIDGE_DATA_FILE || null,
});
const addr = await relay.listen(port, host);
console.log(`muse-vscode-bridge relay listening on ${addr.address}:${addr.port}`);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await relay.close();
    process.exit(0);
  });
}
