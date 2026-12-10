// Sidebar panel (activity-bar "Muse Bridge" → "Tasks" webview view).
//
// The webview is a dumb renderer: all relay traffic and the device key
// stay in the extension host (see extension.ts / relayClient.ts), the
// view only exchanges postMessage JSON with this provider:
//   webview → host: { type: 'send', instruction } | { type: 'refresh' }
//   host → webview: { type: 'state', … } | { type: 'sent' }
//                   | { type: 'sendError', error }
// While the view is visible it re-fetches the task list every 5s; a
// manual Refresh button is in the view itself.

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { BridgeTask } from './relayClient';
import { buildPanelHtml, connStateLabel, prepareTaskItems } from './panelView';

export interface PanelSnapshot {
  connState: string;
  configured: boolean;
  deviceId: string;
  relayUrl: string;
}

export interface PanelDeps {
  getSnapshot(): PanelSnapshot;
  /** Same submission path as the museBridge.sendTask command. */
  sendInstruction(instruction: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** This device's tasks from the relay; undefined when unreachable. */
  listTasks(): Promise<BridgeTask[] | undefined>;
}

const PANEL_REFRESH_INTERVAL_MS = 5_000;

export class PanelProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'museBridge.panel';

  private view: vscode.WebviewView | undefined;
  private timer: NodeJS.Timeout | undefined;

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
      }
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        void this.refresh();
        this.startTimer();
      } else {
        this.stopTimer();
      }
    });
    view.onDidDispose(() => {
      this.stopTimer();
      if (this.view === view) this.view = undefined;
    });

    void this.refresh();
    this.startTimer();
  }

  /** Push fresh state now (e.g. after the connection state changed). */
  refresh(): Promise<void> {
    return this.pushState();
  }

  private startTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pushState(), PANEL_REFRESH_INTERVAL_MS);
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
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
    this.post({
      type: 'state',
      connState: snap.connState,
      connLabel: connStateLabel(snap.connState),
      configured: snap.configured,
      deviceId: snap.deviceId,
      relayUrl: snap.relayUrl,
      tasks: prepareTaskItems(tasks ?? []),
      tasksError: tasks === undefined,
    });
  }

  private post(message: Record<string, unknown>): void {
    void this.view?.webview.postMessage(message);
  }
}
