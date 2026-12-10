// Muse Bridge for VS Code — extension entry point.
//
// Connects this VS Code window to a muse-vscode-bridge relay the user
// controls, answers tool calls from their Muse (PROTOCOL.md) —
// read-only tools directly, write tools only through the local
// confirmation in writeTools.ts — and lets the user send tasks to
// Muse from the editor.
//
// The device key lives only in VS Code SecretStorage. It is never
// written to settings, never logged, and never shown after entry.

import * as vscode from 'vscode';
import * as path from 'node:path';
import { hostname } from 'node:os';
import WebSocket from 'ws';
import { dispatchTool } from './tools';
import { createWriteHost, registerWriteDiffProvider } from './writeTools';
import type { WriteHost } from './writeOps';
import { resolveWorkspacePath } from './pathGuard';
import { fetchDeviceSelf, getTask, listOwnTasks, registerDevice, submitTask } from './relayClient';
import { defaultDeviceLabel, generateIdentity, hashDeviceKey } from './identity';
import { resolveRelayUrl } from './panelView';
import { PanelProvider } from './panel';

const DEVICE_KEY_SECRET = 'museBridge.deviceKey';
const DEVICE_ID_SECRET = 'museBridge.deviceId';
const TASK_POLL_INTERVAL_MS = 5_000;
const TASK_POLL_MAX_ROUNDS = 120; // ~10 minutes
const SELECTION_CONTEXT_CAP = 4_000;

interface BridgeConfig {
  relayUrl: string;
  deviceId: string;
  mode: string;
}

type ConnState = 'not-configured' | 'connecting' | 'connected' | 'offline' | 'pending';

let output: vscode.OutputChannel;
let statusBar: vscode.StatusBarItem;
let ws: WebSocket | undefined;
let state: ConnState = 'offline';
let manualDisconnect = false;
let reconnectTimer: NodeJS.Timeout | undefined;
let reconnectDelayMs = 1_000;
let secrets: vscode.SecretStorage;
let panel: PanelProvider | undefined;
/** Host for the Phase 2 write tools (gate + local confirmation +
 *  workspace.fs). Created in activate(); the setting is read fresh on
 *  every call, so toggling museBridge.allowWrites needs no reload. */
let writeHost: WriteHost | undefined;
/** Device id of a self-generated identity (kept in SecretStorage next
 *  to the key). The museBridge.deviceId setting, when set, wins — it
 *  belongs to the legacy admin-provisioned flow. */
let identityDeviceId = '';
/** Last known relay-side device status: 'pending' | 'active' | ''. */
let deviceStatus = '';
let pendingTimer: NodeJS.Timeout | undefined;

function log(line: string): void {
  output.appendLine(`[${new Date().toISOString()}] ${line}`);
}

/**
 * Surface feedback in the sidebar panel as an inline notice — the
 * panel is the extension's UI, so nothing is shown as a VS Code toast
 * notification. Pass `reveal` when the triggering action was invoked
 * from elsewhere (e.g. the command palette) and the panel may not be
 * open yet, so the notice is actually seen.
 */
function notifyPanel(text: string, tone: 'info' | 'error' = 'info', reveal = false): void {
  panel?.showNotice(text, tone);
  if (reveal) panel?.reveal();
}

function readConfig(): BridgeConfig {
  const cfg = vscode.workspace.getConfiguration('museBridge');
  return {
    // The museBridge.relayUrl setting is the source of truth; the pure
    // resolver normalises it (default when empty/invalid, no trailing
    // slashes) so every consumer sees the same base URL.
    relayUrl: resolveRelayUrl(cfg.get<string>('relayUrl')),
    deviceId: (cfg.get<string>('deviceId') ?? '').trim(),
    mode: cfg.get<string>('mode') ?? 'read-only',
  };
}

async function getDeviceKey(): Promise<string | undefined> {
  const key = await secrets.get(DEVICE_KEY_SECRET);
  return key && key.trim() ? key : undefined;
}

async function getStoredDeviceId(): Promise<string> {
  const id = await secrets.get(DEVICE_ID_SECRET);
  return id && id.trim() ? id.trim() : '';
}

function setStatus(next: ConnState, detail?: string): void {
  state = next;
  const labels: Record<ConnState, string> = {
    'not-configured': '$(warning) Muse Bridge: not configured',
    connecting: '$(sync~spin) Muse Bridge: connecting…',
    connected: '$(plug) Muse Bridge: connected',
    offline: '$(debug-disconnect) Muse Bridge: offline',
    pending: '$(clock) Muse Bridge: waiting for approval',
  };
  statusBar.text = labels[next];
  statusBar.tooltip = detail ?? `Muse Bridge relay connection: ${next}`;
  statusBar.show();
  void panel?.refresh();
}

/** Short, content-light summary of tool args for the audit log. */
function summarizeArgs(args: unknown): string {
  try {
    const s = JSON.stringify(args ?? {});
    return s.length > 200 ? `${s.slice(0, 200)}…` : s;
  } catch {
    return '(unserialisable args)';
  }
}

async function ensureConfigured(interactive: boolean): Promise<{ cfg: BridgeConfig; deviceKey: string } | undefined> {
  const base = readConfig();
  let deviceKey = await getDeviceKey();
  const storedId = await getStoredDeviceId();
  if (storedId) identityDeviceId = storedId;
  let deviceId = base.deviceId || storedId;
  if (base.relayUrl && deviceId && deviceKey) {
    return { cfg: { ...base, deviceId }, deviceKey };
  }
  if (!interactive) return undefined;

  const settings = vscode.workspace.getConfiguration('museBridge');
  // The relayUrl setting (with its default) is the source of truth, so
  // there is nothing to prompt for in the normal path. Only when the
  // setting holds a non-empty but invalid value do we offer the
  // input-box convenience — and it writes back to the same setting.
  const rawUrl = (settings.get<string>('relayUrl') ?? '').trim();
  const rawUrlUsable = (() => {
    try {
      const u = new URL(rawUrl);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  })();
  if (rawUrl && !rawUrlUsable) {
    const url = await vscode.window.showInputBox({
      title: 'Muse Bridge: relay URL',
      prompt: 'The museBridge.relayUrl setting is not a valid URL — enter the base URL of your relay',
      validateInput: (v) => (/^https?:\/\/.+/.test(v.trim()) ? undefined : 'Enter an http(s) URL'),
      ignoreFocusOut: true,
    });
    if (!url) return undefined;
    await settings.update('relayUrl', url.trim().replace(/\/+$/, ''), vscode.ConfigurationTarget.Global);
  }

  if (!deviceId && !deviceKey) {
    // No identity anywhere: offer the two pairing paths. The default
    // is self-registration — this machine generates its own identity
    // and the relay owner approves it (see registerNewIdentity). The
    // alternative is the legacy flow for admin-provisioned devices.
    type PairChoice = vscode.QuickPickItem & { action: 'generate' | 'paste' };
    const pick = await vscode.window.showQuickPick<PairChoice>(
      [
        {
          label: 'Generate a new device identity (recommended)',
          detail: 'This VS Code creates its own device id and key, registers with the relay, and waits for the owner to approve it.',
          action: 'generate',
        },
        {
          label: 'Enter an existing device key',
          detail: 'For devices provisioned by the relay admin (device id + key issued out-of-band).',
          action: 'paste',
        },
      ],
      { placeHolder: 'How should this VS Code pair with the relay?', ignoreFocusOut: true },
    );
    if (!pick) return undefined;
    if (pick.action === 'generate') {
      await registerNewIdentity(readConfig().relayUrl);
      return undefined; // registered — pending approval, not connectable yet
    }
    // 'paste' falls through to the id/key prompts below.
  }
  if (!deviceId) {
    const id = await vscode.window.showInputBox({
      title: 'Muse Bridge: device id',
      prompt: 'Device id issued by the relay when this device was created',
      validateInput: (v) => (v.trim() ? undefined : 'Device id is required'),
      ignoreFocusOut: true,
    });
    if (!id) return undefined;
    await settings.update('deviceId', id.trim(), vscode.ConfigurationTarget.Global);
    deviceId = id.trim();
  }
  if (!deviceKey) {
    const key = await vscode.window.showInputBox({
      title: 'Muse Bridge: device key',
      prompt: 'Device key shown once by the relay at device creation (stored in SecretStorage)',
      password: true,
      validateInput: (v) => (v.trim() ? undefined : 'Device key is required'),
      ignoreFocusOut: true,
    });
    if (!key) return undefined;
    await secrets.store(DEVICE_KEY_SECRET, key.trim());
    deviceKey = await getDeviceKey();
  }
  const cfg = readConfig();
  if (!cfg.relayUrl || !deviceId || !deviceKey) return undefined;
  return { cfg: { ...cfg, deviceId }, deviceKey };
}

/**
 * Self-registration pairing: generate this machine's device identity,
 * keep id + key in SecretStorage, and register only the key's SHA-256
 * hash with the relay. The device starts 'pending' there;
 * pollDeviceStatus watches for the owner's approval and connects as
 * soon as it lands.
 */
async function registerNewIdentity(relayUrl: string): Promise<void> {
  const identity = generateIdentity();
  const label = await vscode.window.showInputBox({
    title: 'Muse Bridge: name this device',
    prompt: 'Label shown in the relay admin console so the owner recognises this machine',
    value: defaultDeviceLabel(hostname()),
    validateInput: (v) => (v.trim() ? undefined : 'Label is required'),
    ignoreFocusOut: true,
  });
  if (!label) return;
  const outcome = await registerDevice(
    relayUrl,
    identity.deviceId,
    label.trim(),
    hashDeviceKey(identity.deviceKey),
  );
  if (!outcome.ok) {
    const where =
      outcome.httpStatus !== undefined
        ? ` (${outcome.httpStatus}: ${outcome.error})`
        : ` (${outcome.error})`;
    notifyPanel(`Muse Bridge: registration failed${where}`, 'error', true);
    log(`device registration failed${where}`);
    return;
  }
  await secrets.store(DEVICE_ID_SECRET, identity.deviceId);
  await secrets.store(DEVICE_KEY_SECRET, identity.deviceKey);
  identityDeviceId = identity.deviceId;
  deviceStatus = 'pending';
  setStatus('pending', `Device ${identity.deviceId} registered — waiting for approval`);
  log(`registered device ${identity.deviceId} with relay ${relayUrl}; waiting for approval`);
  notifyPanel(
    `Device ${identity.deviceId} is registered and waiting for approval. ` +
      'The relay owner can approve it in the admin console (or ask Muse to approve it); ' +
      'this VS Code connects automatically once approved.',
    'info',
    true,
  );
  startPendingPoll();
}

function startPendingPoll(): void {
  if (pendingTimer) return;
  pendingTimer = setInterval(() => void pollDeviceStatus(), TASK_POLL_INTERVAL_MS);
}

function stopPendingPoll(): void {
  if (pendingTimer) {
    clearInterval(pendingTimer);
    pendingTimer = undefined;
  }
}

/** While a self-registered device is pending, poll its relay-side
 *  status until the owner approves it (then connect) or the relay
 *  forgets the key entirely (device deleted — stop and say so). */
async function pollDeviceStatus(): Promise<void> {
  const deviceKey = await getDeviceKey();
  if (!deviceKey) {
    stopPendingPoll();
    return;
  }
  const outcome = await fetchDeviceSelf(readConfig().relayUrl, deviceKey);
  if (!outcome.ok) {
    if (outcome.httpStatus === 401) {
      stopPendingPoll();
      deviceStatus = '';
      setStatus(
        'not-configured',
        'The relay does not recognise this device key — it may have been deleted. Run "Muse Bridge: Reset Device Identity" to pair again.',
      );
      log('pending poll: relay rejected the device key (401); the device appears deleted');
    }
    return; // transient failures keep polling
  }
  deviceStatus = outcome.device.status;
  identityDeviceId = outcome.device.device_id || identityDeviceId;
  if (outcome.device.status === 'active') {
    stopPendingPoll();
    log(`device ${outcome.device.device_id} approved — connecting`);
    void connect();
  }
}

/**
 * Forget the stored device identity so this machine can pair again
 * from scratch. Only the local SecretStorage entries are cleared; the
 * relay-side record is the owner's to delete in the admin console.
 */
async function resetIdentity(): Promise<void> {
  const answer = await vscode.window.showWarningMessage(
    'Reset this device identity? The device id and key stored in SecretStorage will be deleted, ' +
      'and this VS Code will pair again from scratch. The relay-side device record is not touched.',
    { modal: true },
    'Reset identity',
  );
  if (answer !== 'Reset identity') return;
  disconnect();
  await secrets.delete(DEVICE_ID_SECRET);
  await secrets.delete(DEVICE_KEY_SECRET);
  identityDeviceId = '';
  deviceStatus = '';
  setStatus('not-configured');
  log('device identity reset by user');
  notifyPanel(
    'Device identity reset. Run "Muse Bridge: Connect / Reconnect" to pair again.',
    'info',
    true,
  );
}

function wsUrlFor(relayUrl: string): string {
  return `${relayUrl.replace(/^http/, 'ws')}/v1/device/connect`;
}

function scheduleReconnect(): void {
  if (manualDisconnect || reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30_000);
  log(`reconnecting in ${delay}ms`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void connect();
  }, delay);
}

async function connect(): Promise<void> {
  manualDisconnect = false;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const ensured = await ensureConfigured(false);
  if (!ensured) {
    setStatus('not-configured', 'Set museBridge.relayUrl / museBridge.deviceId and a device key first (run "Muse Bridge: Connect / Reconnect").');
    return;
  }
  const { cfg, deviceKey } = ensured;
  // A self-registered device must be approved before the relay accepts
  // its WebSocket; check first so a pending device waits (and polls)
  // instead of spinning on rejected upgrades. Older relays without
  // the endpoint answer 404 — fall through to the plain connect then.
  const self = await fetchDeviceSelf(cfg.relayUrl, deviceKey);
  if (self.ok) {
    deviceStatus = self.device.status;
    identityDeviceId = self.device.device_id || identityDeviceId;
    if (self.device.status === 'pending') {
      setStatus('pending', `Device ${cfg.deviceId} is registered — waiting for approval`);
      startPendingPoll();
      return;
    }
  } else if (self.httpStatus === 401) {
    setStatus(
      'not-configured',
      'The relay does not recognise this device key. Run "Muse Bridge: Reset Device Identity" to pair again.',
    );
    log('connect aborted: relay rejected the device key (401)');
    return;
  }
  setStatus('connecting', `Connecting to ${cfg.relayUrl}`);
  log(`connecting to relay ${cfg.relayUrl} as device ${cfg.deviceId} (mode: ${cfg.mode})`);
  const socket = new WebSocket(wsUrlFor(cfg.relayUrl), {
    headers: { Authorization: `Bearer ${deviceKey}` },
  });
  ws = socket;

  socket.on('open', () => {
    reconnectDelayMs = 1_000;
    setStatus('connected', `Connected to ${cfg.relayUrl}`);
    log('connected to relay');
  });
  socket.on('message', (data: WebSocket.RawData) => {
    void handleMessage(socket, data.toString());
  });
  socket.on('error', (err: Error) => {
    log(`websocket error: ${err.message}`);
  });
  socket.on('close', (code: number) => {
    if (ws === socket) ws = undefined;
    log(`disconnected from relay (code ${code})`);
    if (!manualDisconnect) {
      setStatus('offline', 'Disconnected; will retry automatically');
      scheduleReconnect();
    } else {
      setStatus('offline', 'Disconnected manually');
    }
  });
}

async function handleMessage(socket: WebSocket, raw: string): Promise<void> {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    log('received non-JSON message from relay; ignored');
    return;
  }
  if (msg.type === 'hello') {
    log(`relay hello (device ${String(msg.device_id)})`);
    return;
  }
  if (msg.type === 'ping') {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'pong' }));
    return;
  }
  if (msg.type === 'tool_call') {
    const callId = String(msg.call_id ?? '');
    const tool = String(msg.tool ?? '');
    const args = (msg.args ?? {}) as Record<string, unknown>;
    log(`tool_call ${tool} call_id=${callId} args=${summarizeArgs(args)}`);
    try {
      const result = await dispatchTool(tool, args, writeHost);
      log(`tool_result ${tool} call_id=${callId} ok`);
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'tool_result', call_id: callId, ok: true, result }));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`tool_result ${tool} call_id=${callId} error: ${message}`);
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'tool_result', call_id: callId, ok: false, error: message }));
      }
    }
    return;
  }
  log(`received unknown message type: ${String(msg.type)}`);
}

function disconnect(): void {
  manualDisconnect = true;
  stopPendingPoll();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  if (ws) {
    ws.close();
    ws = undefined;
  }
  setStatus('offline', 'Disconnected manually');
  log('disconnected manually');
}

/** Active-file / selection context attached to every submitted task. */
function buildTaskContext(): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.uri.scheme === 'file') {
    const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    try {
      context.active_file = resolveWorkspacePath(roots, editor.document.uri.fsPath).relativePath;
    } catch {
      context.active_file = editor.document.uri.fsPath;
    }
    if (!editor.selection.isEmpty) {
      context.selection = editor.document.getText(editor.selection).slice(0, SELECTION_CONTEXT_CAP);
    }
  }
  return context;
}

/** Poll a submitted task and report its outcome in the panel (shared
 *  by command + panel). The finished task itself lands in the panel's
 *  conversation on refresh; the notice covers command-sent tasks whose
 *  outcome the user would otherwise have to go looking for. */
async function watchTaskResult(cfg: BridgeConfig, deviceKey: string, taskId: string): Promise<void> {
  for (let round = 0; round < TASK_POLL_MAX_ROUNDS; round++) {
    await new Promise((r) => setTimeout(r, TASK_POLL_INTERVAL_MS));
    const task = await getTask(cfg.relayUrl, deviceKey, taskId);
    if (!task) continue;
    const status = String(task.status ?? '');
    if (status === 'done' || status === 'failed') {
      const summary = String(task.result?.summary ?? '');
      log(`task ${taskId} ${status}: ${summary}`);
      if (status === 'done') {
        notifyPanel(`Muse finished your task: ${summary}`);
      } else {
        notifyPanel(`Muse could not finish your task: ${summary}`, 'error');
      }
      void panel?.refresh();
      return;
    }
  }
  log(`task ${taskId}: still pending after polling window`);
  notifyPanel('Task is still pending — its result will appear in this panel when Muse finishes.');
}

/**
 * The one task-submission path, used by the command and the sidebar
 * panel alike. Returns the relay outcome so each surface can present
 * failures in its own way.
 */
async function submitAndWatch(
  cfg: BridgeConfig,
  deviceKey: string,
  instruction: string,
): Promise<{ ok: true; taskId: string } | { ok: false; httpStatus?: number; error: string }> {
  // Defence in depth: no caller may turn an empty instruction into a
  // task (the panel composer and the input box already refuse, but
  // this is the one path every submission funnels through).
  if (!instruction.trim()) return { ok: false, error: 'Instruction is required' };
  const outcome = await submitTask(cfg.relayUrl, deviceKey, instruction, buildTaskContext());
  if (!outcome.ok) return outcome;
  log(`task submitted: ${outcome.taskId}`);
  // No "task sent" toast: the queued task appears in the panel's
  // conversation right away.
  void panel?.refresh();
  void watchTaskResult(cfg, deviceKey, outcome.taskId);
  return { ok: true, taskId: outcome.taskId };
}

async function sendTask(): Promise<void> {
  const ensured = await ensureConfigured(true);
  if (!ensured) {
    setStatus('not-configured');
    return;
  }
  const { cfg, deviceKey } = ensured;
  const instruction = await vscode.window.showInputBox({
    title: 'Send task to Muse',
    prompt: 'What should Muse do in this workspace?',
    validateInput: (v) => (v.trim() ? undefined : 'Instruction is required'),
    ignoreFocusOut: true,
  });
  if (!instruction || !instruction.trim()) return;

  const outcome = await submitAndWatch(cfg, deviceKey, instruction);
  if (!outcome.ok) {
    if (outcome.httpStatus !== undefined) {
      notifyPanel(`Relay rejected the task (${outcome.httpStatus}: ${outcome.error})`, 'error', true);
      log(`task submit failed: ${outcome.httpStatus} ${outcome.error}`);
    } else {
      notifyPanel(`Could not reach the relay (${outcome.error})`, 'error', true);
    }
  }
}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Muse Bridge');
  secrets = context.secrets;
  writeHost = createWriteHost();
  context.subscriptions.push(registerWriteDiffProvider(), {
    dispose: () => {
      writeHost = undefined;
    },
  });
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  statusBar.command = 'museBridge.connect';
  context.subscriptions.push(output, statusBar);

  panel = new PanelProvider({
    getSnapshot: () => {
      const cfg = readConfig();
      const editor = vscode.window.activeTextEditor;
      const deviceId = cfg.deviceId || identityDeviceId;
      return {
        connState: state,
        configured: Boolean(cfg.relayUrl && deviceId),
        deviceId,
        relayUrl: cfg.relayUrl,
        deviceStatus,
        activeFile:
          editor && editor.document.uri.scheme === 'file'
            ? path.basename(editor.document.uri.fsPath)
            : '',
      };
    },
    toggleConnection: () => {
      if (state === 'connected' || state === 'connecting') disconnect();
      else void vscode.commands.executeCommand('museBridge.connect');
    },
    openSettings: () => {
      void vscode.commands.executeCommand(
        'workbench.action.openSettings',
        '@ext:morijiu.muse-vscode-bridge',
      );
    },
    sendInstruction: async (instruction) => {
      const ensured = await ensureConfigured(true);
      if (!ensured) {
        return {
          ok: false,
          error: 'Muse Bridge is not configured yet — run "Muse Bridge: Connect / Reconnect" first to finish pairing.',
        };
      }
      const outcome = await submitAndWatch(ensured.cfg, ensured.deviceKey, instruction);
      if (outcome.ok) return { ok: true };
      return {
        ok: false,
        error:
          outcome.httpStatus !== undefined
            ? `Relay rejected the task (${outcome.httpStatus}: ${outcome.error})`
            : `Could not reach the relay (${outcome.error})`,
      };
    },
    listTasks: async () => {
      // A pending device has no tasks to list (the relay would 403);
      // answer locally so the panel shows the approval notice instead
      // of a load error.
      if (deviceStatus === 'pending') return [];
      const ensured = await ensureConfigured(false);
      if (!ensured) return undefined;
      return listOwnTasks(ensured.cfg.relayUrl, ensured.deviceKey);
    },
  });
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(PanelProvider.viewId, panel),
    { dispose: () => { panel = undefined; } },
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('museBridge.sendTask', () => void sendTask()),
    vscode.commands.registerCommand('museBridge.connect', async () => {
      const ensured = await ensureConfigured(true);
      if (ensured) void connect();
      // A just-registered device is pending approval, not unconfigured.
      else if (deviceStatus !== 'pending') setStatus('not-configured');
    }),
    vscode.commands.registerCommand('museBridge.disconnect', () => disconnect()),
    vscode.commands.registerCommand('museBridge.resetIdentity', () => void resetIdentity()),
    vscode.commands.registerCommand('museBridge.showLog', () => output.show()),
    vscode.window.onDidChangeActiveTextEditor(() => void panel?.refresh()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('museBridge.relayUrl') || e.affectsConfiguration('museBridge.deviceId')) {
        // Drop the current connection cleanly; connect() then picks up
        // the new setting values (and the panel snapshot re-reads them,
        // so the header shows the relay now in effect).
        log('configuration changed — reconnecting with the new settings');
        disconnect();
        void connect();
        void panel?.refresh();
      }
    }),
  );

  const cfg = readConfig();
  const writes = vscode.workspace.getConfiguration('museBridge').get<boolean>('allowWrites') ?? false;
  log(
    `Muse Bridge activated (mode: ${cfg.mode}; write tools ${writes ? 'enabled — every write needs local confirmation' : 'disabled (museBridge.allowWrites is off)'})`,
  );
  void (async () => {
    const key = await getDeviceKey();
    const storedId = await getStoredDeviceId();
    if (storedId) identityDeviceId = storedId;
    if (cfg.relayUrl && (cfg.deviceId || storedId) && key) void connect();
    else setStatus('not-configured');
  })();
}

export function deactivate(): void {
  disconnect();
}
