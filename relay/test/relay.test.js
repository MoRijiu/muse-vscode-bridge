// End-to-end tests for the relay using a mock extension over WebSocket.
// Run: npm test   (node --test)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createRelay, hashKey } from '../src/server.js';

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

test('task seen ack: watcher stamps seen_at while queued, idempotent, scoped', async () => {
  const created = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'seen ack probe' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.seen_at, null);
  const taskId = created.data.id;

  // Device scope cannot ack; only the Muse token may.
  const wrongScope = await api('POST', `/v1/tasks/${taskId}/seen`, { token: deviceKey });
  assert.equal(wrongScope.status, 403);

  const missing = await api('POST', '/v1/tasks/task_nope/seen', { token: MUSE });
  assert.equal(missing.status, 404);

  const seen = await api('POST', `/v1/tasks/${taskId}/seen`, { token: MUSE });
  assert.equal(seen.status, 200);
  assert.equal(seen.data.status, 'queued');
  assert.ok(seen.data.seen_at, 'seen_at is stamped');

  // Idempotent: a second ack keeps the first stamp.
  const seenAgain = await api('POST', `/v1/tasks/${taskId}/seen`, { token: MUSE });
  assert.equal(seenAgain.status, 200);
  assert.equal(seenAgain.data.seen_at, seen.data.seen_at);

  // The device view exposes seen_at (the panel lights its working
  // indicator from it), and the task stays claimable.
  const fetched = await api('GET', `/v1/tasks/${taskId}`, { token: deviceKey });
  assert.equal(fetched.data.seen_at, seen.data.seen_at);
  const claim = await api('POST', `/v1/tasks/${taskId}/claim`, { token: MUSE });
  assert.equal(claim.status, 200);

  // Acks after claim are a forgiving no-op, not an error: the
  // watcher's ack races the agent's claim by design.
  const seenLate = await api('POST', `/v1/tasks/${taskId}/seen`, { token: MUSE });
  assert.equal(seenLate.status, 200);
  assert.equal(seenLate.data.status, 'claimed');
});

test('task progress: chunked appends stream while claimed, guarded otherwise', async () => {
  const created = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'stream a long answer' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.progress, '');
  assert.deepEqual(created.data.progress_chunks, [], 'a fresh task has no deliveries yet');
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
  assert.deepEqual(first.data.progress_chunks, ['Section one.'], 'one delivery, one chunk');
  const second = await api('POST', `/v1/tasks/${taskId}/progress`, {
    token: MUSE,
    body: { text: 'Section two.' },
  });
  assert.equal(second.status, 200);
  assert.equal(second.data.progress, 'Section one.\n\nSection two.');
  assert.deepEqual(
    second.data.progress_chunks,
    ['Section one.', 'Section two.'],
    'deliveries are stored in order, one entry per progress post',
  );

  // The accumulated text is visible in every task view: single GET for
  // both the owning device and Muse, and both list scopes.
  const byDevice = await api('GET', `/v1/tasks/${taskId}`, { token: deviceKey });
  assert.equal(byDevice.data.progress, 'Section one.\n\nSection two.');
  assert.deepEqual(byDevice.data.progress_chunks, ['Section one.', 'Section two.']);
  const byMuse = await api('GET', `/v1/tasks/${taskId}`, { token: MUSE });
  assert.equal(byMuse.data.progress, 'Section one.\n\nSection two.');
  assert.deepEqual(byMuse.data.progress_chunks, ['Section one.', 'Section two.']);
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
  assert.deepEqual(
    adminList.data.tasks.find((t) => t.id === taskId).progress_chunks,
    ['Section one.', 'Section two.'],
    'list scopes expose the delivery list too',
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
  assert.deepEqual(
    result.data.progress_chunks,
    ['Section one.', 'Section two.'],
    'the result response still carries the delivery list',
  );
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
  assert.deepEqual(first.data.progress_chunks, ['Alpha\n\n']);

  // A chunk that brings its own leading newline does not double the
  // blank line at the junction — and the chunk list follows the same
  // normalisation: the previous chunk's trailing newlines are absorbed
  // into the junction, so chunks.join("\n\n") is always the progress.
  const second = await post('\nBeta');
  assert.equal(second.status, 200);
  assert.equal(second.data.progress, 'Alpha\n\nBeta');
  assert.deepEqual(second.data.progress_chunks, ['Alpha', 'Beta']);

  // A chunk of only newlines is a no-op success.
  const noop = await post('\n\n\n');
  assert.equal(noop.status, 200);
  assert.equal(noop.data.progress, 'Alpha\n\nBeta');
  assert.deepEqual(noop.data.progress_chunks, ['Alpha', 'Beta']);

  // And a plain chunk still gets exactly one paragraph break.
  const third = await post('Gamma');
  assert.equal(third.status, 200);
  assert.equal(third.data.progress, 'Alpha\n\nBeta\n\nGamma');
  assert.deepEqual(third.data.progress_chunks, ['Alpha', 'Beta', 'Gamma']);
  assert.equal(third.data.progress_chunks.join('\n\n'), third.data.progress);
});

test('self-registration: malformed ids and hashes are rejected', async () => {
  const goodHash = hashKey('mvb_some-key');
  const badBodies = [
    [{}, 'invalid_device_id'],
    [{ device_id: 'dev_short', key_hash: goodHash }, 'invalid_device_id'], // suffix shorter than 12
    [{ device_id: 'task_abcdefghijkl', key_hash: goodHash }, 'invalid_device_id'], // wrong prefix
    [{ device_id: 'dev_has space!!xx', key_hash: goodHash }, 'invalid_device_id'], // illegal characters
    [{ key_hash: goodHash }, 'invalid_device_id'], // missing id
    [{ device_id: 'dev_abcdefghijkl', key_hash: 'not-hex' }, 'invalid_key_hash'],
    [{ device_id: 'dev_abcdefghijkl', key_hash: goodHash.slice(2) }, 'invalid_key_hash'], // short hash
    [{ device_id: 'dev_abcdefghijkl', key_hash: goodHash.toUpperCase() }, 'invalid_key_hash'], // hex is lowercase
    [{ device_id: 'dev_abcdefghijkl' }, 'invalid_key_hash'], // missing hash
  ];
  for (const [body, code] of badBodies) {
    const res = await api('POST', '/v1/devices/register', { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.data.error, code, JSON.stringify(body));
  }

  // The admin console knows how to approve and delete pending devices.
  const admin = await raw('/admin');
  assert.equal(admin.status, 200);
  assert.ok(admin.text.includes('Approve'));
  assert.ok(admin.text.includes('pending'));
});

test('self-registration: pending device is powerless until the owner approves', async () => {
  const rawKey = 'mvb_self-registered-key-for-tests';
  const id = 'dev_selfreg_test_01';
  // Registration is public and takes only the key's hash.
  const reg = await api('POST', '/v1/devices/register', {
    body: { device_id: id, label: 'self registered', key_hash: hashKey(rawKey) },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.device_id, id);
  assert.equal(reg.data.status, 'pending');
  assert.ok(!JSON.stringify(reg.data).includes(rawKey));
  assert.ok(!JSON.stringify(reg.data).includes(hashKey(rawKey)));

  // Duplicate device id and duplicate key hash both conflict.
  const dupId = await api('POST', '/v1/devices/register', {
    body: { device_id: id, label: 'again', key_hash: hashKey('mvb_other-key') },
  });
  assert.equal(dupId.status, 409);
  assert.equal(dupId.data.error, 'device_exists');
  const dupHash = await api('POST', '/v1/devices/register', {
    body: { device_id: 'dev_selfreg_test_02', label: 'again', key_hash: hashKey(rawKey) },
  });
  assert.equal(dupHash.status, 409);
  assert.equal(dupHash.data.error, 'key_hash_exists');

  // A pending device can learn its own status — and nothing more.
  const me = await api('GET', '/v1/devices/me', { token: rawKey });
  assert.equal(me.status, 200);
  assert.equal(me.data.device_id, id);
  assert.equal(me.data.status, 'pending');
  const meAnon = await api('GET', '/v1/devices/me');
  assert.equal(meAnon.status, 401);

  const submit = await api('POST', '/v1/tasks', {
    token: rawKey,
    body: { instruction: 'too soon' },
  });
  assert.equal(submit.status, 403);
  assert.equal(submit.data.error, 'device_pending');

  const ownTasks = await api('GET', '/v1/tasks', { token: rawKey });
  assert.equal(ownTasks.status, 403);

  await assert.rejects(
    new Promise((resolve, reject) => {
      const bad = new WebSocket(`${base.replace('http', 'ws')}/v1/device/connect`, {
        headers: { authorization: `Bearer ${rawKey}` },
      });
      bad.on('open', () => resolve());
      bad.on('error', reject);
    }),
  );

  // The admin sees the pending device.
  const devices = await api('GET', '/v1/devices', { token: ADMIN });
  const shown = devices.data.devices.find((d) => d.device_id === id);
  assert.ok(shown);
  assert.equal(shown.status, 'pending');
  assert.equal(shown.online, false);

  // Approval is admin-only, and unknown ids 404.
  const approveAnon = await api('POST', `/v1/devices/${id}/approve`, {});
  assert.equal(approveAnon.status, 403);
  const approveMuse = await api('POST', `/v1/devices/${id}/approve`, { token: MUSE });
  assert.equal(approveMuse.status, 403);
  const approveMissing = await api('POST', '/v1/devices/dev_missing_00000/approve', {
    token: ADMIN,
  });
  assert.equal(approveMissing.status, 404);

  const approved = await api('POST', `/v1/devices/${id}/approve`, { token: ADMIN });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.status, 'active');

  const meAfter = await api('GET', '/v1/devices/me', { token: rawKey });
  assert.equal(meAfter.data.status, 'active');

  // End to end after approval: WS connect, task submit, claim, result.
  const sock = new WebSocket(`${base.replace('http', 'ws')}/v1/device/connect`, {
    headers: { authorization: `Bearer ${rawKey}` },
  });
  const hello = await new Promise((resolve, reject) => {
    sock.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'hello') resolve(msg);
    });
    sock.on('error', reject);
  });
  assert.equal(hello.device_id, id);
  sock.close();

  const task = await api('POST', '/v1/tasks', {
    token: rawKey,
    body: { instruction: 'now I may' },
  });
  assert.equal(task.status, 201);
  const claim = await api('POST', `/v1/tasks/${task.data.id}/claim`, { token: MUSE });
  assert.equal(claim.status, 200);
  const result = await api('POST', `/v1/tasks/${task.data.id}/result`, {
    token: MUSE,
    body: { status: 'done', summary: 'approved and working' },
  });
  assert.equal(result.status, 200);
  const fetched = await api('GET', `/v1/tasks/${task.data.id}`, { token: rawKey });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.data.status, 'done');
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

test('task history: a submitted history round-trips through inbox, claim and GET', async () => {
  const history = [
    { role: 'user', text: 'earlier question' },
    { role: 'assistant', text: 'earlier answer' },
    { role: 'user', text: 'follow-up context' },
    { role: 'assistant', text: 'noted' },
  ];
  const created = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'continue please', history },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.data.history, history, 'the create response carries the stored history');
  const taskId = created.data.id;

  const inbox = await api('GET', '/v1/inbox', { token: MUSE });
  const queued = inbox.data.tasks.find((t) => t.id === taskId);
  assert.ok(queued, 'the task is in the inbox');
  assert.deepEqual(queued.history, history, 'the inbox payload carries the history for the agent');

  const claim = await api('POST', `/v1/tasks/${taskId}/claim`, { token: MUSE });
  assert.equal(claim.status, 200);
  assert.deepEqual(claim.data.history, history, 'the claim payload carries the history');

  const fetched = await api('GET', `/v1/tasks/${taskId}`, { token: deviceKey });
  assert.deepEqual(fetched.data.history, history);

  const result = await api('POST', `/v1/tasks/${taskId}/result`, {
    token: MUSE,
    body: { status: 'done', summary: 'continued' },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.history, history, 'the history survives the result update');
});

test('task history: absent or malformed history is tolerated as an empty list', async () => {
  const noHistory = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'fresh conversation' },
  });
  assert.equal(noHistory.status, 201);
  assert.deepEqual(noHistory.data.history, [], 'a task without history behaves exactly as before');

  const malformed = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'messy history', history: 'not-an-array' },
  });
  assert.equal(malformed.status, 201);
  assert.deepEqual(malformed.data.history, []);

  const mixed = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: {
      instruction: 'partially messy',
      history: [
        { role: 'user', text: 'kept' },
        { role: 'system', text: 'dropped: unknown role' },
        { role: 'assistant' },
        { text: 'dropped: no role' },
        'dropped: not an object',
        { role: 'assistant', text: 'also kept' },
      ],
    },
  });
  assert.equal(mixed.status, 201);
  assert.deepEqual(mixed.data.history, [
    { role: 'user', text: 'kept' },
    { role: 'assistant', text: 'also kept' },
  ]);
});

test('task history: the relay enforces the entry, per-text and total bounds', async () => {
  // Entry cap: only the newest 20 survive.
  const many = Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    text: `turn ${i}`,
  }));
  const capped = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'long conversation', history: many },
  });
  assert.equal(capped.status, 201);
  assert.equal(capped.data.history.length, 20);
  assert.equal(capped.data.history[0].text, 'turn 10', 'the oldest entries dropped first');
  assert.equal(capped.data.history[19].text, 'turn 29');

  // Per-text cap: a single text is truncated to 4000 chars.
  const fat = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: {
      instruction: 'fat history',
      history: [{ role: 'user', text: 'x'.repeat(5000) }],
    },
  });
  assert.equal(fat.data.history[0].text.length, 4000);

  // Total cap: oldest entries drop until the total fits 32 000; the
  // newest entry always survives.
  const total = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    text: `${i}:` + 'y'.repeat(3998), // exactly 4000 chars each
  }));
  const totalCapped = await api('POST', '/v1/tasks', {
    token: deviceKey,
    body: { instruction: 'total cap', history: total },
  });
  const storedTotal = totalCapped.data.history.reduce((n, e) => n + e.text.length, 0);
  assert.ok(storedTotal <= 32_000, `stored total ${storedTotal} within the cap`);
  assert.equal(totalCapped.data.history.length, 8, 'eight 4000-char entries fit exactly');
  assert.ok(totalCapped.data.history[7].text.startsWith('19:'), 'the newest entry survives');
});
