// Pure planning/validation for the Phase 2 write tools (DESIGN.md §4/§5).
// No vscode import — unit-tested under plain node (see
// test/writePlan.test.ts). The VS Code-facing halves (panel
// confirmation, workspace.fs) live in writeTools.ts / writeUi.ts; the
// orchestration that ties planning to a host lives in writeOps.ts.
//
// Red lines enforced here, before anything touches disk:
// - content is text: valid UTF-8, no NUL bytes, at most MAX_WRITE_BYTES;
// - an existing file that is binary or oversized is never overwritten;
// - nothing under .git is writable;
// - edit_file replaces an old_string that matches EXACTLY once — zero
//   or multiple matches are errors, never a guess.
// File contents are never logged anywhere in the write path; errors
// carry sizes and match counts only.

/** Hard cap for both the existing file and the proposed content. */
export const MAX_WRITE_BYTES = 512 * 1024;

/** How long a local confirmation may stay undecided before the tool
 *  call fails with confirmation_timeout and nothing is written. The
 *  relay's tool-call cap (330s) and bridge.py's default write-tool
 *  timeout are sized around this window. */
export const CONFIRM_TIMEOUT_MS = 5 * 60 * 1000;

// Machine-readable error codes the Muse side keys off; they prefix
// every error message thrown by the write path.
export const ERR_WRITES_DISABLED = 'writes_disabled';
export const ERR_USER_REJECTED = 'user_rejected';
export const ERR_CONFIRMATION_TIMEOUT = 'confirmation_timeout';
export const ERR_PATH_REFUSED = 'path_refused';
export const ERR_CONTENT_REFUSED = 'content_refused';
export const ERR_EDIT_MISMATCH = 'edit_mismatch';

/** An Error whose message starts with a machine-readable code. */
export function writeError(code: string, detail: string): Error {
  return new Error(`${code}: ${detail}`);
}

/**
 * Refuse paths the write tools must never touch: the workspace root
 * itself (a directory, not a file) and anything under a .git directory.
 * `relativePath` is the forward-slash path from pathGuard.
 */
export function assertWritableRelativePath(relativePath: string): void {
  if (!relativePath) {
    throw writeError(ERR_PATH_REFUSED, 'path must name a file inside the workspace, not the workspace root');
  }
  const segments = relativePath.split('/');
  if (segments.includes('.git')) {
    throw writeError(ERR_PATH_REFUSED, `refusing to write inside .git: ${relativePath}`);
  }
}

/**
 * Validate bytes read from disk as writable text and decode them.
 * Throws content_refused for oversized or binary/non-UTF-8 content, so
 * a write can never clobber a file the user could not review as a diff.
 */
export function decodeTextFile(bytes: Uint8Array, label: string): string {
  if (bytes.length > MAX_WRITE_BYTES) {
    throw writeError(
      ERR_CONTENT_REFUSED,
      `${label} is ${bytes.length} bytes, over the ${MAX_WRITE_BYTES}-byte write limit`,
    );
  }
  if (bytes.includes(0)) {
    throw writeError(ERR_CONTENT_REFUSED, `${label} looks binary (NUL byte) and is refused`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw writeError(ERR_CONTENT_REFUSED, `${label} is not valid UTF-8 text and is refused`);
  }
}

/** Validate proposed content and encode it for writing. */
export function encodeTextContent(content: string, label: string): Uint8Array {
  if (content.includes('\0')) {
    throw writeError(ERR_CONTENT_REFUSED, `${label} contains a NUL character and is refused`);
  }
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > MAX_WRITE_BYTES) {
    throw writeError(
      ERR_CONTENT_REFUSED,
      `${label} is ${bytes.length} bytes, over the ${MAX_WRITE_BYTES}-byte write limit`,
    );
  }
  return bytes;
}

/**
 * Plan an edit_file replacement. Returns the full proposed content.
 * Throws edit_mismatch unless oldString occurs exactly once — the
 * caller must never fall back to fuzzy or first-match behaviour.
 */
export function planEdit(content: string, oldString: string, newString: string): string {
  if (!oldString) {
    throw writeError(ERR_EDIT_MISMATCH, 'old_string must not be empty');
  }
  if (oldString === newString) {
    throw writeError(ERR_EDIT_MISMATCH, 'old_string and new_string are identical; nothing to change');
  }
  const matches = content.split(oldString).length - 1;
  if (matches === 0) {
    throw writeError(ERR_EDIT_MISMATCH, 'old_string not found in the file');
  }
  if (matches > 1) {
    throw writeError(
      ERR_EDIT_MISMATCH,
      `old_string matches ${matches} times; it must match exactly once — add more context`,
    );
  }
  // A function replacer keeps `$`-sequences in newString literal.
  return content.replace(oldString, () => newString);
}

export type ConfirmationOutcome = 'approved' | 'rejected' | 'timeout';

/**
 * Race a pending local decision against the confirmation timeout.
 * Whichever way the race ends, a late decision is inert: the caller
 * acts only on the outcome returned here, so an approval that arrives
 * after the timeout writes nothing.
 */
export async function awaitConfirmation(
  decision: Promise<'approved' | 'rejected'>,
  timeoutMs: number,
): Promise<ConfirmationOutcome> {
  // A decision promise that rejects after the race was lost must not
  // surface as an unhandled rejection.
  const guarded = decision.catch((): 'rejected' => 'rejected');
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      guarded,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
