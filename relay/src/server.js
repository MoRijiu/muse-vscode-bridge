// muse-vscode-bridge relay: device registry, task inbox, tool-call routing.
// See docs/PROTOCOL.md for the wire contract and docs/DESIGN.md for the
// security model. The relay forwards tool calls and results; it never
// persists file contents and never logs tool arguments or credentials.

import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Store } from './store.js';
import { ADMIN_PAGE_HTML, LANDING_PAGE_HTML } from './adminConsole.js';

const CLAIM_STALE_MS = 10 * 60 * 1000;
const CALL_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_PROGRESS_CHUNK_CHARS = 8000;
const MAX_PROGRESS_CHARS = 200_000;
// Conversation history bounds (continuous conversations, v0.6.3):
// a task may carry the prior turns of its conversation — at most 20
// entries (10 user+assistant pairs), each text at most 4000 chars,
// the whole history at most 32 000 chars. The extension builds
// within the same bounds; the relay re-enforces them here so any
// client is held to them.
const MAX_HISTORY_ENTRIES = 20;
const MAX_HISTORY_TEXT_CHARS = 4_000;
const MAX_HISTORY_TOTAL_CHARS = 32_000;
const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
// 330s, sized for the Phase 2 write tools: a write call waits on the
// user approving a diff inside VS Code, and the extension's local
// confirmation window is 300s (writePlan CONFIRM_TIMEOUT_MS). The cap
// must exceed that window — otherwise the relay would answer
// tool_timeout while the user is still deciding, and an approval that
// lands afterwards would apply a write the caller believes failed.
// The relay still validates no tool names; routing stays generic.
const MAX_TOOL_TIMEOUT_MS = 330_000;

export function hashKey(key) {
  return createHash('sha256').update(key).digest('hex');
}

function newId(prefix) {
  return `${prefix}_${randomBytes(12).toString('base64url')}`;
}

function newDeviceKey() {
  return `mvb_${randomBytes(24).toString('base64url')}`;
}

/**
 * Sanitise a client-supplied conversation history into the bounded
 * stored form: only {role: 'user'|'assistant', text: string} entries
 * survive (malformed entries drop out, a non-array becomes []), each
 * text is truncated to MAX_HISTORY_TEXT_CHARS, only the newest
 * MAX_HISTORY_ENTRIES entries are kept, and the oldest entries are
 * dropped until the total fits MAX_HISTORY_TOTAL_CHARS (the newest
 * entry always survives — it is the most relevant context).
 */
function sanitizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const clean = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.role !== 'user' && entry.role !== 'assistant') continue;
    if (typeof entry.text !== 'string' || !entry.text) continue;
    clean.push({ role: entry.role, text: entry.text.slice(0, MAX_HISTORY_TEXT_CHARS) });
  }
  const capped = clean.slice(-MAX_HISTORY_ENTRIES);
  let total = capped.reduce((n, e) => n + e.text.length, 0);
  while (total > MAX_HISTORY_TOTAL_CHARS && capped.length > 1) {
    total -= capped[0].text.length;
    capped.shift();
  }
  return capped;
}

function tokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function publicDevice(d, online) {
  return {
    device_id: d.id,
    label: d.label,
    online: Boolean(online),
    created_at: d.createdAt,
    last_seen_at: d.lastSeenAt,
    revoked: d.revoked,
    // Combined lifecycle for display: revocation (terminal, via DELETE)
    // wins over the approval axis — a device is 'revoked', 'pending'
    // (self-registered, awaiting owner approval) or 'active'.
    status: d.revoked ? 'revoked' : d.status || 'active',
  };
}

// Client-generated device ids: 'dev_' plus at least 12 URL-safe chars.
// Key hashes are hex SHA-256 digests — the relay never sees raw device
// keys in the self-registration flow either.
const DEVICE_ID_RE = /^dev_[A-Za-z0-9_-]{12,}$/;
const KEY_HASH_RE = /^[0-9a-f]{64}$/;
const MAX_LABEL_CHARS = 200;

export function createRelay(config = {}) {
  const adminToken = config.adminToken || '';
  const museToken = config.museToken || '';
  if (!adminToken || !museToken) {
    throw new Error('relay requires adminToken and museToken');
  }
  const store = new Store(config.dbFile || null, { legacyJsonFile: config.dataFile || null });
  const connections = new Map(); // deviceId -> ws
  const pendingCalls = new Map(); // callId -> {resolve, timer}
  const callCache = new Map(); // callId -> {at, outcome}

  function sendJson(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(data);
  }

  function sendHtml(res, status, html) {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 1_000_000) {
          reject(new Error('body_too_large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('invalid_json'));
        }
      });
      req.on('error', reject);
    });
  }

  function bearer(req) {
    const h = req.headers.authorization || '';
    return h.startsWith('Bearer ') ? h.slice(7) : '';
  }

  function authAdmin(req) {
    return tokenEqual(bearer(req), adminToken);
  }

  function authMuse(req) {
    return tokenEqual(bearer(req), museToken);
  }

  function authDevice(req) {
    const key = bearer(req);
    if (!key) return null;
    return store.findDeviceByKeyHash(hashKey(key));
  }

  function recycleStaleClaims() {
    const now = Date.now();
    for (const t of store.listTasks()) {
      if (t.status === 'claimed' && t.claimed_at && now - Date.parse(t.claimed_at) > CLAIM_STALE_MS) {
        t.status = 'queued';
        t.claimed_at = null;
        t.updated_at = new Date().toISOString();
        store.updateTask(t);
      }
    }
  }

  function cacheOutcome(callId, outcome) {
    callCache.set(callId, { at: Date.now(), outcome });
    for (const [id, v] of callCache) {
      if (Date.now() - v.at > CALL_CACHE_TTL_MS) callCache.delete(id);
    }
  }

  async function handleToolCall(req, res) {
    if (!authMuse(req)) return sendJson(res, 403, { error: 'forbidden' });
    let body;
    try {
      body = await readBody(req);
    } catch {
      return sendJson(res, 400, { error: 'invalid_body' });
    }
    const { device_id, tool, args } = body || {};
    if (!device_id || !tool || typeof tool !== 'string') {
      return sendJson(res, 400, { error: 'invalid_body' });
    }
    const device = store.getDevice(device_id);
    if (!device || device.revoked || (device.status && device.status !== 'active')) {
      return sendJson(res, 404, { error: 'not_found' });
    }
    const callId = typeof body.call_id === 'string' && body.call_id ? body.call_id : newId('call');
    const cached = callCache.get(callId);
    if (cached) return sendJson(res, 200, cached.outcome);
    const ws = connections.get(device_id);
    if (!ws || ws.readyState !== ws.OPEN) {
      return sendJson(res, 503, { error: 'device_offline' });
    }
    const timeoutMs = Math.min(
      Math.max(Number(body.timeout_ms) || DEFAULT_TOOL_TIMEOUT_MS, 1000),
      MAX_TOOL_TIMEOUT_MS,
    );
    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingCalls.delete(callId);
        resolve({ status: 504, body: { error: 'tool_timeout' } });
      }, timeoutMs);
      pendingCalls.set(callId, {
        deviceId: device_id,
        resolve: (result) => {
          clearTimeout(timer);
          pendingCalls.delete(callId);
          resolve({ status: 200, body: { call_id: callId, ...result } });
        },
        fail: (status, error) => {
          clearTimeout(timer);
          pendingCalls.delete(callId);
          resolve({ status, body: { error } });
        },
      });
      try {
        ws.send(JSON.stringify({ type: 'tool_call', call_id: callId, tool, args: args || {} }));
      } catch {
        clearTimeout(timer);
        pendingCalls.delete(callId);
        resolve({ status: 502, body: { error: 'device_disconnected' } });
      }
    });
    if (outcome.status === 200) cacheOutcome(callId, outcome.body);
    return sendJson(res, outcome.status, outcome.body);
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://relay.local');
    const path = url.pathname;
    const method = req.method;

    if (method === 'GET' && path === '/health') {
      return sendJson(res, 200, { ok: true, devices_online: connections.size });
    }

    // Static operator pages. They contain no data themselves; every API
    // they call still requires the matching credential scope.
    if (method === 'GET' && path === '/') {
      return sendHtml(res, 200, LANDING_PAGE_HTML);
    }

    if (method === 'GET' && path === '/admin') {
      return sendHtml(res, 200, ADMIN_PAGE_HTML);
    }

    if (method === 'POST' && path === '/v1/devices') {
      if (!authAdmin(req)) return sendJson(res, 403, { error: 'forbidden' });
      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { error: 'invalid_body' });
      }
      const label = typeof body.label === 'string' && body.label ? body.label : 'unnamed device';
      const key = newDeviceKey();
      const device = {
        id: newId('dev'),
        label,
        keyHash: hashKey(key),
        createdAt: new Date().toISOString(),
        lastSeenAt: null,
        revoked: false,
        status: 'active',
      };
      store.addDevice(device);
      return sendJson(res, 201, { device_id: device.id, device_key: key, label });
    }

    // Device self-registration (public by design — see PROTOCOL.md):
    // the extension generates its own device id and key, and sends only
    // the key's SHA-256 hash. The device starts 'pending': it can learn
    // its own status (GET /v1/devices/me) but cannot submit tasks or
    // open the tool channel until the owner approves it.
    if (method === 'POST' && path === '/v1/devices/register') {
      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { error: 'invalid_body' });
      }
      const deviceId = body.device_id;
      const keyHash = body.key_hash;
      const label =
        typeof body.label === 'string' && body.label.trim()
          ? body.label.trim().slice(0, MAX_LABEL_CHARS)
          : 'unnamed device';
      if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId)) {
        return sendJson(res, 400, { error: 'invalid_device_id' });
      }
      if (typeof keyHash !== 'string' || !KEY_HASH_RE.test(keyHash)) {
        return sendJson(res, 400, { error: 'invalid_key_hash' });
      }
      if (store.getDevice(deviceId)) return sendJson(res, 409, { error: 'device_exists' });
      if (store.listDevices().some((d) => d.keyHash === keyHash)) {
        return sendJson(res, 409, { error: 'key_hash_exists' });
      }
      const device = {
        id: deviceId,
        label,
        keyHash,
        createdAt: new Date().toISOString(),
        lastSeenAt: null,
        revoked: false,
        status: 'pending',
      };
      store.addDevice(device);
      return sendJson(res, 201, { device_id: device.id, label, status: 'pending' });
    }

    // A device asking about itself (any non-revoked status — this is
    // how a pending extension learns it has been approved). Possession
    // of the key is the credential; the response is the public view.
    if (method === 'GET' && path === '/v1/devices/me') {
      const device = authDevice(req);
      if (!device) return sendJson(res, 401, { error: 'unauthorized' });
      return sendJson(res, 200, publicDevice(device, connections.has(device.id)));
    }

    const approveMatch = path.match(/^\/v1\/devices\/([^/]+)\/approve$/);
    if (method === 'POST' && approveMatch) {
      if (!authAdmin(req)) return sendJson(res, 403, { error: 'forbidden' });
      const id = decodeURIComponent(approveMatch[1]);
      const device = store.getDevice(id);
      if (!device) return sendJson(res, 404, { error: 'not_found' });
      if (device.revoked) return sendJson(res, 409, { error: 'conflict' });
      store.setDeviceStatus(id, 'active');
      return sendJson(res, 200, publicDevice(store.getDevice(id), connections.has(id)));
    }

    if (method === 'GET' && path === '/v1/devices') {
      if (!authAdmin(req) && !authMuse(req)) return sendJson(res, 403, { error: 'forbidden' });
      const list = store.listDevices().map((d) => publicDevice(d, connections.has(d.id)));
      return sendJson(res, 200, { devices: list });
    }

    const deviceMatch = path.match(/^\/v1\/devices\/([^/]+)$/);
    if (method === 'DELETE' && deviceMatch) {
      if (!authAdmin(req)) return sendJson(res, 403, { error: 'forbidden' });
      const id = decodeURIComponent(deviceMatch[1]);
      if (!store.revokeDevice(id)) return sendJson(res, 404, { error: 'not_found' });
      const ws = connections.get(id);
      if (ws) ws.close(4001, 'device revoked');
      return sendJson(res, 200, { revoked: true, device_id: id });
    }

    if (method === 'POST' && path === '/v1/tasks') {
      const device = authDevice(req);
      if (!device) return sendJson(res, 401, { error: 'unauthorized' });
      if (device.status !== 'active') return sendJson(res, 403, { error: 'device_pending' });
      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { error: 'invalid_body' });
      }
      if (typeof body.instruction !== 'string' || !body.instruction.trim()) {
        return sendJson(res, 400, { error: 'invalid_body' });
      }
      const now = new Date().toISOString();
      const task = {
        id: newId('task'),
        device_id: device.id,
        instruction: body.instruction,
        context: body.context && typeof body.context === 'object' ? body.context : null,
        history: sanitizeHistory(body.history),
        status: 'queued',
        created_at: now,
        claimed_at: null,
        seen_at: null,
        progress: '',
        progress_chunks: [],
        result: null,
        updated_at: now,
      };
      store.addTask(task);
      store.touchDevice(device.id);
      return sendJson(res, 201, task);
    }

    if (method === 'GET' && path === '/v1/tasks') {
      // Task listing, two scopes (see PROTOCOL.md):
      // - admin token: every task, newest first, for the operator
      //   console. ?limit= caps the result (default 50, max 200).
      // - device key: only that device's own tasks, newest first,
      //   for the extension's task-history panel.
      // Any other credential is rejected.
      if (authAdmin(req)) {
        recycleStaleClaims();
        const parsed = Number.parseInt(url.searchParams.get('limit') || '', 10);
        const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 200) : 50;
        const tasks = store
          .listTasks()
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
          .slice(0, limit);
        return sendJson(res, 200, { tasks });
      }
      const device = authDevice(req);
      if (device && device.status === 'active') {
        const tasks = store
          .listTasks()
          .filter((t) => t.device_id === device.id)
          .sort((a, b) => b.created_at.localeCompare(a.created_at));
        return sendJson(res, 200, { tasks });
      }
      return sendJson(res, 403, { error: 'forbidden' });
    }

    if (method === 'GET' && path === '/v1/inbox') {
      if (!authMuse(req)) return sendJson(res, 403, { error: 'forbidden' });
      recycleStaleClaims();
      const tasks = store
        .listTasks()
        .filter((t) => t.status === 'queued')
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      return sendJson(res, 200, { tasks });
    }

    const claimMatch = path.match(/^\/v1\/tasks\/([^/]+)\/claim$/);
    if (method === 'POST' && claimMatch) {
      if (!authMuse(req)) return sendJson(res, 403, { error: 'forbidden' });
      recycleStaleClaims();
      const task = store.getTask(decodeURIComponent(claimMatch[1]));
      if (!task) return sendJson(res, 404, { error: 'not_found' });
      if (task.status !== 'queued') return sendJson(res, 409, { error: 'conflict' });
      task.status = 'claimed';
      task.claimed_at = new Date().toISOString();
      task.updated_at = task.claimed_at;
      store.updateTask(task);
      return sendJson(res, 200, task);
    }

    // Seen acknowledgement: the Muse-side watcher marks a queued
    // task the moment it spots it in the inbox — long before the
    // woken agent boots and claims it — so the extension can light
    // its "working" indicator within one poll cycle instead of
    // after the agent's cold start. Idempotent and deliberately
    // forgiving: a task that already moved on (claimed/done) is
    // returned unchanged rather than treated as an error, because
    // the watcher's ack races the agent's claim by design.
    const seenMatch = path.match(/^\/v1\/tasks\/([^/]+)\/seen$/);
    if (method === 'POST' && seenMatch) {
      if (!authMuse(req)) return sendJson(res, 403, { error: 'forbidden' });
      const task = store.getTask(decodeURIComponent(seenMatch[1]));
      if (!task) return sendJson(res, 404, { error: 'not_found' });
      if (task.status === 'queued' && !task.seen_at) {
        task.seen_at = new Date().toISOString();
        task.updated_at = task.seen_at;
        store.updateTask(task);
      }
      return sendJson(res, 200, task);
    }

    const progressMatch = path.match(/^\/v1\/tasks\/([^/]+)\/progress$/);
    if (method === 'POST' && progressMatch) {
      if (!authMuse(req)) return sendJson(res, 403, { error: 'forbidden' });
      const task = store.getTask(decodeURIComponent(progressMatch[1]));
      if (!task) return sendJson(res, 404, { error: 'not_found' });
      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { error: 'invalid_body' });
      }
      if (
        typeof body.text !== 'string' ||
        body.text.length === 0 ||
        body.text.length > MAX_PROGRESS_CHUNK_CHARS
      ) {
        return sendJson(res, 400, { error: 'invalid_body' });
      }
      if (task.status !== 'claimed') return sendJson(res, 409, { error: 'conflict' });
      const updated = store.appendProgress(task.id, body.text, MAX_PROGRESS_CHARS);
      if (!updated) {
        // The atomic append was rejected: either the task left the
        // claimed state concurrently, or the total cap is reached.
        const current = store.getTask(task.id);
        if (current && current.status !== 'claimed') {
          return sendJson(res, 409, { error: 'conflict' });
        }
        return sendJson(res, 400, { error: 'progress_limit' });
      }
      return sendJson(res, 200, updated);
    }

    const resultMatch = path.match(/^\/v1\/tasks\/([^/]+)\/result$/);
    if (method === 'POST' && resultMatch) {
      if (!authMuse(req)) return sendJson(res, 403, { error: 'forbidden' });
      const task = store.getTask(decodeURIComponent(resultMatch[1]));
      if (!task) return sendJson(res, 404, { error: 'not_found' });
      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { error: 'invalid_body' });
      }
      if (body.status !== 'done' && body.status !== 'failed') {
        return sendJson(res, 400, { error: 'invalid_body' });
      }
      const now = new Date().toISOString();
      task.status = body.status;
      task.result = { status: body.status, summary: String(body.summary || ''), at: now };
      task.updated_at = now;
      store.updateTask(task);
      return sendJson(res, 200, task);
    }

    const taskMatch = path.match(/^\/v1\/tasks\/([^/]+)$/);
    if (method === 'GET' && taskMatch) {
      const task = store.getTask(decodeURIComponent(taskMatch[1]));
      if (!task) return sendJson(res, 404, { error: 'not_found' });
      if (authMuse(req)) return sendJson(res, 200, task);
      const device = authDevice(req);
      if (device && device.status === 'active' && device.id === task.device_id) {
        return sendJson(res, 200, task);
      }
      return sendJson(res, 403, { error: 'forbidden' });
    }

    if (method === 'POST' && path === '/v1/tools/call') {
      return handleToolCall(req, res);
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  const httpServer = createServer((req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://relay.local');
    if (url.pathname !== '/v1/device/connect') {
      socket.destroy();
      return;
    }
    const device = authDevice(req);
    if (!device) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (device.status !== 'active') {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.__deviceId = device.id;
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    const deviceId = ws.__deviceId;
    const old = connections.get(deviceId);
    if (old && old !== ws) old.close(4000, 'replaced by new connection');
    connections.set(deviceId, ws);
    store.touchDevice(deviceId);
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.send(JSON.stringify({ type: 'hello', device_id: deviceId, server_time: new Date().toISOString() }));
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (msg.type === 'tool_result' && typeof msg.call_id === 'string') {
        const pending = pendingCalls.get(msg.call_id);
        if (pending) {
          pending.resolve(
            msg.ok
              ? { ok: true, result: msg.result ?? null }
              : { ok: false, error: String(msg.error || 'tool_error') },
          );
        }
      }
    });
    const cleanup = () => {
      if (connections.get(deviceId) === ws) connections.delete(deviceId);
      for (const pending of [...pendingCalls.values()]) {
        if (pending.deviceId === deviceId) pending.fail(502, 'device_disconnected');
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30_000);
  heartbeat.unref?.();

  return {
    httpServer,
    store,
    connections,
    listen(port, host) {
      return new Promise((resolve) => {
        httpServer.listen(port, host, () => resolve(httpServer.address()));
      });
    },
    close() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      return new Promise((resolve) =>
        httpServer.close(() => {
          store.close();
          resolve();
        }),
      );
    },
  };
}
