// Mock extension for deployment verification: connects to the relay over
// WSS with the device key and answers tool calls with canned results.
// Usage: DEVICE_KEY=... node mock-extension.js [relayBaseUrl]
const WebSocket = require('/opt/muse-vscode-bridge/relay/node_modules/ws');

const base = process.argv[2] || 'https://bridge.test.morijiu.cn';
const wsUrl = base.replace(/^http/, 'ws') + '/v1/device/connect';
const key = process.env.DEVICE_KEY;
if (!key) {
  console.error('DEVICE_KEY required');
  process.exit(2);
}

const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${key}` } });
const timeout = setTimeout(() => {
  console.error('TIMEOUT waiting for tool_call');
  process.exit(1);
}, 60000);

ws.on('open', () => console.log('WS OPEN'));
ws.on('message', (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.type === 'hello') console.log('HELLO device_id=' + msg.device_id);
  if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
  if (msg.type === 'tool_call') {
    console.log('TOOL_CALL ' + msg.tool + ' ' + msg.call_id);
    ws.send(
      JSON.stringify({
        type: 'tool_result',
        call_id: msg.call_id,
        ok: true,
        result: { files: ['src/extension.ts', 'src/tools.ts'], mock: true },
      }),
    );
    clearTimeout(timeout);
    setTimeout(() => {
      console.log('MOCK DONE');
      process.exit(0);
    }, 500);
  }
});
ws.on('error', (e) => {
  console.error('WS ERROR ' + e.message);
  process.exit(1);
});
