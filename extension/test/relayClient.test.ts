// Unit tests for src/relayClient.ts against a stub HTTP relay.
//   npm test   (compiles src + tests, then node --test)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getTask, listOwnTasks, submitTask } from '../src/relayClient';

const KEY = 'mvb_test_key';
let server: http.Server;
let base: string;
let lastAuth: string | undefined;

before(async () => {
  server = http.createServer((req, res) => {
    lastAuth = req.headers.authorization;
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && req.url === '/v1/tasks') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw) as { instruction?: string };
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
