// Muse Bridge for VS Code — extension entry point.
//
// Connects this VS Code window to a muse-vscode-bridge relay the user
// controls, answers tool calls from their Muse (PROTOCOL.md) —
// read tools directly, write tools through the owner's approval mode
// (an in-panel confirmation card in 'ask' mode, immediate apply in
// 'auto' mode; see writeOps.ts / writeUi.ts) — and lets the user
// send tasks to Muse from the editor, each carrying the current
// conversation's history (history.ts) so the dialogue is continuous.
//
// The device key lives only in VS Code SecretStorage. It is never
// written to settings, never logged, and never shown after entry.

import * as vscode from 'vscode';
import * as path from 'node:path';
import { hostname } from 'node:os';
import WebSocket from 'ws';
import { dispatchTool } from './tools';
import { createWriteHost } from './writeTools';
import type { WriteHost } from './writeOps';
import { WriteUiCenter } from './writeUi';
import { createCommandHost } from './commandTools';
import type { CommandHost } from './commandOps';
import { CommandUiCenter } from './commandUi';
import { buildHistory } from './history';
import { resolveWorkspacePath } from './pathGuard';
import { fetchDeviceSelf, getTask, listOwnTasks, registerDevice, submitTask } from './relayClient';
import { defaultDeviceLabel } from './identity';
import { ensurePairing, pairWithExistingKey } from './pairing';
import type { PairingHost } from './pairing';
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
 *  workspace.fs). Created in activate(); the settings are read fresh
 *  on every call, so toggling museBridge.allowWrites /
 *  museBridge.writeApproval needs no reload. */
let writeHost: WriteHost | undefined;
/** Panel write-UI state: pending confirmation cards + the session
 *  change log (writeUi.ts). In-memory only, created in activate(). */
let writeUi: WriteUiCenter | undefined;
/** Host for the Phase 3 execution tool (gate + local confirmation +
 *  process runner). Created in activate(); settings read fresh on
 *  every call, like the write host. */
let commandHost: CommandHost | undefined;
/** Panel command-UI state: pending command confirmation cards
 *  (commandUi.ts). In-memory only, created in activate(). */
let commandUi: CommandUiCenter | undefined;
/** New-conversation boundary: the id of the newest task when the
 *  user last pressed 「新对话」; submissions build their history only
 *  from tasks after it. Persisted in globalState so the reset
 *  survives window reloads. */
let conversationBoundary: string | null = null;
/** Newest task id this window has seen (fallback boundary when the
 *  relay cannot be listed at reset time). */
let lastSeenTaskId: string | null = null;
/** The activation context, kept for globalState access from the
 *  panel's new-conversation handler. */
let extensionContext: vscode.ExtensionContext | undefined;

const CONVERSATION_BOUNDARY_KEY = 'museBridge.conversationBoundary';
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
    // The museBridge.mode setting is deprecated and ignored (kept in
    // package.json only so existing settings files still parse):
    // permissions are not modal — read tools run directly, writes go
    // through allowWrites + the per-change local confirmation.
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

/**
 * The PairingHost adapter: wires the pure pairing flows (pairing.ts)
 * to SecretStorage, settings, the relay client and the panel. The
 * prompt methods are the legacy paste-a-key inputs — the default flow
 * never calls them; only the Advanced command's flow does.
 */
function createPairingHost(): PairingHost {
  const settings = vscode.workspace.getConfiguration('museBridge');
  return {
    storedDeviceId: async () => {
      const id = await getStoredDeviceId();
      if (id) identityDeviceId = id;
      return id;
    },
    storedDeviceKey: getDeviceKey,
    settingDeviceId: () => readConfig().deviceId,
    saveGeneratedIdentity: async (deviceId, deviceKey) => {
      await secrets.store(DEVICE_ID_SECRET, deviceId);
      await secrets.store(DEVICE_KEY_SECRET, deviceKey);
      identityDeviceId = deviceId;
    },
    saveSettingDeviceId: async (deviceId) => {
      await settings.update('deviceId', deviceId, vscode.ConfigurationTarget.Global);
    },
    saveStoredDeviceKey: async (deviceKey) => {
      await secrets.store(DEVICE_KEY_SECRET, deviceKey);
    },
    register: registerDevice,
    defaultLabel: () => defaultDeviceLabel(hostname()),
    promptDeviceId: async () => {
      const id = await vscode.window.showInputBox({
        title: 'Muse Bridge: device id',
        prompt: 'Device id issued by the relay when this device was created',
        validateInput: (v) => (v.trim() ? undefined : 'Device id is required'),
        ignoreFocusOut: true,
      });
      return id?.trim() ? id.trim() : undefined;
    },
    promptDeviceKey: async () => {
      const key = await vscode.window.showInputBox({
        title: 'Muse Bridge: device key',
        prompt: 'Device key shown once by the relay at device creation (stored in SecretStorage)',
        password: true,
        validateInput: (v) => (v.trim() ? undefined : 'Device key is required'),
        ignoreFocusOut: true,
      });
      return key?.trim() ? key.trim() : undefined;
    },
    onRegistered: (deviceId) => {
      identityDeviceId = deviceId;
      deviceStatus = 'pending';
      setStatus('pending', `Device ${deviceId} registered — waiting for approval`);
      log(
        `registered device ${deviceId} with relay ${readConfig().relayUrl}; waiting for approval`,
      );
      notifyPanel(
        `Device ${deviceId} was created automatically and is waiting for approval. ` +
          'The relay owner can approve it in the admin console (or ask Muse to approve it); ' +
          'this VS Code connects automatically once approved.',
        'info',
        true,
      );
      startPendingPoll();
    },
    onRegistrationFailed: (detail) => {
      notifyPanel(`Muse Bridge: registration failed${detail}`, 'error', true);
      log(`device registration failed${detail}`);
    },
  };
}

/**
 * Resolve a usable identity for connecting / submitting.
 *
 * The default flow never asks for a device id or key: with a complete
 * identity stored it is returned as-is; with none, a user-initiated
 * (`interactive`) call silently generates + registers one and reports
 * "not yet" — the device is pending approval (deviceStatus tracks it)
 * and connects on its own once approved. Background calls never
 * register as a side effect. The only prompting pairing path is the
 * Advanced command (useExistingKey below).
 */
async function ensureConfigured(interactive: boolean): Promise<{ cfg: BridgeConfig; deviceKey: string } | undefined> {
  const base = readConfig();
  const result = await ensurePairing(createPairingHost(), base.relayUrl, {
    autoGenerate: interactive,
  });
  if (result.kind !== 'ready') return undefined;
  return { cfg: { ...base, deviceId: result.deviceId }, deviceKey: result.deviceKey };
}

/**
 * "Muse Bridge: Use Existing Device Key (Advanced)" — the legacy
 * pairing path for admin-provisioned devices, deliberately invoked
 * only. Runs the id/key prompts for whatever is missing, then
 * connects with the completed identity.
 */
async function useExistingKey(): Promise<void> {
  const result = await pairWithExistingKey(createPairingHost());
  if (result.kind === 'ready') void connect();
  else if (deviceStatus !== 'pending') setStatus('not-configured');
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
    setStatus('not-configured', 'Not paired yet — run "Muse Bridge: Connect / Reconnect" and this VS Code will create its own device identity automatically.');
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
  log(`connecting to relay ${cfg.relayUrl} as device ${cfg.deviceId}`);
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
    // Command lines are never written to the log (same rule as file
    // contents in the write path): for run_command the audit line
    // carries only the command's length and its working directory.
    log(
      tool === 'run_command'
        ? `tool_call ${tool} call_id=${callId} args={command: <${String(args.command ?? '').length} chars>, cwd: ${JSON.stringify(args.cwd ?? null)}}`
        : `tool_call ${tool} call_id=${callId} args=${summarizeArgs(args)}`,
    );
    try {
      const result = await dispatchTool(tool, args, writeHost, commandHost);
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
  // Continuous conversation: attach the prior turns of the current
  // conversation (completed tasks after the 「新对话」 boundary) so
  // the agent can resolve references against them. A listing failure
  // degrades to an empty history — the task itself still goes out.
  const priorTasks = await listOwnTasks(cfg.relayUrl, deviceKey);
  const history = buildHistory(priorTasks ?? [], conversationBoundary);
  const outcome = await submitTask(cfg.relayUrl, deviceKey, instruction, buildTaskContext(), history);
  if (!outcome.ok) return outcome;
  lastSeenTaskId = outcome.taskId;
  log(`task submitted: ${outcome.taskId} (history: ${history.length} turns)`);
  // No "task sent" toast: the queued task appears in the panel's
  // conversation right away.
  void panel?.refresh();
  void watchTaskResult(cfg, deviceKey, outcome.taskId);
  return { ok: true, taskId: outcome.taskId };
}

/**
 * 「新对话」: move the conversation boundary to the newest task this
 * device has, so later submissions start with an empty history. The
 * tasks themselves stay on the relay and in the panel — only the
 * context window resets. Falls back to the newest task id this
 * window has seen when the relay cannot be listed right now.
 */
async function startNewConversation(): Promise<void> {
  let boundary = lastSeenTaskId;
  const ensured = await ensureConfigured(false);
  if (ensured) {
    const tasks = await listOwnTasks(ensured.cfg.relayUrl, ensured.deviceKey);
    if (tasks && tasks.length) boundary = tasks[0].id;
  }
  conversationBoundary = boundary;
  await extensionContext?.globalState.update(CONVERSATION_BOUNDARY_KEY, boundary);
  log(`conversation boundary reset (after task ${boundary ?? '∅'})`);
  void panel?.refresh();
}

async function sendTask(): Promise<void> {
  const ensured = await ensureConfigured(true);
  if (!ensured) {
    // A just-registered device is pending approval, not unconfigured.
    if (deviceStatus !== 'pending') setStatus('not-configured');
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
  extensionContext = context;
  conversationBoundary = context.globalState.get<string | null>(CONVERSATION_BOUNDARY_KEY) ?? null;
  const center = new WriteUiCenter();
  writeUi = center;
  writeHost = createWriteHost(center);
  // Panel write-UI wiring: any confirmation/change record change
  // repaints the panel; a NEW pending confirmation also reveals it —
  // in ask mode the user cannot approve a card they cannot see.
  center.onChange = () => void panel?.refresh();
  center.onNewPending = () => {
    panel?.reveal();
    void panel?.refresh();
  };
  const cmdCenter = new CommandUiCenter();
  commandUi = cmdCenter;
  commandHost = createCommandHost(cmdCenter);
  // Same wiring for command confirmations.
  cmdCenter.onChange = () => void panel?.refresh();
  cmdCenter.onNewPending = () => {
    panel?.reveal();
    void panel?.refresh();
  };
  context.subscriptions.push({
    dispose: () => {
      writeHost = undefined;
      writeUi = undefined;
      commandHost = undefined;
      commandUi = undefined;
      extensionContext = undefined;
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
          error:
            deviceStatus === 'pending'
              ? 'This device was created automatically and is waiting for approval — the relay owner approves it in the admin console (or asks Muse to), and it then connects on its own.'
              : 'Muse Bridge is not paired yet — run "Muse Bridge: Connect / Reconnect" first; this VS Code creates its own device identity automatically, there is no code to enter.',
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
      const tasks = await listOwnTasks(ensured.cfg.relayUrl, ensured.deviceKey);
      if (tasks && tasks.length) lastSeenTaskId = tasks[0].id;
      return tasks;
    },
    writeUi: {
      listConfirmations: () => center.listConfirmations(),
      listChanges: () => center.listChanges(),
      decide: (id, decision) => {
        center.decide(id, decision);
      },
      writeApproval: () =>
        vscode.workspace.getConfiguration('museBridge').get<string>('writeApproval') === 'auto'
          ? 'auto'
          : 'ask',
      setWriteApproval: (mode) => {
        void vscode.workspace
          .getConfiguration('museBridge')
          .update('writeApproval', mode, vscode.ConfigurationTarget.Global);
        log(`write approval mode set to ${mode} from the panel`);
      },
      newConversation: () => void startNewConversation(),
    },
    commandUi: {
      listCommandConfirmations: () => cmdCenter.listConfirmations(),
      decideCommand: (id, decision) => {
        cmdCenter.decide(id, decision);
      },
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
    vscode.commands.registerCommand('museBridge.useExistingKey', () => void useExistingKey()),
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
      if (e.affectsConfiguration('museBridge.writeApproval')) {
        // Changed in Settings (the panel selector writes the same
        // setting): repaint so the selector shows the live value.
        void panel?.refresh();
      }
    }),
  );

  const cfg = readConfig();
  const bridgeCfg = vscode.workspace.getConfiguration('museBridge');
  const writes = bridgeCfg.get<boolean>('allowWrites') ?? true;
  const approval = bridgeCfg.get<string>('writeApproval') === 'auto' ? 'auto' : 'ask';
  log(
    `Muse Bridge activated (write tools ${
      writes
        ? `open — approval mode: ${approval === 'auto' ? 'auto-apply (museBridge.writeApproval)' : 'ask in panel (museBridge.writeApproval)'}`
        : 'off (museBridge.allowWrites is off)'
    })`,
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
