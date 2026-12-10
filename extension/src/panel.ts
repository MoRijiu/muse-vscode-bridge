// Sidebar panel (activity-bar "Muse Bridge" webview view).
//
// The webview is a dumb renderer: all relay traffic and the device key
// stay in the extension host (see extension.ts / relayClient.ts), the
// view only exchanges postMessage JSON with this provider:
//   webview → host: { type: 'send', instruction } | { type: 'refresh' }
//                   | { type: 'toggleConnection' } | { type: 'openSettings' }
//   host → webview: { type: 'state', … } | { type: 'sent' }
//                   | { type: 'sendError', error }
// While the view is visible it re-fetches the task list — every 2s
// while a task is claimed (so streamed progress feels live), 5s
// otherwise. Tasks are pushed oldest-first, conversation style.

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { BridgeTask } from './relayClient';
import {
  buildPanelHtml,
  connStateLabel,
  pollIntervalMs,
  prepareTaskItems,
  toConversationOrder,
} from './panelView';

export interface PanelSnapshot {
  connState: string;
  configured: boolean;
  deviceId: string;
  relayUrl: string;
  /** Base name of the active editor's file ('' when none) — the file
   *  that will be attached as task context, shown as a composer chip. */
  activeFile: string;
}

export interface PanelDeps {
  getSnapshot(): PanelSnapshot;
  /** Same submission path as the museBridge.sendTask command. */
  sendInstruction(instruction: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** This device's tasks from the relay; undefined when unreachable. */
  listTasks(): Promise<BridgeTask[] | undefined>;
  /** Header power button: connect when offline, disconnect when live. */
  toggleConnection(): void;
  /** Header gear button: open VS Code Settings at this extension. */
  openSettings(): void;
}

export class PanelProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'museBridge.panel';

  private view: vscode.WebviewView | undefined;
  private timer: NodeJS.Timeout | undefined;
  private timerIntervalMs = 0;

  constructor(private readonly deps: PanelDeps) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = buildPanelHtml(randomBytes(16).toString('base64'), view.webview.cspSource);

    view.webview.onDidReceiveMessage((msg: { type?: string; instruction?: string }) => {
      if (msg.type === 'refresh') {
        void this.refresh();
      } else if (msg.type === 'send') {
        void this.handleSend(String(msg.instruction ?? ''));
      } else if (msg.type === 'toggleConnection') {
        this.deps.toggleConnection();
      } else if (msg.type === 'openSettings') {
        this.deps.openSettings();
      }
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        void this.refresh();
      } else {
        this.stopTimer();
      }
    });
    view.onDidDispose(() => {
      this.stopTimer();
      if (this.view === view) this.view = undefined;
    });

    void this.refresh();
  }

  /** Push fresh state now (e.g. after the connection state changed). */
  refresh(): Promise<void> {
    return this.pushState();
  }

  /** Keep a poll timer running at the wanted interval (no-op if the
   *  current timer already matches). Restarts on interval change so a
   *  task starting/finishing switches cadence immediately. */
  private ensureTimer(wantMs: number): void {
    if (!this.view || !this.view.visible) {
      this.stopTimer();
      return;
    }
    if (this.timer && this.timerIntervalMs === wantMs) return;
    this.stopTimer();
    this.timerIntervalMs = wantMs;
    this.timer = setInterval(() => void this.pushState(), wantMs);
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.timerIntervalMs = 0;
  }

  private async handleSend(instruction: string): Promise<void> {
    if (!instruction.trim()) {
      this.post({ type: 'sendError', error: 'Instruction is required' });
      return;
    }
    const outcome = await this.deps.sendInstruction(instruction.trim());
    if (!outcome.ok) {
      this.post({ type: 'sendError', error: outcome.error });
      return;
    }
    this.post({ type: 'sent' });
    await this.pushState();
  }

  private async pushState(): Promise<void> {
    if (!this.view) return;
    const snap = this.deps.getSnapshot();
    const tasks = snap.configured ? await this.deps.listTasks() : [];
    const items = prepareTaskItems(tasks ?? []);
    this.post({
      type: 'state',
      connState: snap.connState,
      connLabel: connStateLabel(snap.connState),
      configured: snap.configured,
      deviceId: snap.deviceId,
      relayUrl: snap.relayUrl,
      activeFile: snap.activeFile,
      tasks: toConversationOrder(items),
      tasksError: tasks === undefined,
    });
    this.ensureTimer(pollIntervalMs(items));
  }

  private post(message: Record<string, unknown>): void {
    void this.view?.webview.postMessage(message);
  }
}
