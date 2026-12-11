// Panel-side command-confirmation state — pure logic, no vscode
// import, unit-tested under plain node (see test/commandUi.test.ts).
// Mirrors the write confirmations in writeUi.ts, minus the diff and
// the change log: a command card shows the exact command line, its
// working directory and its kill window, nothing more.
//
// requestConfirmation() registers a pending entry; the panel draws it
// as a card with 批准/拒绝 buttons and reports the click back through
// decide(). The returned promise resolves with the decision. If no
// decision arrives, the entry flips to 'timeout' shortly AFTER
// commandOps' own confirmation race has settled
// (COMMAND_CONFIRM_TIMEOUT_MS + a small grace), so the card can
// flip state without ever racing the tool
// call's confirmation_timeout error. A late decision is inert:
// decide() refuses non-pending entries, and commandOps has already
// stopped waiting, so a late approval runs nothing.

import { COMMAND_CONFIRM_TIMEOUT_MS, type CommandConfirmationRequest } from './commandOps';

export type CommandConfirmationState = 'pending' | 'approved' | 'rejected' | 'timeout';

/** One command confirmation card as the panel renders it. */
export interface CommandConfirmationView {
  id: string;
  tool: string;
  /** The exact command line, as it will be handed to the shell. */
  command: string;
  /** Workspace-relative working directory ('' = a workspace root). */
  cwd: string;
  /** The command's kill window, for the card's caption. */
  timeoutMs: number;
  state: CommandConfirmationState;
  /** ISO time the request arrived. */
  at: string;
}

/** How long after the confirmation window the card may stay
 *  'pending' before it is marked timed out (mirrors writeUi). */
export const COMMAND_CONFIRMATION_EXPIRY_GRACE_MS = 2_000;

/** Resolved confirmation records retained host-side (the panel
 *  itself removes a card as soon as it is decided). */
export const MAX_RESOLVED_COMMAND_CONFIRMATIONS = 20;

interface PendingEntry {
  view: CommandConfirmationView;
  resolve: (decision: 'approved' | 'rejected') => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class CommandUiCenter {
  private seq = 0;
  private readonly pending = new Map<string, PendingEntry>();
  private confirmations: CommandConfirmationView[] = [];

  /** Fired whenever a confirmation changes. */
  onChange: (() => void) | undefined;
  /** Fired when a new pending confirmation appears (the panel wants
   *  revealing then — the user cannot approve what they cannot see). */
  onNewPending: (() => void) | undefined;

  /**
   * Register a confirmation request and return the decision promise
   * commandOps races against its timeout. `timeoutMs` mirrors the
   * caller's window so tests can shrink it; production passes the
   * commandOps default (COMMAND_CONFIRM_TIMEOUT_MS).
   */
  requestConfirmation(
    request: CommandConfirmationRequest,
    timeoutMs: number = COMMAND_CONFIRM_TIMEOUT_MS,
  ): Promise<'approved' | 'rejected'> {
    const id = `cc_${++this.seq}`;
    const view: CommandConfirmationView = {
      id,
      tool: request.tool,
      command: request.command,
      cwd: request.cwd,
      timeoutMs: request.timeoutMs,
      state: 'pending',
      at: new Date().toISOString(),
    };
    this.confirmations.push(view);
    const promise = new Promise<'approved' | 'rejected'>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (view.state === 'pending') {
          view.state = 'timeout';
          this.pruneConfirmations();
          this.emitChange();
        }
        // Inert by construction: commandOps' race settled at
        // timeoutMs, strictly before this timer fires.
        resolve('rejected');
      }, timeoutMs + COMMAND_CONFIRMATION_EXPIRY_GRACE_MS);
      timer.unref?.();
      this.pending.set(id, { view, resolve, timer });
    });
    this.onNewPending?.();
    this.emitChange();
    return promise;
  }

  /**
   * Deliver the user's panel decision. Returns false when the entry
   * is unknown or no longer pending — a late click changes nothing.
   */
  decide(id: string, decision: 'approved' | 'rejected'): boolean {
    const entry = this.pending.get(id);
    if (!entry || entry.view.state !== 'pending') return false;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.view.state = decision;
    this.pruneConfirmations();
    this.emitChange();
    entry.resolve(decision);
    return true;
  }

  /** Snapshot for the panel (newest last, as rendered). */
  listConfirmations(): CommandConfirmationView[] {
    return [...this.confirmations];
  }

  private pruneConfirmations(): void {
    const resolved = this.confirmations.filter((c) => c.state !== 'pending');
    const overflow = resolved.length - MAX_RESOLVED_COMMAND_CONFIRMATIONS;
    if (overflow <= 0) return;
    const drop = new Set(resolved.slice(0, overflow).map((c) => c.id));
    this.confirmations = this.confirmations.filter((c) => !drop.has(c.id));
  }

  private emitChange(): void {
    this.onChange?.();
  }
}
