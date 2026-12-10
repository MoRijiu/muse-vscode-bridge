// Orchestration for the Phase 2 write tools — pure logic over an
// injected WriteHost, no vscode import, unit-tested under plain node
// (see test/writeOps.test.ts). writeTools.ts builds the real host from
// the VS Code API; tests build an in-memory one.
//
// Flow for every write tool, in order:
//   1. the museBridge.allowWrites gate (writes_disabled when off);
//   2. path confinement via pathGuard + the writePlan refusals;
//   3. read + validate the current file (binary/oversized refused);
//   4. plan the proposed content (edit_file: exact-match rules);
//   5. the owner's write-approval mode (museBridge.writeApproval),
//      read fresh through the host for every call:
//      - 'ask' (default): LOCAL confirmation through the host — the
//        panel shows a confirmation card with the rendered diff and
//        the call resolves only when the user clicks 批准/拒绝 there,
//        or fails with confirmation_timeout after CONFIRM_TIMEOUT_MS;
//        a rejection fails with user_rejected;
//      - 'auto': the write applies immediately, with no confirmation
//        surface at all. This is the owner's own setting, chosen in
//        the panel or in Settings — never something a tool call or a
//        task message can switch on.
//   6. only then is anything written; an applied write is reported
//      back through the host (onWriteApplied) so the panel can keep
//      its session change log and the change stays reviewable.

import { resolveWorkspacePath } from './pathGuard';
import {
  assertWritableRelativePath,
  awaitConfirmation,
  decodeTextFile,
  encodeTextContent,
  planEdit,
  writeError,
  CONFIRM_TIMEOUT_MS,
  ERR_CONFIRMATION_TIMEOUT,
  ERR_PATH_REFUSED,
  ERR_USER_REJECTED,
  ERR_WRITES_DISABLED,
} from './writePlan';

export const WRITE_TOOL_NAMES = ['write_file', 'edit_file', 'delete_file'] as const;
export type WriteToolName = (typeof WRITE_TOOL_NAMES)[number];

export function isWriteTool(name: string): boolean {
  return (WRITE_TOOL_NAMES as readonly string[]).includes(name);
}

/** How a write lands, chosen by the owner (museBridge.writeApproval):
 *  'ask' = every change is confirmed in the panel first (default);
 *  'auto' = changes apply immediately and are reviewed afterwards
 *  in the panel's change log. */
export type WriteApprovalMode = 'ask' | 'auto';

/** What the host is asked to put in front of the user. For a write,
 *  `original` is null when the file would be created. For a delete,
 *  `original` carries the file's current text when it could be
 *  decoded (so the confirmation card can show the removed content
 *  as a diff) and is undefined for binary content — the card then
 *  shows path + size only. Contents travel only between the
 *  extension and the user's own panel — the host must never log
 *  them. */
export type WriteConfirmationRequest =
  | { kind: 'write'; tool: WriteToolName; path: string; original: string | null; proposed: string }
  | { kind: 'delete'; tool: WriteToolName; path: string; sizeBytes: number; original?: string };

/** A write that has landed on disk, reported so the panel can keep
 *  its session change log (before/after retained in memory only).
 *  `proposed` is null for a delete, `original` is null for a
 *  creation — and also for a delete whose content was not text. */
export interface AppliedWrite {
  tool: WriteToolName;
  path: string;
  original: string | null;
  proposed: string | null;
  /** Byte size of the deleted file (delete only). */
  sizeBytes?: number;
}

export interface WriteHost {
  workspaceRoots(): string[];
  /** The museBridge.allowWrites setting, read fresh for every call. */
  writesEnabled(): boolean;
  /** The museBridge.writeApproval setting, read fresh for every call. */
  approvalMode(): WriteApprovalMode;
  /** File bytes, or undefined when the file does not exist. */
  readFileBytes(absolutePath: string): Promise<Uint8Array | undefined>;
  writeFileBytes(absolutePath: string, bytes: Uint8Array): Promise<void>;
  deleteFile(absolutePath: string): Promise<void>;
  /** Show the local (in-panel) confirmation and resolve with the
   *  user's decision. May legitimately never resolve (the card was
   *  abandoned) — the caller races it against the confirmation
   *  timeout. Only called in 'ask' mode. */
  confirm(request: WriteConfirmationRequest): Promise<'approved' | 'rejected'>;
  /** Report a write that has been applied (both modes), so the
   *  panel can record it in the session change log. Optional: a
   *  host without a panel surface simply skips the record. */
  onWriteApplied?(record: AppliedWrite): void;
}

type Args = Record<string, unknown>;

function asRequiredString(args: Args, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || v === '') {
    throw new Error(`argument "${key}" is required and must be a non-empty string`);
  }
  return v;
}

interface PreparedTarget {
  absolutePath: string;
  relativePath: string;
  existing: Uint8Array | undefined;
}

/** Gate + confine + load the target file shared by all three tools. */
async function prepareTarget(host: WriteHost, args: Args): Promise<PreparedTarget> {
  if (!host.writesEnabled()) {
    throw writeError(
      ERR_WRITES_DISABLED,
      'writes are turned off on this device — the museBridge.allowWrites setting is off',
    );
  }
  const requested = asRequiredString(args, 'path');
  const resolved = resolveWorkspacePath(host.workspaceRoots(), requested);
  assertWritableRelativePath(resolved.relativePath);
  const existing = await host.readFileBytes(resolved.absolutePath);
  return { absolutePath: resolved.absolutePath, relativePath: resolved.relativePath, existing };
}

/** Run the local confirmation and translate its outcome into either
 *  silence (approved) or the coded error the Muse side reports.
 *  In 'auto' mode there is no confirmation at all — the owner's
 *  setting already decided — so this resolves immediately. */
async function requireApproval(
  host: WriteHost,
  request: WriteConfirmationRequest,
  confirmTimeoutMs: number,
): Promise<void> {
  if (host.approvalMode() === 'auto') return;
  const outcome = await awaitConfirmation(host.confirm(request), confirmTimeoutMs);
  if (outcome === 'approved') return;
  if (outcome === 'timeout') {
    throw writeError(
      ERR_CONFIRMATION_TIMEOUT,
      `no local decision within ${Math.round(confirmTimeoutMs / 1000)}s — nothing was written`,
    );
  }
  throw writeError(ERR_USER_REJECTED, 'the user rejected this change in VS Code — nothing was written');
}

async function writeFile(host: WriteHost, args: Args, confirmTimeoutMs: number): Promise<unknown> {
  const content = asRequiredString(args, 'content');
  const target = await prepareTarget(host, args);
  const bytes = encodeTextContent(content, 'proposed content');
  const original = target.existing === undefined ? null : decodeTextFile(target.existing, 'the existing file');
  await requireApproval(
    host,
    { kind: 'write', tool: 'write_file', path: target.relativePath, original, proposed: content },
    confirmTimeoutMs,
  );
  await host.writeFileBytes(target.absolutePath, bytes);
  host.onWriteApplied?.({
    tool: 'write_file',
    path: target.relativePath,
    original,
    proposed: content,
  });
  return { path: target.relativePath, bytes_written: bytes.length, created: target.existing === undefined };
}

async function editFile(host: WriteHost, args: Args, confirmTimeoutMs: number): Promise<unknown> {
  const oldString = asRequiredString(args, 'old_string');
  const newString = args['new_string'];
  if (typeof newString !== 'string') {
    throw new Error('argument "new_string" is required and must be a string');
  }
  const target = await prepareTarget(host, args);
  if (target.existing === undefined) {
    throw writeError(ERR_PATH_REFUSED, `file not found: ${target.relativePath}`);
  }
  const original = decodeTextFile(target.existing, 'the file');
  const proposed = planEdit(original, oldString, newString);
  const bytes = encodeTextContent(proposed, 'proposed content');
  await requireApproval(
    host,
    { kind: 'write', tool: 'edit_file', path: target.relativePath, original, proposed },
    confirmTimeoutMs,
  );
  await host.writeFileBytes(target.absolutePath, bytes);
  host.onWriteApplied?.({ tool: 'edit_file', path: target.relativePath, original, proposed });
  return { path: target.relativePath, bytes_written: bytes.length, created: false };
}

async function deleteFile(host: WriteHost, args: Args, confirmTimeoutMs: number): Promise<unknown> {
  const target = await prepareTarget(host, args);
  if (target.existing === undefined) {
    throw writeError(ERR_PATH_REFUSED, `file not found: ${target.relativePath}`);
  }
  // The removed content joins the confirmation/change record as an
  // all-deletions diff when it is text; a binary file's record keeps
  // only its path + size (its bytes are never decoded for display).
  let originalText: string | undefined;
  try {
    originalText = decodeTextFile(target.existing, 'the file');
  } catch {
    originalText = undefined;
  }
  await requireApproval(
    host,
    {
      kind: 'delete',
      tool: 'delete_file',
      path: target.relativePath,
      sizeBytes: target.existing.length,
      original: originalText,
    },
    confirmTimeoutMs,
  );
  await host.deleteFile(target.absolutePath);
  host.onWriteApplied?.({
    tool: 'delete_file',
    path: target.relativePath,
    original: originalText ?? null,
    proposed: null,
    sizeBytes: target.existing.length,
  });
  return { path: target.relativePath, deleted: true, bytes: target.existing.length };
}

/**
 * Dispatch one write tool call. `confirmTimeoutMs` exists so tests can
 * exercise the timeout path quickly; production uses the default.
 */
export async function dispatchWriteTool(
  host: WriteHost,
  name: string,
  args: Args,
  confirmTimeoutMs: number = CONFIRM_TIMEOUT_MS,
): Promise<unknown> {
  switch (name) {
    case 'write_file':
      return writeFile(host, args, confirmTimeoutMs);
    case 'edit_file':
      return editFile(host, args, confirmTimeoutMs);
    case 'delete_file':
      return deleteFile(host, args, confirmTimeoutMs);
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}
