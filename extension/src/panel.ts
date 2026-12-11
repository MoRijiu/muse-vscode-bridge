// Sidebar panel (activity-bar "Muse Bridge" webview view).
//
// The webview is a dumb renderer: all relay traffic and the device key
// stay in the extension host (see extension.ts / relayClient.ts), the
// view only exchanges postMessage JSON with this provider:
//   webview → host: { type: 'send', instruction } | { type: 'refresh' }
//                   | { type: 'toggleConnection' } | { type: 'openSettings' }
//                   | { type: 'copy', key, text } | { type: 'copyAll' }
//                   | { type: 'openExternal', url }
//                   | { type: 'preview', seq, text }
//                   | { type: 'writeDecision', id, decision }
//                   | { type: 'setWriteApproval', mode }
//                   | { type: 'newConversation' }
//   host → webview: { type: 'state', … } | { type: 'sent' }
//                   | { type: 'sendError', error }
//                   | { type: 'copied', key } | { type: 'copyError', error }
//                   | { type: 'notice', text, tone }
//                   | { type: 'preview', seq, blocks }
// The write-confirmation cards and the session change log are part of
// the state push (writeUi.ts owns the records); the webview's
// 批准/拒绝 clicks come back as 'writeDecision', the composer's
// approval-mode selector as 'setWriteApproval', and its 「新对话」
// button as 'newConversation'.
// Host-originated feedback (task outcomes, pairing/connection errors)
// is posted as a 'notice' and rendered by the webview as a dismissible
// inline bar — the panel is the extension's UI surface, so nothing is
// shown as a VS Code toast notification any more.
// Clipboard writes happen here in the host (vscode.env.clipboard);
// the webview only ever asks and then flashes its copy button on the
// 'copied' ack.
// While the view is visible it re-fetches the task list — every 2s
// while a task is claimed (so streamed progress feels live), 5s
// otherwise. Tasks are pushed oldest-first, conversation style.

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { BridgeTask } from './relayClient';
import type { WriteApprovalMode } from './writeOps';
import type { WriteChangeView, WriteConfirmationView } from './writeUi';
import type { CommandConfirmationView } from './commandUi';
import {
  buildConversationMarkdown,
  buildPanelHtml,
  connStateLabel,
  parseMarkdownLite,
  pollIntervalMs,
  prepareTaskItems,
  toConversationOrder,
} from './panelView';

export interface PanelSnapshot {
  connState: string;
  configured: boolean;
  deviceId: string;
  relayUrl: string;
  /** Relay-side device status: 'pending' while a self-registered
   *  device awaits owner approval, 'active' once usable, '' when
   *  unknown (e.g. a legacy admin-provisioned pairing). */
  deviceStatus: string;
  /** Base name of the active editor's file ('' when none) — the file
   *  that will be attached as task context, shown as a composer chip. */
  activeFile: string;
}

/**
 * The write-UI surface the panel renders and reports back: pending
 * confirmation cards + the session change log (owned by the
 * WriteUiCenter in extension.ts), the approval-mode selector, and
 * the new-conversation reset. Optional so the provider stays usable
 * without a write host (tests, degraded activation).
 */
export interface PanelWriteUiDeps {
  listConfirmations(): WriteConfirmationView[];
  listChanges(): WriteChangeView[];
  /** A 批准/拒绝 click on a confirmation card. */
  decide(id: string, decision: 'approved' | 'rejected'): void;
  /** The composer's approval-mode selector: current value + setter
   *  (the setter writes the museBridge.writeApproval setting). */
  writeApproval(): WriteApprovalMode;
  setWriteApproval(mode: WriteApprovalMode): void;
  /** 「新对话」: reset the conversation boundary (context only —
   *  the visible task history stays). */
  newConversation(): void;
}

/**
 * The command-UI surface the panel renders and reports back:
 * pending command confirmation cards (owned by the CommandUiCenter
 * in extension.ts). Optional, like the write surface.
 */
export interface PanelCommandUiDeps {
  listCommandConfirmations(): CommandConfirmationView[];
  /** A 批准/拒绝 click on a command confirmation card. */
  decideCommand(id: string, decision: 'approved' | 'rejected'): void;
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
  /** Write confirmations, change log, approval mode, conversation
   *  reset (see PanelWriteUiDeps). */
  writeUi?: PanelWriteUiDeps;
  /** Command confirmation cards (see PanelCommandUiDeps). */
  commandUi?: PanelCommandUiDeps;
}

export class PanelProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'museBridge.panel';

  private view: vscode.WebviewView | undefined;
  private timer: NodeJS.Timeout | undefined;
  private timerIntervalMs = 0;
  /** Latest host-originated notice, kept so it can be (re)delivered
   *  when the view is created after the event that produced it. */
  private notice: { text: string; tone: 'info' | 'error' } | undefined;

  constructor(private readonly deps: PanelDeps) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = buildPanelHtml(randomBytes(16).toString('base64'), view.webview.cspSource);

    view.webview.onDidReceiveMessage(
      (msg: {
        type?: string;
        instruction?: string;
        text?: string;
        key?: string;
        url?: string;
        seq?: number;
        id?: string;
        decision?: string;
        mode?: string;
      }) => {
        if (msg.type === 'refresh') {
          void this.refresh();
        } else if (msg.type === 'send') {
          void this.handleSend(String(msg.instruction ?? ''));
        } else if (msg.type === 'toggleConnection') {
          this.deps.toggleConnection();
        } else if (msg.type === 'openSettings') {
          this.deps.openSettings();
        } else if (msg.type === 'copy') {
          void this.handleCopy(String(msg.key ?? ''), String(msg.text ?? ''));
        } else if (msg.type === 'copyAll') {
          void this.handleCopyAll();
        } else if (msg.type === 'openExternal') {
          this.openExternal(String(msg.url ?? ''));
        } else if (msg.type === 'preview') {
          this.handlePreview(msg.seq ?? 0, String(msg.text ?? ''));
        } else if (msg.type === 'writeDecision') {
          this.handleWriteDecision(String(msg.id ?? ''), String(msg.decision ?? ''));
        } else if (msg.type === 'commandDecision') {
          this.handleCommandDecision(String(msg.id ?? ''), String(msg.decision ?? ''));
        } else if (msg.type === 'setWriteApproval') {
          this.handleSetWriteApproval(String(msg.mode ?? ''));
        } else if (msg.type === 'newConversation') {
          this.handleNewConversation();
        }
      },
    );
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
    if (this.notice) this.post({ type: 'notice', ...this.notice });
  }

  /** Push fresh state now (e.g. after the connection state changed). */
  refresh(): Promise<void> {
    return this.pushState();
  }

  /**
   * Show host-originated feedback inside the panel as a dismissible
   * inline notice (never a toast). Buffered when the view does not
   * exist yet and delivered as soon as it is created.
   */
  showNotice(text: string, tone: 'info' | 'error' = 'info'): void {
    this.notice = { text, tone };
    if (this.view) this.post({ type: 'notice', text, tone });
  }

  /** Bring the panel into view — used instead of a toast when an
   *  action invoked elsewhere (command palette) needs to surface
   *  feedback in the panel. */
  reveal(): void {
    void vscode.commands.executeCommand(`${PanelProvider.viewId}.focus`);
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

  /**
   * Open a link/image URL from an answer in the user's browser.
   * Links never navigate inside the webview; the parser only emits
   * http/https link spans, and the scheme is re-checked here as
   * defence in depth before anything is handed to the OS.
   */
  private openExternal(url: string): void {
    let uri: vscode.Uri;
    try {
      uri = vscode.Uri.parse(url);
    } catch {
      return;
    }
    if (uri.scheme !== 'http' && uri.scheme !== 'https') return;
    void vscode.env.openExternal(uri);
  }

  /**
   * Parse a composer draft for the webview's live Markdown preview.
   * The parse runs through parseMarkdownLite — the same single
   * parser that renders messages — and the blocks travel back with
   * the request's sequence number so the webview can drop stale
   * responses. Display only: sending still sends the raw draft.
   */
  private handlePreview(seq: number, text: string): void {
    this.post({ type: 'preview', seq, blocks: parseMarkdownLite(text) });
  }

  /** Write `text` to the clipboard and ack so the webview can flash
   *  the copy button that asked. */
  private async handleCopy(key: string, text: string): Promise<void> {
    if (!text) return;
    try {
      await vscode.env.clipboard.writeText(text);
      this.post({ type: 'copied', key });
    } catch {
      this.post({ type: 'copyError', error: 'Copy failed' });
    }
  }

  /** Copy the whole visible conversation as one Markdown document. */
  private async handleCopyAll(): Promise<void> {
    const snap = this.deps.getSnapshot();
    if (!snap.configured) return;
    const tasks = await this.deps.listTasks();
    const markdown = buildConversationMarkdown(toConversationOrder(prepareTaskItems(tasks ?? [])));
    if (!markdown) {
      this.post({ type: 'copyError', error: 'Nothing to copy yet' });
      return;
    }
    await this.handleCopy('all', markdown);
  }

  /** A 批准/拒绝 click on a confirmation card: hand the decision to
   *  the write-UI center (which resolves the pending tool call) and
   *  repaint so the card collapses to its outcome line. Decisions
   *  for unknown or already-settled cards are ignored there. */
  private handleWriteDecision(id: string, decision: string): void {
    if (!id || (decision !== 'approved' && decision !== 'rejected')) return;
    this.deps.writeUi?.decide(id, decision);
    void this.pushState();
  }

  /** A 批准/拒绝 click on a command confirmation card: same shape
   *  as the write decision, routed to the command-UI center. */
  private handleCommandDecision(id: string, decision: string): void {
    if (!id || (decision !== 'approved' && decision !== 'rejected')) return;
    this.deps.commandUi?.decideCommand(id, decision);
    void this.pushState();
  }

  /** The composer's approval-mode selector changed: persist it as
   *  the museBridge.writeApproval setting (via the dep) and repaint
   *  so the selector shows the value now in effect. */
  private handleSetWriteApproval(mode: string): void {
    if (mode !== 'ask' && mode !== 'auto') return;
    this.deps.writeUi?.setWriteApproval(mode);
    void this.pushState();
  }

  /** 「新对话」: reset the conversation boundary so later sends start
   *  with an empty history, and say so in the panel — the visible
   *  task history itself is untouched. */
  private handleNewConversation(): void {
    this.deps.writeUi?.newConversation();
    this.showNotice('已开始新对话 — 之后发送的消息不再携带之前的对话上下文。');
    void this.pushState();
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
    const writeUi = this.deps.writeUi;
    this.post({
      type: 'state',
      connState: snap.connState,
      connLabel: connStateLabel(snap.connState),
      configured: snap.configured,
      deviceId: snap.deviceId,
      relayUrl: snap.relayUrl,
      deviceStatus: snap.deviceStatus,
      activeFile: snap.activeFile,
      tasks: toConversationOrder(items),
      tasksError: tasks === undefined,
      // Write UI: the approval mode for the composer selector, the
      // confirmation cards and the session change log (empty/absent
      // when no write surface is wired).
      writeApproval: writeUi?.writeApproval() ?? 'ask',
      confirmations: writeUi?.listConfirmations() ?? [],
      changes: writeUi?.listChanges() ?? [],
      // Command UI: pending/decided command confirmation cards
      // (empty/absent when no command surface is wired).
      commandConfirmations: this.deps.commandUi?.listCommandConfirmations() ?? [],
    });
    this.ensureTimer(pollIntervalMs(items));
  }

  private post(message: Record<string, unknown>): void {
    void this.view?.webview.postMessage(message);
  }
}
