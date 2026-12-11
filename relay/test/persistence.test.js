// Persistence tests for the SQLite store: restart durability, the
// one-time JSON -> SQLite migration, and claim atomicity.
// Run: npm test   (node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, hashKey } from '../src/server.js';

const ADMIN = 'admin-token-for-tests';
const MUSE = 'muse-token-for-tests';

async function startRelay(config) {
  const relay = createRelay({ adminToken: ADMIN, museToken: MUSE, ...config });
  const addr = await relay.listen(0, '127.0.0.1');
  return { relay, base: `http://127.0.0.1:${addr.port}` };
}

async function api(base, method, path, { token, body } = {}) {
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

test('devices and tasks survive a relay restart on the same DB file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-sqlite-'));
  const dbFile = join(dir, 'relay.db');

  let deviceKey;
  let taskId;
  {
    const { relay, base } = await startRelay({ dbFile });
    const created = await api(base, 'POST', '/v1/devices', {
      token: ADMIN,
      body: { label: 'durable laptop' },
    });
    assert.equal(created.status, 201);
    deviceKey = created.data.device_key;

    const task = await api(base, 'POST', '/v1/tasks', {
      token: deviceKey,
      body: { instruction: 'persist me', context: { file: 'src/x.ts' } },
    });
    assert.equal(task.status, 201);
    taskId = task.data.id;
    await relay.close();
  }
  assert.ok(existsSync(dbFile));

  {
    const { relay, base } = await startRelay({ dbFile });
    const devices = await api(base, 'GET', '/v1/devices', { token: ADMIN });
    assert.equal(devices.data.devices.length, 1);
    assert.equal(devices.data.devices[0].label, 'durable laptop');

    // The pre-restart device key still authenticates (hash was stored).
    const fetched = await api(base, 'GET', `/v1/tasks/${taskId}`, { token: deviceKey });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.data.instruction, 'persist me');
    assert.deepEqual(fetched.data.context, { file: 'src/x.ts' });

    const inbox = await api(base, 'GET', '/v1/inbox', { token: MUSE });
    assert.equal(inbox.data.tasks.length, 1);
    await relay.close();
  }
});

test('legacy JSON is imported once, renamed aside, and never re-imported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-migrate-'));
  const dataFile = join(dir, 'relay.json');
  const dbFile = join(dir, 'relay.db'); // derived exactly like index.js does
  const plainKey = 'mvb_legacy-test-key';
  const legacy = {
    devices: [
      {
        id: 'dev_legacy1',
        label: 'legacy laptop',
        keyHash: hashKey(plainKey),
        createdAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: null,
        revoked: false,
      },
    ],
    tasks: [
      {
        id: 'task_legacy1',
        device_id: 'dev_legacy1',
        instruction: 'from the json era',
        context: null,
        status: 'done',
        created_at: '2026-01-01T00:01:00.000Z',
        claimed_at: '2026-01-01T00:02:00.000Z',
        result: { status: 'done', summary: 'old result', at: '2026-01-01T00:03:00.000Z' },
        updated_at: '2026-01-01T00:03:00.000Z',
      },
    ],
  };
  writeFileSync(dataFile, JSON.stringify(legacy));

  {
    const { relay, base } = await startRelay({ dataFile, dbFile });
    const devices = await api(base, 'GET', '/v1/devices', { token: ADMIN });
    assert.equal(devices.data.devices.length, 1);
    assert.equal(devices.data.devices[0].device_id, 'dev_legacy1');

    const fetched = await api(base, 'GET', '/v1/tasks/task_legacy1', { token: plainKey });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.data.result.summary, 'old result');
    await relay.close();
  }

  // The JSON file was renamed aside, not deleted, contents intact.
  assert.ok(!existsSync(dataFile));
  const bak = `${dataFile}.migrated.bak`;
  assert.ok(existsSync(bak));
  assert.equal(JSON.parse(readFileSync(bak, 'utf8')).devices[0].id, 'dev_legacy1');
  assert.ok(existsSync(dbFile));

  {
    // Restart: nothing to import (source is gone), data still singular.
    const { relay, base } = await startRelay({ dataFile, dbFile });
    const devices = await api(base, 'GET', '/v1/devices', { token: ADMIN });
    assert.equal(devices.data.devices.length, 1);
    const tasks = await api(base, 'GET', '/v1/tasks', { token: ADMIN });
    assert.equal(tasks.data.tasks.length, 1);
    await relay.close();
  }
});

test('progress persists across restart and the total cap is enforced', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-progress-'));
  const dbFile = join(dir, 'relay.db');
  let deviceKey;
  let taskId;
  {
    const { relay, base } = await startRelay({ dbFile });
    const created = await api(base, 'POST', '/v1/devices', {
      token: ADMIN,
      body: { label: 'streamer' },
    });
    deviceKey = created.data.device_key;
    const task = await api(base, 'POST', '/v1/tasks', {
      token: deviceKey,
      body: { instruction: 'fill the progress buffer' },
    });
    taskId = task.data.id;
    const claim = await api(base, 'POST', `/v1/tasks/${taskId}/claim`, { token: MUSE });
    assert.equal(claim.status, 200);

    // Land exactly on the 200k total cap: the first chunk is 8000
    // chars; each later chunk is 7998 chars plus the 2-char "\n\n"
    // paragraph separator the relay inserts at the join. The cap
    // applies to the final stored text, separators included.
    for (let i = 0; i < 25; i++) {
      const chunk = await api(base, 'POST', `/v1/tasks/${taskId}/progress`, {
        token: MUSE,
        body: { text: 'x'.repeat(i === 0 ? 8000 : 7998) },
      });
      assert.equal(chunk.status, 200);
    }
    const overCap = await api(base, 'POST', `/v1/tasks/${taskId}/progress`, {
      token: MUSE,
      body: { text: 'one too many' },
    });
    assert.equal(overCap.status, 400);
    assert.equal(overCap.data.error, 'progress_limit');
    await relay.close();
  }
  {
    const { relay, base } = await startRelay({ dbFile });
    const fetched = await api(base, 'GET', `/v1/tasks/${taskId}`, { token: MUSE });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.data.progress.length, 200_000);
    assert.equal(fetched.data.progress_chunks.length, 25, 'the delivery list persists too');
    assert.equal(
      fetched.data.progress_chunks.join('\n\n'),
      fetched.data.progress,
      'chunks join back into exactly the stored progress text',
    );
    await relay.close();
  }
});

test('databases from before chunk tracking fall back to one chunk per task', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-chunks-migrate-'));
  const dbFile = join(dir, 'relay.db');
  const old = new DatabaseSync(dbFile);
  old.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      instruction TEXT NOT NULL,
      context TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      claimed_at TEXT,
      progress TEXT NOT NULL DEFAULT '',
      result TEXT,
      updated_at TEXT NOT NULL
    );
    INSERT INTO tasks (id, device_id, instruction, context, status, created_at, claimed_at, progress, result, updated_at)
    VALUES ('task_old', 'dev_old', 'streamed before chunks existed', NULL, 'claimed',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', 'old body', NULL, '2026-01-01T00:01:00.000Z');
  `);
  old.close();

  const { relay, base } = await startRelay({ dbFile });
  const fetched = await api(base, 'GET', '/v1/tasks/task_old', { token: MUSE });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.data.progress, 'old body');
  assert.equal(fetched.data.seen_at, null, 'pre-seen databases migrate: seen_at reads as null');
  assert.deepEqual(
    fetched.data.progress_chunks,
    ['old body'],
    'no stored list: one fallback chunk holding the whole text',
  );

  // The next append builds on the fallback chunk instead of losing it.
  const posted = await api(base, 'POST', '/v1/tasks/task_old/progress', {
    token: MUSE,
    body: { text: 'new section' },
  });
  assert.equal(posted.status, 200);
  assert.equal(posted.data.progress, 'old body\n\nnew section');
  assert.deepEqual(posted.data.progress_chunks, ['old body', 'new section']);
  await relay.close();
});

test('databases from before progress streaming gain the column on open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-progress-migrate-'));
  const dbFile = join(dir, 'relay.db');
  const old = new DatabaseSync(dbFile);
  old.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      instruction TEXT NOT NULL,
      context TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      claimed_at TEXT,
      result TEXT,
      updated_at TEXT NOT NULL
    );
    INSERT INTO tasks (id, device_id, instruction, context, status, created_at, claimed_at, result, updated_at)
    VALUES ('task_old', 'dev_old', 'written before progress existed', NULL, 'claimed',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', NULL, '2026-01-01T00:01:00.000Z');
  `);
  old.close();

  const { relay, base } = await startRelay({ dbFile });
  const fetched = await api(base, 'GET', '/v1/tasks/task_old', { token: MUSE });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.data.progress, '');

  const posted = await api(base, 'POST', '/v1/tasks/task_old/progress', {
    token: MUSE,
    body: { text: 'now it streams' },
  });
  assert.equal(posted.status, 200);
  assert.equal(posted.data.progress, 'now it streams');
  await relay.close();
});

test('databases from before self-registration gain the status column, devices active', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-status-migrate-'));
  const dbFile = join(dir, 'relay.db');
  const old = new DatabaseSync(dbFile);
  old.exec(`
    CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT,
      revoked INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO devices (id, label, key_hash, created_at, last_seen_at, revoked)
    VALUES ('dev_oldtimer', 'old laptop', '${hashKey('mvb_old-timer-key')}', '2026-01-01T00:00:00.000Z', NULL, 0);
  `);
  old.close();

  const { relay, base } = await startRelay({ dbFile });
  const devices = await api(base, 'GET', '/v1/devices', { token: ADMIN });
  assert.equal(devices.data.devices.length, 1);
  assert.equal(devices.data.devices[0].device_id, 'dev_oldtimer');
  // Pre-existing devices were admin-created: they come up active,
  // never pending.
  assert.equal(devices.data.devices[0].status, 'active');

  const me = await api(base, 'GET', '/v1/devices/me', { token: 'mvb_old-timer-key' });
  assert.equal(me.status, 200);
  assert.equal(me.data.status, 'active');

  // And a self-registration against the migrated database lands pending.
  const reg = await api(base, 'POST', '/v1/devices/register', {
    body: {
      device_id: 'dev_newcomer_0001',
      label: 'newcomer',
      key_hash: hashKey('mvb_newcomer-key'),
    },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.status, 'pending');
  await relay.close();
});

test('concurrent claims: exactly one wins, the other conflicts', async () => {
  const { relay, base } = await startRelay({});
  const created = await api(base, 'POST', '/v1/devices', { token: ADMIN, body: { label: 'racer' } });
  const task = await api(base, 'POST', '/v1/tasks', {
    token: created.data.device_key,
    body: { instruction: 'claim me once' },
  });
  const taskId = task.data.id;

  const [a, b] = await Promise.all([
    api(base, 'POST', `/v1/tasks/${taskId}/claim`, { token: MUSE }),
    api(base, 'POST', `/v1/tasks/${taskId}/claim`, { token: MUSE }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);

  const fetched = await api(base, 'GET', `/v1/tasks/${taskId}`, { token: MUSE });
  assert.equal(fetched.data.status, 'claimed');
  assert.ok(fetched.data.claimed_at);
  await relay.close();
});

test('task history survives a relay restart on the same DB file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-history-'));
  const dbFile = join(dir, 'relay.db');
  const history = [
    { role: 'user', text: 'before the restart' },
    { role: 'assistant', text: 'still here after it' },
  ];

  let deviceKey;
  let taskId;
  {
    const { relay, base } = await startRelay({ dbFile });
    const created = await api(base, 'POST', '/v1/devices', {
      token: ADMIN,
      body: { label: 'history laptop' },
    });
    assert.equal(created.status, 201);
    deviceKey = created.data.device_key;

    const task = await api(base, 'POST', '/v1/tasks', {
      token: deviceKey,
      body: { instruction: 'continue this', history },
    });
    assert.equal(task.status, 201);
    assert.deepEqual(task.data.history, history);
    taskId = task.data.id;
    await relay.close();
  }

  {
    const { relay, base } = await startRelay({ dbFile });
    const fetched = await api(base, 'GET', `/v1/tasks/${taskId}`, { token: deviceKey });
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.data.history, history, 'the stored history round-trips the restart');
    const inbox = await api(base, 'GET', '/v1/inbox', { token: MUSE });
    assert.deepEqual(inbox.data.tasks[0].history, history);
    await relay.close();
  }
});

test('a pre-history database gains the column in place and reports empty histories', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-pre-history-'));
  const dbFile = join(dir, 'relay.db');
  // Build a tasks table in the pre-0.6.3 shape (no history column).
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE devices (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, key_hash TEXT NOT NULL,
      created_at TEXT NOT NULL, last_seen_at TEXT, revoked INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, device_id TEXT NOT NULL, instruction TEXT NOT NULL,
      context TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, claimed_at TEXT,
      progress TEXT NOT NULL DEFAULT '', progress_chunks TEXT, result TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  const plainKey = 'mvb_pre-history-key';
  db.prepare(
    'INSERT INTO devices (id, label, key_hash, created_at) VALUES (?, ?, ?, ?)',
  ).run('dev_oldtimer001', 'old timer', hashKey(plainKey), '2026-01-01T00:00:00.000Z');
  db.prepare(
    `INSERT INTO tasks (id, device_id, instruction, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('task_oldtimer1', 'dev_oldtimer001', 'from before history', 'queued', '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z');
  db.close();

  const { relay, base } = await startRelay({ dbFile });
  const fetched = await api(base, 'GET', '/v1/tasks/task_oldtimer1', { token: plainKey });
  assert.equal(fetched.status, 200);
  assert.deepEqual(fetched.data.history, [], 'old rows report an empty history, never an error');
  await relay.close();
});
