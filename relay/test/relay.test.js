// End-to-end tests for the relay using a mock extension over WebSocket.
// Run: npm test   (node --test)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createRelay } from '../src/server.js';

const ADMIN = 'admin-token-for-tests';
const MUSE = 'muse-token-for-tests';

let relay;
let base;
let deviceId;
let deviceKey;
let ws;

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

before(async () => {
  relay = createRelay({ adminToken: ADMIN, museToken: MUSE });
  const addr = await relay.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (ws) ws.close();
  await relay.close();
});

test('health is open, scoped endpoints reject wrong tokens', async () => {
  const health = await api('GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);

  const forbidden = await api('GET', '/v1/inbox', { token: ADMIN });
  assert.equal(forbidden.status, 403);

  const noToken = await api('POST', '/v1/devices', { body: { label: 'x' } });
  assert.equal(noToken.status, 403);
});

test('admin creates a device; key works once hashed, list never leaks it', async () => {
  const created = await api('POST', '/v1/devices', { token: ADMIN, body: { label: 'test laptop' } });
  assert.equal(created.status, 201);
  deviceId = created.data.device_id;
  deviceKey = created.data.device_key;
  assert.ok(deviceKey.startsWith('mvb_'));

  const list = await api('GET', '/v1/devices', { token: MUSE });
  assert.equal(list.status, 200);
  assert.equal(list.data.devices.length, 1);
  assert.equal(list.data.devices[0].online, false);
  assert.ok(!JSON.stringify(list.data).includes(deviceKey));
  assert.ok(!('keyHash' in list.data.devices[0]));
});

test('mock extension connects and answers tool calls; idempotent replay', async () => {
  ws = new WebSocket(`${base.replace('http', 'ws')}/v1/device/connect`, {
    headers: { authorization: `Bearer ${deviceKey}` },
  });
  const hello = await new Promise((resolve, reject) => {
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'hello') resolve(msg);
      if (msg.type === 'tool_call') {
        ws.send(
          JSON.stringify({
            type: 'tool_result',
            call_id: msg.call_id,
            ok: true,
            result: { tool: msg.tool, echo: msg.args },
          }),
        );
      }
    });
    ws.on('error', reject);
  });
  assert.equal(hello.device_id, deviceId);

  const list = await api('GET', '/v1/devices', { token: MUSE });
  assert.equal(list.data.devices[0].online, true);

  const call = await api('POST', '/v1/tools/call', {
    token: MUSE,
    body: { device_id: deviceId, tool: 'read_file', args: { path: 'src/a.ts' }, call_id: 'call-fixed-1' },
  });
  assert.equal(call.status, 200);
  assert.equal(call.data.ok, true);
  assert.equal(call.data.result.echo.path, 'src/a.ts');

  // Same call_id must not execute twice: close the socket first; a cached
  // outcome is still returned even though the device is now offline.
  ws.close();
  ws = null;
  await new Promise((r) => setTimeout(r, 100));
  const replay = await api('POST', '/v1/tools/call', {
    token: MUSE,
    body: { device_id: deviceId, tool: 'read_file', args: { path: 'src/a.ts' }, call_id: 'call-fixed-1' },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.ok, true);

  const offline = await api('POST', '/v1/tools/call', {
    token: MUSE,
    body: { device_id: deviceId, tool: 'read_file', args: { path: 'x' } },
  });
  assert.equal(offline.status, 503);
  assert.equal(offline.data.error, 'device_offline');
});

test('task flow: device submits, muse claims once, result lands', async () => {
  const created = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'explain main()', context: { file: 'src/main.ts' } },
  });
  assert.equal(created.status, 201);
  const taskId = created.data.id;

  const badScope = await api('POST', '/v1/tasks', { token: MUSE, body: { instruction: 'x' } });
  assert.equal(badScope.status, 401);

  const inbox = await api('GET', '/v1/inbox', { token: MUSE });
  assert.equal(inbox.data.tasks.length, 1);
  assert.equal(inbox.data.tasks[0].id, taskId);

  const claim = await api('POST', `/v1/tasks/${taskId}/claim`, { token: MUSE });
  assert.equal(claim.status, 200);
  assert.equal(claim.data.status, 'claimed');

  const claimAgain = await api('POST', `/v1/tasks/${taskId}/claim`, { token: MUSE });
  assert.equal(claimAgain.status, 409);

  const inboxAfter = await api('GET', '/v1/inbox', { token: MUSE });
  assert.equal(inboxAfter.data.tasks.length, 0);

  const result = await api('POST', `/v1/tasks/${taskId}/result`, {
    token: MUSE,
    body: { status: 'done', summary: 'main() bootstraps the app' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.result.summary, 'main() bootstraps the app');

  const fetched = await api('GET', `/v1/tasks/${taskId}`, { token: deviceKey });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.data.status, 'done');
});

test('device lists only its own tasks, newest first', async () => {
  const mine = await api('GET', '/v1/tasks', { token: deviceKey });
  assert.equal(mine.status, 200);
  assert.ok(Array.isArray(mine.data.tasks));
  assert.ok(mine.data.tasks.length >= 1);
  assert.ok(mine.data.tasks.every((t) => t.device_id === deviceId));

  // A second device sees none of the first device's tasks.
  const other = await api('POST', '/v1/devices', { token: ADMIN, body: { label: 'other' } });
  const others = await api('GET', '/v1/tasks', { token: other.data.device_key });
  assert.equal(others.status, 200);
  assert.equal(others.data.tasks.length, 0);

  // The Muse scope may not enumerate tasks at all.
  const museList = await api('GET', '/v1/tasks', { token: MUSE });
  assert.equal(museList.status, 403);
  const noToken = await api('GET', '/v1/tasks');
  assert.equal(noToken.status, 403);
});

async function raw(path) {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, type: res.headers.get('content-type') || '', text: await res.text() };
}

test('landing and admin console pages are served without auth', async () => {
  const landing = await raw('/');
  assert.equal(landing.status, 200);
  assert.match(landing.type, /text\/html/);
  assert.ok(landing.text.includes('href="/admin"'));

  const admin = await raw('/admin');
  assert.equal(admin.status, 200);
  assert.match(admin.type, /text\/html/);
  assert.ok(admin.text.includes('<title>Muse Bridge Relay Admin Console</title>'));
  // The page is static: it must not embed either relay token.
  assert.ok(!admin.text.includes(ADMIN));
  assert.ok(!admin.text.includes(MUSE));
});

test('admin task listing: admin only, newest first, limit honoured', async () => {
  const noToken = await api('GET', '/v1/tasks');
  assert.equal(noToken.status, 403);

  const wrongToken = await api('GET', '/v1/tasks', { token: 'not-the-admin-token' });
  assert.equal(wrongToken.status, 403);

  const museScope = await api('GET', '/v1/tasks', { token: MUSE });
  assert.equal(museScope.status, 403);

  // A second, newer task from the same device (created in the flow test).
  const created = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'second task for listing' },
  });
  assert.equal(created.status, 201);

  const list = await api('GET', '/v1/tasks', { token: ADMIN });
  assert.equal(list.status, 200);
  assert.equal(list.data.tasks.length, 2);
  assert.equal(list.data.tasks[0].id, created.data.id);
  assert.equal(list.data.tasks[1].instruction, 'explain main()');
  assert.equal(list.data.tasks[1].status, 'done');

  const limited = await api('GET', '/v1/tasks?limit=1', { token: ADMIN });
  assert.equal(limited.status, 200);
  assert.equal(limited.data.tasks.length, 1);
  assert.equal(limited.data.tasks[0].id, created.data.id);

});

test('task progress: chunked appends stream while claimed, guarded otherwise', async () => {
  const created = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'stream a long answer' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.progress, '');
  const taskId = created.data.id;

  // Not claimed yet: progress is a conflict.
  const tooEarly = await api('POST', `/v1/tasks/${taskId}/progress`, {
    token: MUSE,
    body: { text: 'too soon' },
  });
  assert.equal(tooEarly.status, 409);

  const claim = await api('POST', `/v1/tasks/${taskId}/claim`, { token: MUSE });
  assert.equal(claim.status, 200);
  assert.equal(claim.data.progress, '');

  // Only the Muse scope may post progress.
  for (const token of [deviceKey, ADMIN]) {
    const wrong = await api('POST', `/v1/tasks/${taskId}/progress`, {
      token,
      body: { text: 'intruder' },
    });
    assert.equal(wrong.status, 403);
  }

  // Validation: empty and oversize chunks are rejected.
  const empty = await api('POST', `/v1/tasks/${taskId}/progress`, {
    token: MUSE,
    body: { text: '' },
  });
  assert.equal(empty.status, 400);
  const oversize = await api('POST', `/v1/tasks/${taskId}/progress`, {
    token: MUSE,
    body: { text: 'x'.repeat(8001) },
  });
  assert.equal(oversize.status, 400);

  // Chunks accumulate in order, joined by exactly one paragraph break
  // ("\n\n") — agents send one chunk per section without trailing
  // newlines, and verbatim concatenation would run the sections
  // together into a wall of text.
  const first = await api('POST', `/v1/tasks/${taskId}/progress`, {
    token: MUSE,
    body: { text: 'Section one.' },
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.progress, 'Section one.');
  const second = await api('POST', `/v1/tasks/${taskId}/progress`, {
    token: MUSE,
    body: { text: 'Section two.' },
  });
  assert.equal(second.status, 200);
  assert.equal(second.data.progress, 'Section one.\n\nSection two.');

  // The accumulated text is visible in every task view: single GET for
  // both the owning device and Muse, and both list scopes.
  const byDevice = await api('GET', `/v1/tasks/${taskId}`, { token: deviceKey });
  assert.equal(byDevice.data.progress, 'Section one.\n\nSection two.');
  const byMuse = await api('GET', `/v1/tasks/${taskId}`, { token: MUSE });
  assert.equal(byMuse.data.progress, 'Section one.\n\nSection two.');
  const adminList = await api('GET', '/v1/tasks', { token: ADMIN });
  assert.equal(
    adminList.data.tasks.find((t) => t.id === taskId).progress,
    'Section one.\n\nSection two.',
  );
  const deviceList = await api('GET', '/v1/tasks', { token: deviceKey });
  assert.equal(
    deviceList.data.tasks.find((t) => t.id === taskId).progress,
    'Section one.\n\nSection two.',
  );

  // Unknown task: 404.
  const missing = await api('POST', '/v1/tasks/task_missing/progress', {
    token: MUSE,
    body: { text: 'anyone there?' },
  });
  assert.equal(missing.status, 404);

  // Once finished, progress is closed — and the result response still
  // carries the accumulated text.
  const result = await api('POST', `/v1/tasks/${taskId}/result`, {
    token: MUSE,
    body: { status: 'done', summary: 'streamed and done' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.progress, 'Section one.\n\nSection two.');
  const tooLate = await api('POST', `/v1/tasks/${taskId}/progress`, {
    token: MUSE,
    body: { text: 'too late' },
  });
  assert.equal(tooLate.status, 409);
});

test('task progress: chunk joins normalise to exactly one paragraph break', async () => {
  const created = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'stream with messy newlines' },
  });
  const taskId = created.data.id;
  const claim = await api('POST', `/v1/tasks/${taskId}/claim`, { token: MUSE });
  assert.equal(claim.status, 200);

  const post = (text) =>
    api('POST', `/v1/tasks/${taskId}/progress`, { token: MUSE, body: { text } });

  // The first chunk is stored as-is, trailing newlines included.
  const first = await post('Alpha\n\n');
  assert.equal(first.status, 200);
  assert.equal(first.data.progress, 'Alpha\n\n');

  // A chunk that brings its own leading newline does not double the
  // blank line at the junction.
  const second = await post('\nBeta');
  assert.equal(second.status, 200);
  assert.equal(second.data.progress, 'Alpha\n\nBeta');

  // A chunk of only newlines is a no-op success.
  const noop = await post('\n\n\n');
  assert.equal(noop.status, 200);
  assert.equal(noop.data.progress, 'Alpha\n\nBeta');

  // And a plain chunk still gets exactly one paragraph break.
  const third = await post('Gamma');
  assert.equal(third.status, 200);
  assert.equal(third.data.progress, 'Alpha\n\nBeta\n\nGamma');
});

test('revoked device can no longer connect or submit', async () => {
  const created = await api('POST', '/v1/devices', { token: ADMIN, body: { label: 'to revoke' } });
  const id2 = created.data.device_id;
  const key2 = created.data.device_key;
  const revoked = await api('DELETE', `/v1/devices/${id2}`, { token: ADMIN });
  assert.equal(revoked.status, 200);

  const submit = await api('POST', '/v1/tasks', { token: key2, body: { instruction: 'x' } });
  assert.equal(submit.status, 401);

  await assert.rejects(
    new Promise((resolve, reject) => {
      const bad = new WebSocket(`${base.replace('http', 'ws')}/v1/device/connect`, {
        headers: { authorization: `Bearer ${key2}` },
      });
      bad.on('open', () => resolve());
      bad.on('error', reject);
    }),
  );
});
