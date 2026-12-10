// Pure view logic for the sidebar panel: HTML escaping, task-list data
// preparation, and the static webview document. Kept free of the vscode
// API so it can be unit-tested under plain node (see test/panelView.test.ts).
//
// Security rules baked in here:
// - The document carries a strict CSP: scripts run only with the
//   per-load nonce, no inline event handlers anywhere.
// - The webview script renders every dynamic string through textContent,
//   never innerHTML. The few strings the host interpolates into the
//   document itself go through escapeHtml.

export interface TaskItem {
  id: string;
  instruction: string;
  status: string;
  summary: string;
  createdAt: string;
}

const INSTRUCTION_PREVIEW_CAP = 200;
const TASK_LIST_CAP = 50;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

/**
 * Normalise raw relay tasks into render-ready items: newest first,
 * instruction previews capped, result summary lifted out. Unknown or
 * malformed entries are dropped rather than rendered.
 */
export function prepareTaskItems(tasks: unknown, cap: number = TASK_LIST_CAP): TaskItem[] {
  if (!Array.isArray(tasks)) return [];
  const items: TaskItem[] = [];
  for (const raw of tasks) {
    if (!raw || typeof raw !== 'object') continue;
    const t = raw as Record<string, unknown>;
    const id = asString(t.id);
    if (!id) continue;
    const result =
      t.result && typeof t.result === 'object' ? (t.result as Record<string, unknown>) : {};
    let instruction = asString(t.instruction);
    if (instruction.length > INSTRUCTION_PREVIEW_CAP) {
      instruction = `${instruction.slice(0, INSTRUCTION_PREVIEW_CAP)}…`;
    }
    items.push({
      id,
      instruction,
      status: asString(t.status) || 'unknown',
      summary: asString(result.summary),
      createdAt: asString(t.created_at),
    });
  }
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return items.slice(0, Math.max(0, cap));
}

/** Human label for a connection state, shared by host and webview. */
export function connStateLabel(state: string): string {
  switch (state) {
    case 'connected':
      return 'Connected';
    case 'connecting':
      return 'Connecting…';
    case 'not-configured':
      return 'Not configured';
    default:
      return 'Offline';
  }
}

export function buildPanelHtml(nonce: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 10px 12px; margin: 0; }
  .status { display: flex; align-items: center; gap: 6px; font-weight: 600; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-disabledForeground); flex: none; }
  .dot.connected { background: var(--vscode-testing-iconPassed, #3fb27f); }
  .dot.connecting { background: var(--vscode-editorWarning-foreground, #cca700); }
  .meta { color: var(--vscode-descriptionForeground); font-size: 0.9em; margin: 2px 0 0 14px; word-break: break-all; }
  h2 { font-size: 0.95em; text-transform: uppercase; letter-spacing: 0.04em; color: var(--vscode-descriptionForeground); margin: 16px 0 6px; display: flex; justify-content: space-between; align-items: center; }
  textarea { width: 100%; box-sizing: border-box; min-height: 64px; resize: vertical; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px; padding: 6px; font-family: inherit; font-size: inherit; }
  textarea:focus { outline: 1px solid var(--vscode-focusBorder); }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 4px; padding: 5px 12px; cursor: pointer; font-size: inherit; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button:disabled { opacity: 0.5; cursor: default; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); padding: 2px 8px; font-size: 0.9em; }
  .composer-actions { margin-top: 6px; display: flex; align-items: center; gap: 8px; }
  .hint { color: var(--vscode-descriptionForeground); font-size: 0.85em; }
  .error { color: var(--vscode-errorForeground); margin-top: 6px; white-space: pre-wrap; }
  ul.tasks { list-style: none; margin: 0; padding: 0; }
  li.task { border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25)); padding: 7px 0; }
  .task-head { display: flex; justify-content: space-between; gap: 8px; }
  .badge { font-size: 0.8em; text-transform: uppercase; letter-spacing: 0.03em; color: var(--vscode-descriptionForeground); flex: none; }
  .badge.done { color: var(--vscode-testing-iconPassed, #3fb27f); }
  .badge.failed { color: var(--vscode-errorForeground); }
  .instruction { white-space: pre-wrap; word-break: break-word; }
  .summary { color: var(--vscode-descriptionForeground); white-space: pre-wrap; word-break: break-word; margin-top: 3px; }
  .time { color: var(--vscode-descriptionForeground); font-size: 0.85em; }
  .empty { color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div class="status"><span class="dot" id="dot"></span><span id="statusText">…</span></div>
  <div class="meta" id="deviceLine"></div>
  <div class="meta" id="relayLine"></div>

  <h2>New task</h2>
  <textarea id="instruction" placeholder="What should Muse do in this workspace?"></textarea>
  <div class="composer-actions">
    <button id="send">Send to Muse</button>
    <span class="hint">Active file &amp; selection are attached, like the command.</span>
  </div>
  <div class="error" id="error"></div>

  <h2>Tasks <button class="secondary" id="refresh">Refresh</button></h2>
  <div class="empty" id="tasksError"></div>
  <ul class="tasks" id="tasks"></ul>
  <div class="empty" id="tasksEmpty">No tasks yet.</div>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const dot = document.getElementById('dot');
  const statusText = document.getElementById('statusText');
  const deviceLine = document.getElementById('deviceLine');
  const relayLine = document.getElementById('relayLine');
  const textarea = document.getElementById('instruction');
  const sendBtn = document.getElementById('send');
  const errorBox = document.getElementById('error');
  const tasksList = document.getElementById('tasks');
  const tasksEmpty = document.getElementById('tasksEmpty');
  const tasksError = document.getElementById('tasksError');
  let configured = false;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function render(state) {
    configured = !!state.configured;
    dot.className = 'dot' + (state.connState === 'connected' ? ' connected' : state.connState === 'connecting' ? ' connecting' : '');
    statusText.textContent = state.connLabel;
    deviceLine.textContent = state.deviceId ? 'Device: ' + state.deviceId : 'No device configured';
    relayLine.textContent = state.relayUrl || '';
    sendBtn.disabled = !configured;

    tasksList.textContent = '';
    const tasks = state.tasks || [];
    tasksEmpty.style.display = tasks.length ? 'none' : '';
    tasksError.textContent = state.tasksError ? 'Could not load task history.' : '';
    for (const t of tasks) {
      const li = el('li', 'task');
      const head = el('div', 'task-head');
      head.appendChild(el('span', 'badge ' + t.status, t.status));
      let when = t.createdAt;
      try { when = new Date(t.createdAt).toLocaleString(); } catch (e) { /* keep raw */ }
      head.appendChild(el('span', 'time', when));
      li.appendChild(head);
      li.appendChild(el('div', 'instruction', t.instruction));
      if (t.summary) li.appendChild(el('div', 'summary', t.summary));
      tasksList.appendChild(li);
    }
  }

  sendBtn.addEventListener('click', () => {
    const instruction = textarea.value.trim();
    if (!instruction) { errorBox.textContent = 'Instruction is required'; return; }
    errorBox.textContent = '';
    sendBtn.disabled = true;
    vscode.postMessage({ type: 'send', instruction });
  });
  textarea.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') sendBtn.click();
  });
  document.getElementById('refresh').addEventListener('click', () => {
    vscode.postMessage({ type: 'refresh' });
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'state') render(msg);
    else if (msg.type === 'sent') { textarea.value = ''; sendBtn.disabled = !configured; }
    else if (msg.type === 'sendError') { errorBox.textContent = msg.error; sendBtn.disabled = !configured; }
  });

  vscode.postMessage({ type: 'refresh' });
</script>
</body>
</html>`;
}
