// Unit tests for src/relayClient.ts against a stub HTTP relay.
//   npm test   (compiles src + tests, then node --test)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchDeviceSelf, getTask, listOwnTasks, registerDevice, submitTask } from '../src/relayClient';

const KEY = 'mvb_test_key';
let server: http.Server;
let base: string;
let lastAuth: string | undefined;
let lastRegisterBody: unknown;
let lastRegisterAuth: string | undefined;
let lastTaskBody: unknown;

before(async () => {
  server = http.createServer((req, res) => {
    lastAuth = req.headers.authorization;
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && req.url === '/v1/devices/register') {
      lastRegisterAuth = req.headers.authorization;
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw) as { device_id?: string };
        lastRegisterBody = body;
        if (body.device_id === 'dev_duplicate00') return send(409, { error: 'device_exists' });
        return send(201, { device_id: body.device_id, label: 'stub', status: 'pending' });
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/devices/me') {
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: 'unauthorized' });
      return send(200, {
        device_id: 'dev_selfreg0001',
        label: 'stub device',
        online: false,
        created_at: '2026-12-10T00:00:00.000Z',
        last_seen_at: null,
        revoked: false,
        status: 'pending',
      });
    }
    if (req.method === 'POST' && req.url === '/v1/tasks') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw) as { instruction?: string };
        lastTaskBody = body;
        if (body.instruction === 'reject me') return send(400, { error: 'invalid_body' });
        return send(201, { id: 'task_1', status: 'queued' });
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/tasks/task_1') {
      return send(200, { id: 'task_1', status: 'done', result: { summary: 'ok' } });
    }
    if (req.method === 'GET' && req.url === '/v1/tasks') {
      return send(200, { tasks: [{ id: 'task_1' }, { id: 'task_2' }] });
    }
    return send(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('submitTask posts with the device key and returns the task id', async () => {
  const outcome = await submitTask(base, KEY, 'do a thing', { active_file: 'a.ts' });
  assert.deepEqual(outcome, { ok: true, taskId: 'task_1' });
  assert.equal(lastAuth, `Bearer ${KEY}`);
});

test('submitTask carries the conversation history when one is given, and omits it otherwise', async () => {
  const history = [
    { role: 'user' as const, text: 'earlier question' },
    { role: 'assistant' as const, text: 'earlier answer' },
  ];
  const withHistory = await submitTask(base, KEY, 'follow up', {}, history);
  assert.deepEqual(withHistory, { ok: true, taskId: 'task_1' });
  assert.deepEqual(lastTaskBody, {
    instruction: 'follow up',
    context: {},
    history,
  });
  const without = await submitTask(base, KEY, 'fresh start', {});
  assert.deepEqual(without, { ok: true, taskId: 'task_1' });
  assert.deepEqual(lastTaskBody, { instruction: 'fresh start', context: {} });
});

test('submitTask surfaces relay rejections with their status', async () => {
  const outcome = await submitTask(base, KEY, 'reject me', {});
  assert.deepEqual(outcome, { ok: false, httpStatus: 400, error: 'invalid_body' });
});

test('submitTask reports transport failures without a status', async () => {
  const outcome = await submitTask('http://127.0.0.1:1', KEY, 'x', {});
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.httpStatus, undefined);
});

test('getTask returns the task, and undefined for unknown ids', async () => {
  const task = await getTask(base, KEY, 'task_1');
  assert.equal(task?.status, 'done');
  assert.equal(task?.result?.summary, 'ok');
  assert.equal(await getTask(base, KEY, 'missing'), undefined);
});

test('listOwnTasks returns the task array', async () => {
  const tasks = await listOwnTasks(base, KEY);
  assert.equal(tasks?.length, 2);
  assert.equal(tasks?.[0].id, 'task_1');
});

test('registerDevice posts id, label and key hash with no auth header', async () => {
  const outcome = await registerDevice(base, 'dev_abcdefghijkl', 'VS Code on box', 'a'.repeat(64));
  assert.equal(outcome.ok, true);
  assert.deepEqual(lastRegisterBody, {
    device_id: 'dev_abcdefghijkl',
    label: 'VS Code on box',
    key_hash: 'a'.repeat(64),
  });
  assert.equal(lastRegisterAuth, undefined);
});

test('registerDevice surfaces relay rejections (409 duplicate)', async () => {
  const outcome = await registerDevice(base, 'dev_duplicate00', 'x', 'b'.repeat(64));
  assert.deepEqual(outcome, { ok: false, httpStatus: 409, error: 'device_exists' });
});

test('fetchDeviceSelf returns the record including approval status', async () => {
  const outcome = await fetchDeviceSelf(base, KEY);
  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.equal(outcome.device.device_id, 'dev_selfreg0001');
    assert.equal(outcome.device.status, 'pending');
    assert.equal(outcome.device.revoked, false);
  }
  assert.equal(lastAuth, `Bearer ${KEY}`);
});

test('fetchDeviceSelf maps an unknown key to a 401 failure', async () => {
  const outcome = await fetchDeviceSelf(base, 'mvb_wrong');
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.httpStatus, 401);
});
