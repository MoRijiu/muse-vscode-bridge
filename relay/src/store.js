// Device/task store backed by SQLite (Node's built-in node:sqlite —
// no external dependencies). In-memory when no database file is given.
// Only key *hashes* are ever stored - never plaintext device keys,
// never file contents.
//
// Persistence is configured in index.js:
//   BRIDGE_DB_FILE    SQLite database path.
//   BRIDGE_DATA_FILE  legacy JSON data file. When set (and BRIDGE_DB_FILE
//                     is not), the database is created next to it as
//                     relay.db and the JSON contents are imported once,
//                     on first boot; the JSON file is then renamed to
//                     <name>.migrated.bak and never touched again.

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

function deviceFromRow(row) {
  return {
    id: row.id,
    label: row.label,
    keyHash: row.key_hash,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revoked: Boolean(row.revoked),
    // Approval lifecycle for self-registered devices: 'pending' until
    // the owner approves, then 'active'. Admin-created devices and all
    // rows from before this column existed are 'active'. Revocation
    // stays a separate terminal flag (set by DELETE) so the two axes
    // never get conflated.
    status: row.status ?? 'active',
  };
}

function taskFromRow(row) {
  return {
    id: row.id,
    device_id: row.device_id,
    instruction: row.instruction,
    context: row.context === null ? null : JSON.parse(row.context),
    status: row.status,
    created_at: row.created_at,
    claimed_at: row.claimed_at,
    progress: row.progress ?? '',
    result: row.result === null ? null : JSON.parse(row.result),
    updated_at: row.updated_at,
  };
}

export class Store {
  constructor(dbFile = null, { legacyJsonFile = null } = {}) {
    this.file = dbFile;
    if (dbFile) mkdirSync(dirname(dbFile), { recursive: true });
    this.db = new DatabaseSync(dbFile || ':memory:');
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        key_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active'
      );
      CREATE INDEX IF NOT EXISTS idx_devices_key_hash ON devices (key_hash);
      CREATE TABLE IF NOT EXISTS tasks (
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
    `);
    // Databases created before progress streaming have no progress
    // column; add it in place. Guarded so fresh and already-migrated
    // databases are untouched.
    const taskColumns = this.db.prepare('PRAGMA table_info(tasks)').all();
    if (!taskColumns.some((c) => c.name === 'progress')) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN progress TEXT NOT NULL DEFAULT ''");
    }
    // Databases created before device self-registration have no status
    // column; add it in place. Existing devices were all created by the
    // admin, so they default to 'active' — only devices that register
    // themselves afterwards start out 'pending'.
    const deviceColumns = this.db.prepare('PRAGMA table_info(devices)').all();
    if (!deviceColumns.some((c) => c.name === 'status')) {
      this.db.exec("ALTER TABLE devices ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    }
    this.closed = false;
    this.migrateFromJson(legacyJsonFile);
  }

  // Run fn inside a single write transaction. Single-statement writes
  // below are atomic on their own; this is for multi-row imports.
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // One-time import from the legacy JSON data file. Only runs when the
  // database is still empty; after a successful import the JSON file is
  // renamed aside, so restarts never re-import (idempotent).
  migrateFromJson(legacyJsonFile) {
    if (!legacyJsonFile || !existsSync(legacyJsonFile)) return;
    const counts = this.db
      .prepare('SELECT (SELECT COUNT(*) FROM devices) AS d, (SELECT COUNT(*) FROM tasks) AS t')
      .get();
    if (counts.d > 0 || counts.t > 0) return;
    const raw = JSON.parse(readFileSync(legacyJsonFile, 'utf8'));
    this.tx(() => {
      for (const d of raw.devices || []) this.insertDevice(d);
      for (const t of raw.tasks || []) this.insertTask(t);
    });
    renameSync(legacyJsonFile, `${legacyJsonFile}.migrated.bak`);
  }

  insertDevice(d) {
    this.db
      .prepare(
        'INSERT INTO devices (id, label, key_hash, created_at, last_seen_at, revoked, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        d.id,
        d.label,
        d.keyHash,
        d.createdAt,
        d.lastSeenAt ?? null,
        d.revoked ? 1 : 0,
        d.status ?? 'active',
      );
  }

  insertTask(t) {
    this.db
      .prepare(
        `INSERT INTO tasks (id, device_id, instruction, context, status, created_at, claimed_at, progress, result, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.id,
        t.device_id,
        t.instruction,
        t.context == null ? null : JSON.stringify(t.context),
        t.status,
        t.created_at,
        t.claimed_at ?? null,
        t.progress ?? '',
        t.result == null ? null : JSON.stringify(t.result),
        t.updated_at,
      );
  }

  addDevice(device) {
    this.insertDevice(device);
  }

  getDevice(id) {
    const row = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    return row ? deviceFromRow(row) : null;
  }

  findDeviceByKeyHash(keyHash) {
    const row = this.db
      .prepare('SELECT * FROM devices WHERE key_hash = ? AND revoked = 0 ORDER BY rowid LIMIT 1')
      .get(keyHash);
    return row ? deviceFromRow(row) : null;
  }

  revokeDevice(id) {
    const { changes } = this.db.prepare('UPDATE devices SET revoked = 1 WHERE id = ?').run(id);
    return changes > 0;
  }

  setDeviceStatus(id, status) {
    const { changes } = this.db
      .prepare('UPDATE devices SET status = ? WHERE id = ?')
      .run(status, id);
    return changes > 0;
  }

  touchDevice(id) {
    this.db
      .prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }

  listDevices() {
    return this.db.prepare('SELECT * FROM devices ORDER BY rowid').all().map(deviceFromRow);
  }

  addTask(task) {
    this.insertTask(task);
  }

  getTask(id) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return row ? taskFromRow(row) : null;
  }

  updateTask(task) {
    this.db
      .prepare(
        `UPDATE tasks SET device_id = ?, instruction = ?, context = ?, status = ?,
         claimed_at = ?, progress = ?, result = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        task.device_id,
        task.instruction,
        task.context == null ? null : JSON.stringify(task.context),
        task.status,
        task.claimed_at ?? null,
        task.progress ?? '',
        task.result == null ? null : JSON.stringify(task.result),
        task.updated_at,
        task.id,
      );
  }

  // Append one progress chunk to a claimed task. Chunks are sections:
  // when the task already has progress, the junction is normalised to
  // exactly one paragraph break ("\n\n") — trailing newlines of the
  // stored text and leading newlines of the chunk are trimmed first,
  // so sections never run together into a wall of text and never gain
  // doubled blank lines. A chunk that is only newlines is a no-op and
  // returns the task unchanged. The total-size guard applies to the
  // final stored text. Returns the updated task, or null when the
  // guard rejected the write (task not claimed any more, or the total
  // progress cap would be exceeded) — the caller re-reads the task to
  // tell the two apart. The read and the write are both synchronous
  // (node:sqlite), so no other request can interleave between them.
  appendProgress(id, chunk, maxTotalChars) {
    const task = this.getTask(id);
    if (!task || task.status !== 'claimed') return null;
    let next;
    if (!task.progress) {
      next = chunk;
    } else {
      const tail = chunk.replace(/^[\r\n]+/, '');
      if (tail === '') return task;
      const head = task.progress.replace(/[\r\n]+$/, '');
      next = head === '' ? tail : `${head}\n\n${tail}`;
    }
    const { changes } = this.db
      .prepare(
        `UPDATE tasks SET progress = ?, updated_at = ?
         WHERE id = ? AND status = 'claimed' AND length(?) <= ?`,
      )
      .run(next, new Date().toISOString(), id, next, maxTotalChars);
    return changes > 0 ? this.getTask(id) : null;
  }

  listTasks() {
    return this.db.prepare('SELECT * FROM tasks ORDER BY rowid').all().map(taskFromRow);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
