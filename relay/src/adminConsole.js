// Self-contained admin console pages served by the relay.
//
// Both pages are static strings: no external assets, no build step, and no
// data baked in. The console page talks to the relay's own HTTP API with
// the operator (admin) token, which the page keeps only in sessionStorage
// and sends as a Bearer header — it never appears in a URL and is never
// logged. All device/task data is rendered with textContent, so labels and
// instructions (user content) cannot inject markup.

export const ADMIN_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Muse Bridge Relay Admin Console</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #17181c; color: #e6e7ea; }
  header { display: flex; align-items: center; gap: 12px; padding: 14px 20px;
           background: #1f2126; border-bottom: 1px solid #30333b; }
  header h1 { font-size: 16px; margin: 0; font-weight: 600; }
  header .spacer { flex: 1; }
  main { padding: 20px; max-width: 1100px; margin: 0 auto; }
  h2 { font-size: 14px; text-transform: uppercase; letter-spacing: .06em;
       color: #9aa0ab; margin: 26px 0 10px; }
  table { width: 100%; border-collapse: collapse; background: #1f2126;
          border: 1px solid #30333b; border-radius: 8px; overflow: hidden; }
  th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid #2a2d34;
           vertical-align: top; }
  th { color: #9aa0ab; font-weight: 600; font-size: 12px; text-transform: uppercase;
       letter-spacing: .05em; }
  tr:last-child td { border-bottom: none; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; }
  .on { background: #14532d; color: #bbf7d0; }
  .off { background: #3a3d45; color: #c6c9d1; }
  .pend { background: #554407; color: #fde68a; }
  .chip { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px;
          background: #3a3d45; color: #e6e7ea; }
  .chip-queued { background: #554407; color: #fde68a; }
  .chip-claimed { background: #1e3a5f; color: #bfdbfe; }
  .chip-done { background: #14532d; color: #bbf7d0; }
  .chip-failed { background: #5f1e1e; color: #fecaca; }
  .revoked { color: #f87171; }
  button { background: #2c2f36; color: #e6e7ea; border: 1px solid #454a55;
           border-radius: 6px; padding: 5px 12px; cursor: pointer; font-size: 13px; }
  button:hover { background: #363a43; }
  button.danger { border-color: #7f2d2d; color: #fca5a5; }
  button.danger:hover { background: #451f1f; }
  input[type="password"] { background: #121317; color: #e6e7ea; border: 1px solid #454a55;
           border-radius: 6px; padding: 8px 10px; width: 340px; max-width: 80vw; }
  label.chk { display: inline-flex; align-items: center; gap: 6px; color: #9aa0ab; }
  .card { background: #1f2126; border: 1px solid #30333b; border-radius: 8px; padding: 20px; }
  .err { color: #f87171; min-height: 1.2em; }
  .muted { color: #9aa0ab; }
  .hidden { display: none; }
  td.instr { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  td.summary { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
</head>
<body>
<header>
  <h1>Muse Bridge — Relay Admin Console</h1>
  <span class="spacer"></span>
  <span id="updated" class="muted"></span>
  <label class="chk hidden" id="pauseWrap"><input type="checkbox" id="pause"> Pause auto-refresh</label>
  <button id="refreshBtn" class="hidden">Refresh</button>
  <button id="logoutBtn" class="hidden">Log out</button>
</header>
<main>
  <div id="loginView" class="card hidden">
    <p>Enter the relay admin token (<span class="mono">BRIDGE_ADMIN_TOKEN</span>).
       It is kept only in this tab's session storage.</p>
    <form id="loginForm">
      <input type="password" id="tokenInput" placeholder="Admin token" autocomplete="off">
      <button type="submit">Log in</button>
    </form>
    <p class="err" id="loginErr"></p>
  </div>
  <div id="consoleView" class="hidden">
    <p class="err" id="loadErr"></p>
    <h2>Devices</h2>
    <table>
      <thead><tr><th>Label</th><th>Device ID</th><th>Status</th><th>Last seen</th><th>Created</th><th></th></tr></thead>
      <tbody id="devicesBody"></tbody>
    </table>
    <h2>Tasks (latest 50)</h2>
    <table>
      <thead><tr><th>ID</th><th>Device</th><th>Instruction</th><th>Status</th><th>Created</th><th>Updated</th><th>Result</th></tr></thead>
      <tbody id="tasksBody"></tbody>
    </table>
  </div>
</main>
<script>
(function () {
  var KEY = 'mvb_admin_token';
  var timer = null;

  function $(id) { return document.getElementById(id); }
  function token() { return sessionStorage.getItem(KEY) || ''; }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function fmt(t) { return t ? t.replace('T', ' ').slice(0, 19) + 'Z' : '—'; }
  function trunc(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; }

  function api(path, opts) {
    var o = opts || {};
    o.headers = { authorization: 'Bearer ' + token() };
    return fetch(path, o).then(function (r) {
      if (r.status === 401 || r.status === 403) throw new Error('auth');
      if (!r.ok) throw new Error('http_' + r.status);
      return r.json();
    });
  }

  function renderDevices(devices) {
    var body = $('devicesBody');
    body.textContent = '';
    if (!devices.length) {
      var tr = el('tr'); var td = el('td', 'muted', 'No devices yet');
      td.colSpan = 6; tr.appendChild(td); body.appendChild(tr); return;
    }
    devices.forEach(function (d) {
      var tr = el('tr');
      tr.appendChild(el('td', null, d.label));
      tr.appendChild(el('td', 'mono', d.device_id));
      var status = el('td');
      status.appendChild(el('span', 'badge ' + (d.online ? 'on' : 'off'), d.online ? 'online' : 'offline'));
      if (d.revoked) status.appendChild(el('span', 'revoked', ' revoked'));
      else if (d.status === 'pending') status.appendChild(el('span', 'badge pend', 'pending'));
      tr.appendChild(status);
      tr.appendChild(el('td', null, fmt(d.last_seen_at)));
      tr.appendChild(el('td', null, fmt(d.created_at)));
      var action = el('td');
      if (!d.revoked && d.status === 'pending') {
        var approveBtn = el('button', null, 'Approve');
        approveBtn.addEventListener('click', function () { approve(d); });
        action.appendChild(approveBtn);
        action.appendChild(document.createTextNode(' '));
        var deleteBtn = el('button', 'danger', 'Delete');
        deleteBtn.addEventListener('click', function () { removeDevice(d); });
        action.appendChild(deleteBtn);
      } else if (!d.revoked) {
        var btn = el('button', 'danger', 'Revoke');
        btn.addEventListener('click', function () { revoke(d); });
        action.appendChild(btn);
      }
      tr.appendChild(action);
      body.appendChild(tr);
    });
  }

  function renderTasks(tasks) {
    var body = $('tasksBody');
    body.textContent = '';
    if (!tasks.length) {
      var tr = el('tr'); var td = el('td', 'muted', 'No tasks yet');
      td.colSpan = 7; tr.appendChild(td); body.appendChild(tr); return;
    }
    tasks.forEach(function (t) {
      var tr = el('tr');
      tr.appendChild(el('td', 'mono', trunc(t.id, 14)));
      tr.appendChild(el('td', 'mono', trunc(t.device_id, 14)));
      var instr = el('td', 'instr', trunc(t.instruction, 80));
      instr.setAttribute('title', String(t.instruction || ''));
      tr.appendChild(instr);
      var st = el('td');
      st.appendChild(el('span', 'chip chip-' + t.status, t.status));
      tr.appendChild(st);
      tr.appendChild(el('td', null, fmt(t.created_at)));
      tr.appendChild(el('td', null, fmt(t.updated_at)));
      var summary = el('td', 'summary', t.result ? trunc(t.result.summary, 60) : '');
      if (t.result) summary.setAttribute('title', String(t.result.summary || ''));
      tr.appendChild(summary);
      body.appendChild(tr);
    });
  }

  function revoke(d) {
    if (!confirm('Revoke device "' + d.label + '" (' + d.device_id + ')? It will no longer be able to connect.')) return;
    api('/v1/devices/' + encodeURIComponent(d.device_id), { method: 'DELETE' })
      .then(load)
      .catch(function (e) { $('loadErr').textContent = 'Revoke failed: ' + e.message; });
  }

  function approve(d) {
    if (!confirm('Approve device "' + d.label + '" (' + d.device_id + ')? It will be able to connect and send tasks. Only approve devices you recognise.')) return;
    api('/v1/devices/' + encodeURIComponent(d.device_id) + '/approve', { method: 'POST' })
      .then(load)
      .catch(function (e) { $('loadErr').textContent = 'Approve failed: ' + e.message; });
  }

  function removeDevice(d) {
    if (!confirm('Delete device "' + d.label + '" (' + d.device_id + ')? This rejects the registration; the device will never be able to connect with this key.')) return;
    api('/v1/devices/' + encodeURIComponent(d.device_id), { method: 'DELETE' })
      .then(load)
      .catch(function (e) { $('loadErr').textContent = 'Delete failed: ' + e.message; });
  }

  function load() {
    return Promise.all([api('/v1/devices'), api('/v1/tasks?limit=50')]).then(function (rs) {
      $('loadErr').textContent = '';
      renderDevices(rs[0].devices || []);
      renderTasks(rs[1].tasks || []);
      $('updated').textContent = 'Updated ' + new Date().toLocaleTimeString();
    });
  }

  function showConsole() {
    $('loginView').classList.add('hidden');
    $('consoleView').classList.remove('hidden');
    $('logoutBtn').classList.remove('hidden');
    $('refreshBtn').classList.remove('hidden');
    $('pauseWrap').classList.remove('hidden');
    load().catch(function (e) {
      if (e.message === 'auth') { logout(); $('loginErr').textContent = 'Invalid admin token.'; }
      else $('loadErr').textContent = 'Load failed: ' + e.message;
    });
    if (timer) clearInterval(timer);
    timer = setInterval(function () { if (!$('pause').checked) load().catch(function () {}); }, 10000);
  }

  function logout() {
    sessionStorage.removeItem(KEY);
    if (timer) { clearInterval(timer); timer = null; }
    location.reload();
  }

  $('loginForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    sessionStorage.setItem(KEY, $('tokenInput').value.trim());
    showConsole();
  });
  $('logoutBtn').addEventListener('click', logout);
  $('refreshBtn').addEventListener('click', function () { load().catch(function () {}); });

  if (token()) showConsole(); else $('loginView').classList.remove('hidden');
})();
</script>
</body>
</html>
`;

export const LANDING_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Muse Bridge Relay</title>
<style>
  body { margin: 0; font: 14px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #17181c; color: #e6e7ea; display: flex; min-height: 100vh;
         align-items: center; justify-content: center; }
  .card { background: #1f2126; border: 1px solid #30333b; border-radius: 8px;
          padding: 28px 32px; text-align: center; }
  a { color: #7dd3fc; }
</style>
</head>
<body>
  <div class="card">
    <h1>Muse Bridge Relay</h1>
    <p>The relay is running. Operators: open the <a href="/admin">admin console</a>.</p>
  </div>
</body>
</html>
`;
