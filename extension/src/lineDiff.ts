// Pure line-diff computation for the panel's diff viewer — no vscode
// import, unit-tested under plain node (see test/lineDiff.test.ts).
//
// The viewer is Codex/Claude-style: a unified line list with line
// numbers on both sides, removals and additions marked, and unchanged
// runs collapsed to a short context window around each change. The
// algorithm is deliberately simple and bounded: common prefix/suffix
// lines are trimmed, the middle is diffed with an LCS dynamic
// program, and when the middle is too large for the DP table the
// whole middle degrades to "remove all, add all" — still a truthful
// diff, just without minimal edit granularity. Counts are always
// computed over the FULL diff, even when the emitted line list is
// capped for display.

export type DiffLineType = 'context' | 'add' | 'remove' | 'hunk';

export interface DiffLine {
  type: DiffLineType;
  text: string;
  /** 1-based line number in the original text (context/remove). */
  oldNo?: number;
  /** 1-based line number in the proposed text (context/add). */
  newNo?: number;
}

export interface LineDiff {
  lines: DiffLine[];
  /** Total added lines in the full diff (not just the shown part). */
  added: number;
  /** Total removed lines in the full diff (not just the shown part). */
  removed: number;
  /** True when the emitted line list was capped for display. */
  truncated: boolean;
}

/** Unchanged lines kept on each side of a change before collapsing. */
export const DIFF_CONTEXT_LINES = 3;

/** Display cap for one rendered diff; counts stay exact past it. */
export const DIFF_VIEW_LINE_CAP = 800;

/** Largest middle (after prefix/suffix trim) the LCS table may cover:
 *  the DP is O(a*b) cells, so middles beyond this fall back to a
 *  whole-block replace. 1M cells ≈ a few MB of table — nothing for a
 *  one-off panel render, and files are capped at 512 KB anyway. */
const LCS_CELL_CAP = 1_000_000;

/** Split into lines: a trailing newline terminates the last line
 *  rather than starting a phantom empty one. '' has no lines. */
export function splitDiffLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

type Op =
  | { type: 'same'; text: string; oldNo: number; newNo: number }
  | { type: 'remove'; text: string; oldNo: number }
  | { type: 'add'; text: string; newNo: number };

/** LCS op list for two line arrays (both already prefix/suffix
 *  trimmed by the caller, with line numbers offset accordingly). */
function diffMiddle(a: string[], b: string[], oldStart: number, newStart: number): Op[] {
  if (a.length === 0) {
    return b.map((text, i) => ({ type: 'add' as const, text, newNo: newStart + i + 1 }));
  }
  if (b.length === 0) {
    return a.map((text, i) => ({ type: 'remove' as const, text, oldNo: oldStart + i + 1 }));
  }
  if (a.length * b.length > LCS_CELL_CAP) {
    return [
      ...a.map((text, i) => ({ type: 'remove' as const, text, oldNo: oldStart + i + 1 })),
      ...b.map((text, i) => ({ type: 'add' as const, text, newNo: newStart + i + 1 })),
    ];
  }
  // dp[i][j] = LCS length of a[i:] and b[j:], filled bottom-up.
  const width = b.length + 1;
  const dp = new Int32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i] === b[j]
          ? dp[(i + 1) * width + (j + 1)] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ type: 'same', text: a[i], oldNo: oldStart + i + 1, newNo: newStart + j + 1 });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      ops.push({ type: 'remove', text: a[i], oldNo: oldStart + i + 1 });
      i++;
    } else {
      ops.push({ type: 'add', text: b[j], newNo: newStart + j + 1 });
      j++;
    }
  }
  while (i < a.length) {
    ops.push({ type: 'remove', text: a[i], oldNo: oldStart + i + 1 });
    i++;
  }
  while (j < b.length) {
    ops.push({ type: 'add', text: b[j], newNo: newStart + j + 1 });
    j++;
  }
  return ops;
}

/**
 * Compute the unified line diff of `original` → `proposed`. A null
 * side is treated as empty, so a file creation is all additions and
 * a deletion is all removals — one function serves write_file (new
 * and existing), edit_file and delete_file alike.
 */
export function computeLineDiff(
  original: string | null,
  proposed: string | null,
  opts: { contextLines?: number; lineCap?: number } = {},
): LineDiff {
  const contextLines = opts.contextLines ?? DIFF_CONTEXT_LINES;
  const lineCap = opts.lineCap ?? DIFF_VIEW_LINE_CAP;
  const a = splitDiffLines(original ?? '');
  const b = splitDiffLines(proposed ?? '');

  // Trim the common prefix and suffix — the common case (a small edit
  // in a long file) then diffs a tiny middle.
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const ops: Op[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'same', text: a[i], oldNo: i + 1, newNo: i + 1 });
  }
  ops.push(...diffMiddle(a.slice(prefix, a.length - suffix), b.slice(prefix, b.length - suffix), prefix, prefix));
  for (let i = 0; i < suffix; i++) {
    const ai = a.length - suffix + i;
    const bi = b.length - suffix + i;
    ops.push({ type: 'same', text: a[ai], oldNo: ai + 1, newNo: bi + 1 });
  }

  const added = ops.filter((o) => o.type === 'add').length;
  const removed = ops.filter((o) => o.type === 'remove').length;

  // Emit with context collapsing: a run of unchanged lines longer
  // than twice the context window keeps `contextLines` at each end
  // and collapses the middle into one 'hunk' separator line; the
  // leading/trailing unchanged runs keep only the window nearest
  // the change. With no changes at all the diff is empty.
  const lines: DiffLine[] = [];
  if (added > 0 || removed > 0) {
    let i = 0;
    while (i < ops.length) {
      const op = ops[i];
      if (op.type !== 'same') {
        lines.push(
          op.type === 'add'
            ? { type: 'add', text: op.text, newNo: op.newNo }
            : { type: 'remove', text: op.text, oldNo: op.oldNo },
        );
        i++;
        continue;
      }
      // A maximal run of unchanged lines starting at i.
      let end = i;
      while (end < ops.length && ops[end].type === 'same') end++;
      const run = ops.slice(i, end) as Extract<Op, { type: 'same' }>[];
      const atStart = i === 0;
      const atEnd = end === ops.length;
      if (atStart && atEnd) {
        // Unreachable (added/removed > 0 means a change exists), but
        // keep the whole run rather than dropping content silently.
        for (const s of run) lines.push({ type: 'context', text: s.text, oldNo: s.oldNo, newNo: s.newNo });
      } else if (atStart) {
        for (const s of run.slice(-contextLines)) {
          lines.push({ type: 'context', text: s.text, oldNo: s.oldNo, newNo: s.newNo });
        }
      } else if (atEnd) {
        for (const s of run.slice(0, contextLines)) {
          lines.push({ type: 'context', text: s.text, oldNo: s.oldNo, newNo: s.newNo });
        }
      } else if (run.length <= contextLines * 2) {
        for (const s of run) lines.push({ type: 'context', text: s.text, oldNo: s.oldNo, newNo: s.newNo });
      } else {
        for (const s of run.slice(0, contextLines)) {
          lines.push({ type: 'context', text: s.text, oldNo: s.oldNo, newNo: s.newNo });
        }
        lines.push({ type: 'hunk', text: '···' });
        for (const s of run.slice(-contextLines)) {
          lines.push({ type: 'context', text: s.text, oldNo: s.oldNo, newNo: s.newNo });
        }
      }
      i = end;
    }
  }

  const truncated = lines.length > lineCap;
  return {
    lines: truncated ? lines.slice(0, lineCap) : lines,
    added,
    removed,
    truncated,
  };
}
