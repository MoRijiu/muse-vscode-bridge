// Panel-side write UI state — pure logic, no vscode import,
// unit-tested under plain node (see test/writeUi.test.ts).
//
// Two records live here, both rendered by the sidebar panel and both
// strictly in-memory (never persisted, never sent anywhere):
//
// 1. Write confirmations (ask mode). requestConfirmation() registers
//    a pending entry whose diff is computed up front; the panel draws
//    it as a confirmation card with 批准/拒绝 buttons and reports the
//    click back through decide(). The returned promise resolves with
//    the decision. If no decision arrives, the entry flips to
//    'timeout' shortly AFTER writeOps' own confirmation race has
//    settled (CONFIRM_TIMEOUT_MS + a small grace), so the card can
//    flip state without ever racing the tool
//    call's confirmation_timeout error. A decision that arrives after
//    the timeout is inert: decide() refuses non-pending entries, and
//    even inside the grace window writeOps has already stopped
//    waiting, so a late approval writes nothing.
//
// 2. The session change log. Every applied write (both modes) is
//    recorded with its computed diff, so the user can review what
//    landed after the fact — in auto mode this log is the review
//    surface that replaces the confirmation card. Bounded: at most
//    MAX_CHANGE_RECORDS entries and MAX_CHANGE_DIFF_LINES retained
//    diff lines in total, oldest evicted first.

import { computeLineDiff, type LineDiff } from './lineDiff';
import { CONFIRM_TIMEOUT_MS } from './writePlan';
import type { AppliedWrite, WriteConfirmationRequest } from './writeOps';

export type ConfirmationState = 'pending' | 'approved' | 'rejected' | 'timeout';

/** One confirmation card as the panel renders it. */
export interface WriteConfirmationView {
  id: string;
  tool: string;
  kind: 'write' | 'delete';
  path: string;
  /** Deleted file's byte size (delete only). */
  sizeBytes?: number;
  /** The change rendered as a line diff (empty for a binary delete). */
  diff: LineDiff;
  state: ConfirmationState;
  /** ISO time the request arrived. */
  at: string;
}

/** One applied-write record in the session change log. */
export interface WriteChangeView {
  id: string;
  tool: string;
  path: string;
  /** Deleted file's byte size (delete only). */
  sizeBytes?: number;
  /** Before → after as a line diff (creation = all additions,
   *  deletion = all removals, empty for a binary delete). */
  diff: LineDiff;
  /** ISO time the write landed. */
  at: string;
}

/** How long after the confirmation window the card may stay
 *  'pending' before it is marked timed out. writeOps stops waiting
 *  at CONFIRM_TIMEOUT_MS; this grace keeps the error it reports
 *  (confirmation_timeout) strictly ahead of the card's flip. */
export const CONFIRMATION_EXPIRY_GRACE_MS = 2_000;

/** Resolved confirmation records retained host-side (the panel
 *  itself removes a card as soon as it is decided). */
export const MAX_RESOLVED_CONFIRMATIONS = 20;

/** Applied-write records kept in the session change log. */
export const MAX_CHANGE_RECORDS = 50;

/** Total diff lines retained across the whole change log. */
export const MAX_CHANGE_DIFF_LINES = 4_000;

interface PendingEntry {
  view: WriteConfirmationView;
  resolve: (decision: 'approved' | 'rejected') => void;
  timer?: ReturnType<typeof setTimeout>;
}

function diffForConfirmation(request: WriteConfirmationRequest): LineDiff {
  if (request.kind === 'delete') {
    // No readable content (binary): the card shows path + size only.
    if (request.original === undefined) {
      return { lines: [], added: 0, removed: 0, truncated: false };
    }
    return computeLineDiff(request.original, '');
  }
  return computeLineDiff(request.original, request.proposed);
}

export class WriteUiCenter {
  private seq = 0;
  private readonly pending = new Map<string, PendingEntry>();
  private confirmations: WriteConfirmationView[] = [];
  private changes: WriteChangeView[] = [];

  /** Fired whenever a confirmation or change record changes. */
  onChange: (() => void) | undefined;
  /** Fired when a new pending confirmation appears (the panel wants
   *  revealing then — the user cannot approve what they cannot see). */
  onNewPending: (() => void) | undefined;

  /**
   * Register a confirmation request and return the decision promise
   * writeOps races against its timeout. `timeoutMs` mirrors the
   * caller's window so tests can shrink it; production passes the
   * writeOps default (CONFIRM_TIMEOUT_MS).
   */
  requestConfirmation(
    request: WriteConfirmationRequest,
    timeoutMs: number = CONFIRM_TIMEOUT_MS,
  ): Promise<'approved' | 'rejected'> {
    const id = `wc_${++this.seq}`;
    const view: WriteConfirmationView = {
      id,
      tool: request.tool,
      kind: request.kind,
      path: request.path,
      sizeBytes: request.kind === 'delete' ? request.sizeBytes : undefined,
      diff: diffForConfirmation(request),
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
        // Inert by construction: writeOps' race settled at
        // timeoutMs, strictly before this timer fires.
        resolve('rejected');
      }, timeoutMs + CONFIRMATION_EXPIRY_GRACE_MS);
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
    entry.resolve(decision);
    this.pruneConfirmations();
    this.emitChange();
    return true;
  }

  /** Confirmation cards, oldest first (pending and resolved). */
  listConfirmations(): WriteConfirmationView[] {
    return [...this.confirmations];
  }

  /** Record a write that has landed on disk (either mode). */
  recordApplied(record: AppliedWrite): void {
    const view: WriteChangeView = {
      id: `chg_${++this.seq}`,
      tool: record.tool,
      path: record.path,
      sizeBytes: record.sizeBytes,
      diff: computeLineDiff(record.original, record.proposed),
      at: new Date().toISOString(),
    };
    this.changes.push(view);
    while (this.changes.length > MAX_CHANGE_RECORDS) this.changes.shift();
    // Total-size bound: evict the oldest records until the retained
    // diff lines fit (the newest record always survives, even if it
    // alone exceeds the budget — dropping the change the user just
    // made would be worse than a temporarily larger log).
    while (
      this.changes.length > 1 &&
      this.changes.reduce((n, c) => n + c.diff.lines.length, 0) > MAX_CHANGE_DIFF_LINES
    ) {
      this.changes.shift();
    }
    this.emitChange();
  }

  /** Applied-write records, oldest first. */
  listChanges(): WriteChangeView[] {
    return [...this.changes];
  }

  /** Keep every pending card plus the newest resolved ones. */
  private pruneConfirmations(): void {
    const resolved = this.confirmations.filter((c) => c.state !== 'pending');
    const excess = resolved.length - MAX_RESOLVED_CONFIRMATIONS;
    if (excess <= 0) return;
    const drop = new Set(resolved.slice(0, excess).map((c) => c.id));
    this.confirmations = this.confirmations.filter((c) => !drop.has(c.id));
  }

  private emitChange(): void {
    this.onChange?.();
  }
}
