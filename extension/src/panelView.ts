// Pure view logic for the sidebar panel: HTML escaping, task-list data
// preparation, a small safe markdown parser, relay-URL resolution, and
// the static webview document. Kept free of the vscode API so it can be
// unit-tested under plain node (see test/panelView.test.ts).
//
// The panel is a conversation view (Codex-extension style): the user's
// instructions and Muse's answers sit in chat bubbles, with a
// chat-style read receipt under the user's bubble and a small muted
// timestamp line above each side's bubble(s). One assistant card
// wraps ONE WHOLE REPLY — every block of a task's answer renders
// inside that task's single card, in order — so one message reads
// as one message however many sections it streams in as. While a
// task is claimed, its accumulated `progress` text streams in
// formatted, append-only at block level: blocks terminated by a
// blank-line boundary are parsed and rendered once (inside the
// card), and only the trailing still-growing block is shown as
// plain text (see splitStreamText / prepareStreamRender). When the
// task lands, the streamed body stays — the tail block is finalised
// in place inside the same card and only a minimal status line
// (state, plus a clamped reason on failure) appears under it
// instead of the body being replaced.
//
// The composer carries a live Markdown preview of the draft: the
// textarea itself stays plain text, and the webview round-trips the
// draft through parseMarkdownLite on the host (the one parser) and
// renders the returned blocks in a strip above the textarea.
//
// Security rules baked in here:
// - The document carries a strict CSP: scripts run only with the
//   per-load nonce, no inline event handlers anywhere.
// - The webview script renders every dynamic string through textContent
//   and DOM APIs, never innerHTML. The few strings the host interpolates
//   into the document itself go through escapeHtml.

export interface TaskItem {
  id: string;
  instruction: string;
  /** Full instruction text (the display `instruction` is preview-capped);
   *  used by the per-message copy button. */
  instructionText: string;
  /**
   * The full instruction pre-parsed into markdown blocks: the user's
   * own bubble renders the Markdown they typed (display only — the
   * relay still receives, and copy/export still use, the raw text).
   */
  instructionBlocks: MdBlock[];
  status: string;
  /** Chat-style read receipt shown under the user's bubble. */
  receipt: ReceiptInfo;
  summary: string;
  /** Progress text accumulated while the task is claimed (may be ''). */
  progress: string;
  /** The text the assistant turn should show (summary or progress). */
  answer: string;
  answerSource: AnswerSource;
  /** `answer` pre-parsed into markdown blocks for the webview. */
  answerBlocks: MdBlock[];
  /**
   * While claimed: the formatted blocks of the progress text that are
   * settled (blank-line terminated). They are a prefix of the final
   * `answerBlocks`, so the webview appends them once and, at
   * completion, only appends the remainder.
   */
  streamSettledBlocks: MdBlock[];
  /** While claimed: the raw text of the trailing, still-growing block. */
  streamTail: string;
  /**
   * Small status line shown under a finished answer: '' for done
   * tasks (the receipt already says it) and while unfinished; for
   * failures, the state plus a clamped reason ("失败 · <reason>").
   */
  answerFooter: string;
  createdAt: string;
  claimedAt: string;
  updatedAt: string;
  /**
   * Chat-style timestamp line shown above the user's bubble: the
   * send time, formatted by formatChatTime; '' = no line.
   */
  userTimeText: string;
  /**
   * Chat-style timestamp line shown above the assistant's card:
   * the read time while the task is claimed, the completion time
   * once it lands; '' = no line (e.g. still queued).
   */
  assistantTimeText: string;
}

export type AnswerSource = 'summary' | 'progress' | 'none';

// ---------------------------------------------------------------------------
// Relay URL resolution — the `museBridge.relayUrl` setting is the single
// source of truth; this helper normalises whatever it holds.
// ---------------------------------------------------------------------------

/** Relay used when the setting is empty or invalid. */
export const DEFAULT_RELAY_URL = 'https://bridge.test.morijiu.cn';

/**
 * Normalise a raw `museBridge.relayUrl` value: trims whitespace, strips
 * trailing slashes, and requires an absolute http(s) URL. Empty or
 * invalid values fall back to DEFAULT_RELAY_URL so the extension always
 * has a usable base URL.
 */
export function resolveRelayUrl(raw: string | undefined | null): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_RELAY_URL;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return DEFAULT_RELAY_URL;
  } catch {
    return DEFAULT_RELAY_URL;
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Read receipts — chat-app style status under the user's bubble.
// ---------------------------------------------------------------------------

export type ReceiptTone = 'muted' | 'active' | 'done' | 'failed';

export interface ReceiptInfo {
  /** Receipt text, e.g. 已发送 / 已读 · 处理中 / 已完成 / 失败. */
  label: string;
  /** Number of check marks to draw (0, 1 or 2). */
  checks: 0 | 1 | 2;
  tone: ReceiptTone;
}

/** Map a task status to its read receipt. Unknown statuses are shown
 *  verbatim with no check marks. */
export function receiptForStatus(status: string): ReceiptInfo {
  switch (status) {
    case 'queued':
      return { label: '已发送', checks: 1, tone: 'muted' };
    case 'claimed':
      return { label: '已读 · 处理中', checks: 2, tone: 'active' };
    case 'done':
      return { label: '已完成', checks: 2, tone: 'done' };
    case 'failed':
      return { label: '失败', checks: 0, tone: 'failed' };
    default:
      return { label: status, checks: 0, tone: 'muted' };
  }
}

// ---------------------------------------------------------------------------
// Streaming + composer helpers
// ---------------------------------------------------------------------------

/**
 * The not-yet-rendered suffix when `next` extends `rendered`: '' when
 * nothing changed, the new tail when `next` is a pure extension, and
 * null when the texts have diverged (caller falls back to a reset —
 * progress is append-only in practice, so this should not happen).
 */
export function appendSuffix(rendered: string, next: string): string | null {
  if (next === rendered) return '';
  if (next.startsWith(rendered)) return next.slice(rendered.length);
  return null;
}

export type ComposerKeyAction = 'send' | 'newline' | 'none';

export interface ComposerKeyEvent {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  /** True during IME composition — Enter then confirms the candidate. */
  isComposing?: boolean;
}

/**
 * Standard chat keyboard behaviour for the composer: plain Enter sends,
 * Shift+Enter and Ctrl/Cmd+Enter insert a newline, everything else is
 * left to the textarea.
 */
export function composerKeyAction(e: ComposerKeyEvent): ComposerKeyAction {
  if (e.key !== 'Enter' || e.isComposing) return 'none';
  if (e.shiftKey || e.ctrlKey || e.metaKey) return 'newline';
  return 'send';
}

/**
 * True when the composer holds something sendable: any non-whitespace
 * content. Empty or whitespace-only text can never become a task —
 * the webview greys the send button out on this predicate (and its
 * send path no-ops), and the host re-checks before submitting.
 */
export function canSend(text: string): boolean {
  return typeof text === 'string' && text.trim().length > 0;
}

// ---------------------------------------------------------------------------
// Markdown-lite: a deliberately small block/inline model. The webview
// turns these blocks into DOM nodes with textContent, so nothing in the
// source text can ever become markup.
// ---------------------------------------------------------------------------

export type MdSpan =
  | { kind: 'text' | 'bold' | 'italic' | 'strike' | 'code'; text: string }
  | { kind: 'link' | 'image'; text: string; href: string };

/** Column alignment from a pipe-table separator cell. */
export type MdAlign = 'left' | 'center' | 'right';

/** One list item; `sub` carries a single level of nested items
 *  (deeper indentation is clamped into it). */
export interface MdListItem {
  spans: MdSpan[];
  sub?: { ordered: boolean; items: MdSpan[][] };
  /** Task-list item ("- [ ]" / "- [x]"): rendered with a checkbox. */
  task?: boolean;
  checked?: boolean;
}

export type MdBlock =
  | { kind: 'heading'; level: number; spans: MdSpan[] }
  | { kind: 'paragraph'; spans: MdSpan[] }
  | { kind: 'code'; text: string }
  | { kind: 'list'; ordered: boolean; items: MdListItem[] }
  | { kind: 'table'; header: MdSpan[][]; aligns: (MdAlign | undefined)[]; rows: MdSpan[][][] }
  | { kind: 'quote'; blocks: MdBlock[] }
  | { kind: 'hr' };

/**
 * Try to parse a "[label](url)" construct whose '[' sits at `open`
 * (for images, `open` points at the '!' of "![label](url)"). Returns
 * the label, the URL and the index just past the closing ')' — or
 * null when the shape doesn't parse. Scheme filtering is the
 * caller's job.
 */
function parseLinkTarget(
  text: string,
  open: number,
): { label: string; url: string; end: number } | null {
  const bracket = text.indexOf('](', open);
  if (bracket === -1) return null;
  const close = text.indexOf(')', bracket + 2);
  if (close === -1) return null;
  const labelStart = text[open] === '!' ? open + 2 : open + 1;
  return {
    label: text.slice(labelStart, bracket),
    url: text.slice(bracket + 2, close).trim(),
    end: close + 1,
  };
}

const LINKABLE_SCHEME = /^https?:\/\//i;

/**
 * Split a line into inline spans: text, **bold**, *italic* /
 * _italic_, ~~strike~~, `code`, [text](url) links and ![alt](url)
 * images. Only http/https URLs become link/image spans — any other
 * scheme (javascript:, data:, file:, …) stays literal text, so a
 * rendered link can never navigate anywhere but the web. Unmatched
 * markers stay literal text.
 */
export function parseInline(text: string): MdSpan[] {
  const spans: MdSpan[] = [];
  let buf = '';
  const flush = (): void => {
    if (buf) {
      spans.push({ kind: 'text', text: buf });
      buf = '';
    }
  };
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('**', i)) {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        spans.push({ kind: 'bold', text: text.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }
    if (text.startsWith('~~', i)) {
      const end = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        flush();
        spans.push({ kind: 'strike', text: text.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        spans.push({ kind: 'code', text: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (text.startsWith('![', i)) {
      const target = parseLinkTarget(text, i);
      if (target && LINKABLE_SCHEME.test(target.url)) {
        flush();
        spans.push({ kind: 'image', text: target.label, href: target.url });
        i = target.end;
        continue;
      }
    }
    if (text[i] === '[') {
      const target = parseLinkTarget(text, i);
      if (target && LINKABLE_SCHEME.test(target.url)) {
        flush();
        spans.push({ kind: 'link', text: target.label, href: target.url });
        i = target.end;
        continue;
      }
    }
    if (text[i] === '*') {
      const end = text.indexOf('*', i + 1);
      if (end > i + 1) {
        flush();
        spans.push({ kind: 'italic', text: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (text[i] === '_') {
      // Underscore emphasis only counts at word boundaries, so
      // snake_case identifiers are left alone.
      const prevOk = i === 0 || !/[A-Za-z0-9]/.test(text[i - 1]);
      const end = prevOk ? text.indexOf('_', i + 1) : -1;
      if (end > i + 1 && (end + 1 >= text.length || !/[A-Za-z0-9]/.test(text[end + 1]))) {
        flush();
        spans.push({ kind: 'italic', text: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    buf += text[i];
    i += 1;
  }
  flush();
  return spans;
}

/**
 * Split one pipe-table row into trimmed cell texts: one optional
 * leading and one optional trailing pipe are stripped, the rest is
 * split on '|'. ("| a | b |" and "a | b" both give ["a", "b"].)
 */
export function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((cell) => cell.trim());
}

/**
 * Parse a pipe-table separator row ("|---|:---:|---:|") into the
 * per-column alignments it declares (leading colon = left, trailing
 * colon = right, both = center, neither = undefined). Returns null
 * when any cell is not dashes-with-optional-colons — i.e. the line
 * is not a separator row and no table starts here.
 */
export function parseTableSeparator(line: string): (MdAlign | undefined)[] | null {
  const cells = splitTableRow(line);
  if (!cells.length) return null;
  const aligns: (MdAlign | undefined)[] = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : undefined);
  }
  return aligns;
}

/** Parse markdown-lite into blocks: ATX headings, fenced code blocks,
 *  grouped list items (one nesting level, task-list markers), pipe
 *  tables, blockquotes, horizontal rules, and paragraphs (soft line
 *  breaks preserved). A pipe block only becomes a table when its
 *  header row is followed by a valid separator row of the same width;
 *  otherwise the lines fall back to ordinary paragraph text. */
export function parseMarkdownLite(text: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let para: string[] = [];
  let list: { ordered: boolean; baseIndent: number; items: MdListItem[] } | undefined;
  let code: string[] | undefined;

  const flushPara = (): void => {
    if (para.length) {
      blocks.push({ kind: 'paragraph', spans: parseInline(para.join('\n')) });
      para = [];
    }
  };
  const flushList = (): void => {
    if (list) {
      blocks.push({ kind: 'list', ordered: list.ordered, items: list.items });
      list = undefined;
    }
  };

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (code) {
      if (/^\s*```/.test(line)) {
        blocks.push({ kind: 'code', text: code.join('\n') });
        code = undefined;
      } else {
        code.push(line);
      }
      continue;
    }
    if (/^\s*```/.test(line)) {
      flushPara();
      flushList();
      code = [];
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      blocks.push({ kind: 'heading', level: heading[1].length, spans: parseInline(heading[2]) });
      continue;
    }
    // Blockquote: a run of consecutive ">" lines forms one quote
    // block; the stripped inner text is parsed recursively, so
    // paragraphs, lists etc. work inside quotes. A bare ">" line is
    // a blank line inside the quote (it keeps the run — and the
    // stream splitter's blank-line accounting — intact).
    const quoteLine = /^\s*>\s?(.*)$/.exec(line);
    if (quoteLine) {
      flushPara();
      flushList();
      const inner: string[] = [quoteLine[1]];
      while (li + 1 < lines.length) {
        const next = /^\s*>\s?(.*)$/.exec(lines[li + 1]);
        if (!next) break;
        inner.push(next[1]);
        li += 1;
      }
      blocks.push({ kind: 'quote', blocks: parseMarkdownLite(inner.join('\n')) });
      continue;
    }
    // Horizontal rule: 3+ of the same -, * or _ (spaces allowed
    // between). Checked before list items so "- - -" is a rule.
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flushPara();
      flushList();
      blocks.push({ kind: 'hr' });
      continue;
    }
    const itemMatch = /^(\s*)([-*]|\d+[.)])\s+(.*)$/.exec(line);
    if (itemMatch) {
      flushPara();
      const indent = itemMatch[1].replace(/\t/g, '    ').length;
      const ordered = /\d/.test(itemMatch[2]);
      let itemText = itemMatch[3];
      // Task-list marker: "- [ ] …" / "- [x] …" renders as a
      // checkbox item; the marker is not part of the text.
      let taskChecked: boolean | undefined;
      const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(itemText);
      if (taskMatch) {
        taskChecked = taskMatch[1] !== ' ';
        itemText = taskMatch[2];
      }
      const item: MdListItem = { spans: parseInline(itemText) };
      if (taskChecked !== undefined) {
        item.task = true;
        item.checked = taskChecked;
      }
      if (!list) list = { ordered, baseIndent: indent, items: [] };
      if (indent > list.baseIndent && list.items.length) {
        // One level of nesting: the item joins the previous item's
        // sub-list (whose flavour comes from its first item). Any
        // deeper indentation clamps into this same level.
        const parent = list.items[list.items.length - 1];
        if (!parent.sub) parent.sub = { ordered, items: [] };
        parent.sub.items.push(item.spans);
      } else {
        if (list.ordered !== ordered) {
          flushList();
          list = { ordered, baseIndent: indent, items: [] };
        }
        list.items.push(item);
      }
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    // Pipe table: this line is the header row and the NEXT line is a
    // separator row of the same width. Body rows follow until a
    // blank line or a line without a pipe; short rows are padded and
    // long rows truncated to the header width. Without a valid
    // separator the lines stay ordinary paragraph text.
    if (line.includes('|') && li + 1 < lines.length) {
      const aligns = parseTableSeparator(lines[li + 1]);
      const headerCells = aligns ? splitTableRow(line) : [];
      if (aligns && aligns.length === headerCells.length) {
        flushPara();
        flushList();
        const header = headerCells.map((cell) => parseInline(cell));
        const rows: MdSpan[][][] = [];
        li += 2;
        while (li < lines.length && lines[li].trim() && lines[li].includes('|')) {
          const cells = splitTableRow(lines[li]);
          const row: MdSpan[][] = [];
          for (let c = 0; c < header.length; c++) row.push(parseInline(cells[c] ?? ''));
          rows.push(row);
          li += 1;
        }
        li -= 1; // the for-loop increment moves past the last row
        blocks.push({ kind: 'table', header, aligns, rows });
        continue;
      }
    }
    flushList();
    para.push(line);
  }
  if (code) blocks.push({ kind: 'code', text: code.join('\n') });
  flushPara();
  flushList();
  return blocks;
}

// ---------------------------------------------------------------------------
// Streaming render: formatted, append-only at block level
// ---------------------------------------------------------------------------

/**
 * Split accumulated progress text into the part that can no longer
 * change and the trailing part that is still growing.
 *
 * Progress only ever grows by appending, and relay-joined sections are
 * separated by exactly one blank line. Everything up to and including
 * the LAST blank line that sits outside a fenced code block is
 * `settled`: parsing it yields blocks that any future append leaves
 * untouched (the parser is back in its ground state at a blank-line
 * boundary, and an unclosed fence swallows its blank lines, so they
 * never count as boundaries). The remainder is the `tail` — the one
 * block still being written, shown as plain text until it settles.
 *
 * Pipe tables are safe under the same rule: a table's rows are all
 * non-blank lines (a blank line ends the table by definition, in the
 * settled parse and the final parse alike), so a blank-line boundary
 * can never fall inside a table — a table settles whole, once its
 * terminating blank line lands, or at completion when the host parses
 * the full text. It is never split across settled and tail.
 * Blockquotes are safe the same way: every line of a quote run
 * starts with ">" (a bare ">" line is the quote's internal blank
 * line and is itself non-blank), so a run never straddles the
 * boundary either — it settles whole or stays in the tail whole.
 */
export function splitStreamText(text: string): { settled: string; tail: string } {
  const norm = text.replace(/\r\n/g, '\n');
  if (!norm) return { settled: '', tail: '' };
  const rawLines = norm.split('\n');
  // A trailing "\n" leaves an empty artifact element that is not a
  // real line; drop it so it can't masquerade as a blank line (a lone
  // trailing newline does NOT settle a paragraph — the next append
  // continues it).
  const lines = norm.endsWith('\n') ? rawLines.slice(0, -1) : rawLines;
  let inFence = false;
  let boundaryEnd = 0; // char offset just past the last settled blank line
  let offset = 0;
  for (const line of lines) {
    const lineEnd = offset + line.length + 1; // +1 for the '\n'
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    } else if (!inFence && !line.trim()) {
      boundaryEnd = lineEnd;
    }
    offset = lineEnd;
  }
  if (!boundaryEnd) return { settled: '', tail: norm };
  return { settled: norm.slice(0, boundaryEnd), tail: norm.slice(boundaryEnd) };
}

export interface StreamRender {
  /** Formatted blocks parsed from the settled part of the text. */
  settledBlocks: MdBlock[];
  /** Raw text of the trailing, still-growing block ('' when none). */
  tail: string;
}

/**
 * Prepare one streaming update for `text`: the settled part parsed
 * into markdown blocks (rendered once, formatted — headings, lists,
 * code fences and indentation intact) plus the raw growing tail.
 * Because the settled text ends at a blank-line boundary, its blocks
 * are always a prefix of parsing the full final text.
 */
export function prepareStreamRender(text: string): StreamRender {
  const { settled, tail } = splitStreamText(text);
  return { settledBlocks: settled ? parseMarkdownLite(settled) : [], tail };
}

export interface BlockAppendPlan {
  /** True when the already-rendered blocks cannot be a prefix of the
   *  new ones (caller clears and re-renders from `appendFrom`). */
  reset: boolean;
  /** Index of the first block that still needs rendering. */
  appendFrom: number;
}

/**
 * Decide how a webview turn that has already rendered `renderedCount`
 * formatted blocks should absorb a fresh parse of `nextCount` blocks:
 * append only the blocks past the ones on screen; if the new parse is
 * somehow shorter (texts are append-only, so this means state was
 * reset elsewhere), fall back to a full re-render.
 */
export function planBlockAppend(renderedCount: number, nextCount: number): BlockAppendPlan {
  if (nextCount < renderedCount) return { reset: true, appendFrom: 0 };
  return { reset: false, appendFrom: renderedCount };
}

/**
 * Next state of a code block's 自动换行 (wrap) toggle: a pure negation,
 * kept here so the toggling rule the webview mirrors is unit-tested.
 * Code blocks start unwrapped (pre + horizontal scroll); one click
 * wraps, the next unwraps.
 */
export function nextCodeWrap(wrapped: boolean): boolean {
  return !wrapped;
}

/**
 * Clamp a manually dragged composer height (px): at least ~3 rows
 * (64px), at most 60% of the panel height. The webview mirrors this
 * for its drag handle; kept here so the bounds are unit-tested.
 */
export function clampComposerHeight(px: number, panelHeight: number): number {
  const min = 64;
  const max = Math.max(min, Math.floor(panelHeight * 0.6));
  if (!Number.isFinite(px)) return min;
  return Math.min(max, Math.max(min, Math.round(px)));
}

// ---------------------------------------------------------------------------
// Task preparation
// ---------------------------------------------------------------------------

const INSTRUCTION_PREVIEW_CAP = 200;
const ANSWER_CAP = 20_000;
const TASK_LIST_CAP = 50;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function capText(value: string, cap: number): string {
  return value.length > cap ? `${value.slice(0, cap)}…` : value;
}

/**
 * Which text an assistant turn shows as its body: while a task is
 * claimed, the streaming progress; once it finishes, the accumulated
 * progress stays as the body (the user watched it being written — it
 * is never swapped out), and the result summary only takes over when
 * nothing was streamed. Underneath sits only a minimal status line
 * (see completionFooter) — the summary is not repeated there.
 */
export function displayAnswer(
  status: string,
  summary: string,
  progress: string,
): { source: AnswerSource; text: string } {
  if (status === 'done' || status === 'failed') {
    if (progress) return { source: 'progress', text: progress };
    if (summary) return { source: 'summary', text: summary };
    return { source: 'none', text: '' };
  }
  if (status === 'claimed' && progress) return { source: 'progress', text: progress };
  return { source: 'none', text: '' };
}

/** Max characters of a failure reason kept in the completion footer. */
export const FOOTER_REASON_CAP = 80;

/**
 * The small status line under a finished answer — deliberately
 * minimal. A done task gets NO footer at all: the read receipt under
 * the user's bubble already conveys completion, so a "完成" line
 * after every answer was pure noise. For a failed task the reason
 * matters, so it is carried — clamped to FOOTER_REASON_CAP
 * characters with an ellipsis — but only when the streamed body is
 * what is shown; when nothing was streamed the summary already IS
 * the body, and the footer is just the state ("失败").
 */
export function completionFooter(status: string, summary: string, progress: string): string {
  if (status === 'done') return '';
  if (status !== 'failed') return '';
  if (!progress || !summary || summary === progress) return '失败';
  const reason =
    summary.length > FOOTER_REASON_CAP ? `${summary.slice(0, FOOTER_REASON_CAP)}…` : summary;
  return `失败 · ${reason}`;
}

// ---------------------------------------------------------------------------
// Chat timestamps — WeChat-style: a small muted time line sits above
// each side's bubble(s), always visible, no hover interaction. Same
// day shows just "HH:mm"; anything older shows "M月D日 HH:mm".
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Format an ISO timestamp chat-style in the viewer's local time:
 * "HH:mm" when the timestamp falls on the same local day as `now`,
 * "M月D日 HH:mm" otherwise. Returns '' for empty or unparseable
 * input so callers can simply omit the line.
 */
export function formatChatTime(iso: string, now: Date = new Date()): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

/** Timestamp line for the user's turn: when the task was sent. */
export function userChatTime(createdAt: string, now: Date = new Date()): string {
  return formatChatTime(createdAt, now);
}

/**
 * Timestamp line for the assistant's turn: while the task is claimed,
 * the time Muse picked it up (claimed_at); once it lands, the
 * completion time (updated_at). '' when nothing meaningful exists
 * yet (e.g. still queued).
 */
export function assistantChatTime(
  status: string,
  claimedAt: string,
  updatedAt: string,
  now: Date = new Date(),
): string {
  if (status === 'done' || status === 'failed') return formatChatTime(updatedAt, now);
  if (status === 'claimed') return formatChatTime(claimedAt, now);
  return '';
}

/**
 * Normalise raw relay tasks into render-ready items: newest first,
 * instruction previews capped, result summary and streaming progress
 * lifted out, and the visible answer pre-parsed into markdown blocks.
 * Unknown or malformed entries are dropped rather than rendered.
 */
export function prepareTaskItems(
  tasks: unknown,
  cap: number = TASK_LIST_CAP,
  now: Date = new Date(),
): TaskItem[] {
  if (!Array.isArray(tasks)) return [];
  const items: TaskItem[] = [];
  for (const raw of tasks) {
    if (!raw || typeof raw !== 'object') continue;
    const t = raw as Record<string, unknown>;
    const id = asString(t.id);
    if (!id) continue;
    const result =
      t.result && typeof t.result === 'object' ? (t.result as Record<string, unknown>) : {};
    const status = asString(t.status) || 'unknown';
    const summary = capText(asString(result.summary), ANSWER_CAP);
    const progress = capText(asString(t.progress), ANSWER_CAP);
    const answer = displayAnswer(status, summary, progress);
    const stream =
      status === 'claimed' && progress
        ? prepareStreamRender(progress)
        : { settledBlocks: [] as MdBlock[], tail: '' };
    const createdAt = asString(t.created_at);
    const claimedAt = asString(t.claimed_at);
    const updatedAt = asString(t.updated_at);
    items.push({
      id,
      instruction: capText(asString(t.instruction), INSTRUCTION_PREVIEW_CAP),
      instructionText: asString(t.instruction),
      instructionBlocks: parseMarkdownLite(asString(t.instruction)),
      status,
      receipt: receiptForStatus(status),
      summary,
      progress,
      answer: answer.text,
      answerSource: answer.source,
      answerBlocks: answer.text ? parseMarkdownLite(answer.text) : [],
      streamSettledBlocks: stream.settledBlocks,
      streamTail: stream.tail,
      answerFooter: completionFooter(status, summary, progress),
      createdAt,
      claimedAt,
      updatedAt,
      userTimeText: userChatTime(createdAt, now),
      assistantTimeText: assistantChatTime(status, claimedAt, updatedAt, now),
    });
  }
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return items.slice(0, Math.max(0, cap));
}

/** prepareTaskItems is newest-first; a conversation reads oldest-first.
 *  Returns a copy — the input is not mutated. */
export function toConversationOrder(items: TaskItem[]): TaskItem[] {
  return [...items].reverse();
}

/**
 * Compose the whole conversation as one Markdown document: for each
 * task (expected in conversation order, oldest first) a "## 我"
 * section with the full instruction and a "## Muse" section with
 * the full answer text, skipping whichever side has no content — and
 * tasks with neither. Returns '' when there is nothing to copy.
 */
export function buildConversationMarkdown(items: TaskItem[]): string {
  const parts: string[] = [];
  for (const item of items) {
    const instruction = item.instructionText || item.instruction;
    if (instruction && instruction.trim()) parts.push(`## 我\n\n${instruction}`);
    if (item.answer && item.answer.trim()) parts.push(`## Muse\n\n${item.answer}`);
  }
  return parts.length ? `${parts.join('\n\n')}\n` : '';
}

// ---------------------------------------------------------------------------
// Polling + scrolling decisions
// ---------------------------------------------------------------------------

export const POLL_FAST_MS = 2_000;
export const POLL_SLOW_MS = 5_000;

/** A task is in progress while Muse has claimed it and is streaming. */
export function hasInProgressTask(tasks: Array<{ status: string }>): boolean {
  return tasks.some((t) => t.status === 'claimed');
}

/** Poll fast while any task is in progress, slow otherwise. */
export function pollIntervalMs(tasks: Array<{ status: string }>): number {
  return hasInProgressTask(tasks) ? POLL_FAST_MS : POLL_SLOW_MS;
}

/** True when a scrollable element is close enough to its bottom that
 *  streaming updates should keep it pinned there. */
export function isNearBottom(
  metrics: { scrollTop: number; scrollHeight: number; clientHeight: number },
  thresholdPx = 48,
): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= thresholdPx;
}

/** Human label for a connection state, shared by host and webview. */
export function connStateLabel(state: string): string {
  switch (state) {
    case 'connected':
      return 'Connected';
    case 'connecting':
      return 'Connecting…';
    case 'pending':
      return 'Waiting for approval';
    case 'not-configured':
      return 'Not configured';
    default:
      return 'Offline';
  }
}

// ---------------------------------------------------------------------------
// Webview document
// ---------------------------------------------------------------------------

const ICON_REFRESH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
const ICON_GEAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>';
const ICON_POWER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v10"/><path d="M18.36 6.64a9 9 0 1 1-12.72 0"/></svg>';
const ICON_SEND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>';
const ICON_COPY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

export function buildPanelHtml(nonce: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  :root {
    /* Answer spacing scale — tune the whole panel's rhythm here. */
    --space-para: 8px;          /* gap after a paragraph */
    --space-heading: 14px;      /* gap above a top-level heading */
    --space-heading-low: 12px;  /* gap above a lower-level heading */
    --space-heading-below: 4px; /* gap below any heading */
    --space-block: 8px;         /* gap after a block (code) / code padding */
    --space-list-after: 6px;    /* gap after a list */
    --space-item: 2px;          /* gap between list items */
    --answer-line-height: 1.55; /* answer body text (and streaming tail) */
  }
  html, body { height: 100%; }
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); margin: 0; padding: 0; display: flex; flex-direction: column; line-height: 1.45; }
  header { display: flex; align-items: center; gap: 7px; padding: 7px 10px; border-bottom: 1px solid var(--vscode-sideBar-border, var(--vscode-panel-border, rgba(128,128,128,0.25))); flex: none; }
  header .title { font-weight: 600; }
  header .conn { color: var(--vscode-descriptionForeground); font-size: 0.9em; display: flex; align-items: center; gap: 5px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-disabledForeground); flex: none; }
  .dot.connected { background: var(--vscode-testing-iconPassed, #3fb27f); }
  .dot.connecting { background: var(--vscode-editorWarning-foreground, #cca700); }
  header .spacer { flex: 1; }
  .icon-btn { background: transparent; border: none; color: var(--vscode-foreground); width: 24px; height: 24px; border-radius: 5px; cursor: pointer; display: flex; align-items: center; justify-content: center; padding: 0; opacity: 0.85; }
  .icon-btn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.2)); opacity: 1; }
  .icon-btn svg { width: 15px; height: 15px; }
  .meta { padding: 6px 12px 12px; color: var(--vscode-descriptionForeground); font-size: 0.85em; overflow-wrap: break-word; }
  #stream { flex: 1; overflow-y: auto; padding: 2px 12px 12px; }
  .convo { margin-bottom: 14px; }
  .turn { display: flex; position: relative; }
  .copy-btn { position: absolute; top: 2px; z-index: 2; width: 22px; height: 22px; border-radius: 5px; border: 1px solid var(--vscode-editorHoverWidget-border, rgba(128,128,128,0.35)); background: var(--vscode-editorWidget-background); color: var(--vscode-foreground); cursor: pointer; display: flex; align-items: center; justify-content: center; padding: 0; opacity: 0; transition: opacity 0.15s ease; }
  .copy-btn svg { width: 12px; height: 12px; }
  .turn:hover .copy-btn, .copy-btn:focus-visible { opacity: 0.95; }
  .turn.user .copy-btn { left: 0; }
  .turn.assistant .copy-btn { right: 0; }
  .copy-btn.copied { opacity: 1; color: var(--vscode-testing-iconPassed, #3fb27f); }
  .icon-btn.copied { color: var(--vscode-testing-iconPassed, #3fb27f); opacity: 1; }
  /* Every copy button's visible content lives in a persistent inner
     label span: the copied-flash swaps only the span's content, so
     the button element (and its listener) survives the flash, and
     the check glyph is pinned to button scale — an un-sized
     viewBox-only svg would render at the default replaced-element
     size and the button would effectively vanish. */
  .btn-label { display: inline-flex; align-items: center; justify-content: center; }
  .copy-btn .btn-label svg, .code-act .btn-label svg { width: 12px; height: 12px; }
  .turn.user { justify-content: flex-end; }
  .turn.assistant { flex-direction: column; align-items: flex-start; margin-top: 2px; }
  .time-line { text-align: center; color: var(--vscode-descriptionForeground); font-size: 0.8em; margin: 2px 0 5px; }
  .bubble { border-radius: 12px; padding: 7px 11px; max-width: 88%; white-space: pre-wrap; overflow-wrap: break-word; }
  .user-bubble { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-bottom-right-radius: 4px; white-space: normal; max-width: 92%; }
  /* One card per task wraps the WHOLE reply: the input-background
     surface (a surface that differs from the side bar on light and
     dark themes) plus a defining border even where the colours
     happen to be close. Full conversation width, 4px right margin
     to clear the scrollbar. Blocks inside flow with the normal
     .answer spacing — no per-block card of their own. */
  .assistant-card { background: var(--vscode-input-background); border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35)); border-radius: 10px; border-bottom-left-radius: 4px; padding: 8px 10px; align-self: stretch; margin-right: 4px; }
  /* The streaming tail follows the settled blocks inside the card;
     give it the paragraph gap once any block is on screen. */
  .assistant-card .answer:not(:empty) ~ .stream-text { margin-top: var(--space-para); }
  .receipt { display: flex; align-items: center; justify-content: flex-end; gap: 4px; margin-top: 3px; font-size: 0.8em; color: var(--vscode-descriptionForeground); }
  .receipt .checks { display: inline-flex; align-items: center; }
  .receipt .checks svg { width: 12px; height: 12px; }
  .receipt .checks svg + svg { margin-left: -8px; }
  .receipt.active { color: var(--vscode-focusBorder); }
  .receipt.done { color: var(--vscode-testing-iconPassed, #3fb27f); }
  .receipt.failed { color: var(--vscode-errorForeground); }
  .stream-text { white-space: pre-wrap; overflow-wrap: break-word; line-height: var(--answer-line-height); }
  .answer-footer { margin-top: 6px; font-size: 0.85em; color: var(--vscode-descriptionForeground); white-space: pre-wrap; overflow-wrap: break-word; }
  .activity { display: none; align-items: center; gap: 6px; margin-left: 5px; vertical-align: baseline; }
  .activity.on { display: inline-flex; }
  .pulse-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--vscode-focusBorder); animation: pulse 1.2s ease-in-out infinite; flex: none; }
  @keyframes pulse { 0%, 100% { opacity: 0.25; } 50% { opacity: 1; } }
  .dots span { animation: blink 1.2s infinite; }
  .dots span:nth-child(2) { animation-delay: 0.2s; }
  .dots span:nth-child(3) { animation-delay: 0.4s; }
  @keyframes blink { 0%, 60%, 100% { opacity: 0.15; } 30% { opacity: 1; } }
  .answer { line-height: var(--answer-line-height); }
  .answer p { margin: 0 0 var(--space-para); white-space: pre-wrap; overflow-wrap: break-word; }
  .answer h3 { margin: var(--space-heading) 0 var(--space-heading-below); font-size: 1.05em; }
  .answer h4, .answer h5, .answer h6 { margin: var(--space-heading-low) 0 var(--space-heading-below); font-size: 1.02em; }
  .answer > :first-child { margin-top: 0; }
  .answer > :last-child { margin-bottom: 0; }
  .answer ul, .answer ol { margin: 0 0 var(--space-list-after); padding-left: 20px; }
  .answer ul ul, .answer ol ol, .answer ul ol, .answer ol ul { margin-bottom: 0; }
  .answer li { margin: var(--space-item) 0; }
  .answer code { font-family: var(--vscode-editor-font-family); font-size: 0.92em; background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.18)); padding: 0 3px; border-radius: 3px; white-space: nowrap; }
  .code-wrap { position: relative; margin: 0 0 var(--space-block); }
  .answer pre { background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.14)); border-radius: 6px; padding: var(--space-block) 10px; overflow-x: auto; white-space: pre; margin: 0; }
  .answer pre code { background: transparent; padding: 0; white-space: pre; }
  .code-wrap.wrapped pre, .code-wrap.wrapped pre code { white-space: pre-wrap; }
  .code-actions { position: absolute; top: 4px; right: 4px; display: flex; gap: 4px; opacity: 0; transition: opacity 0.15s ease; z-index: 2; }
  .code-wrap:hover .code-actions, .code-actions:focus-within { opacity: 1; }
  .code-act { font: inherit; font-size: 0.78em; line-height: 1.2; padding: 3px 7px; border-radius: 5px; border: 1px solid var(--vscode-editorHoverWidget-border, rgba(128,128,128,0.35)); background: var(--vscode-editorWidget-background); color: var(--vscode-foreground); cursor: pointer; }
  .code-act.on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .code-act.copied { color: var(--vscode-testing-iconPassed, #3fb27f); }
  .table-wrap { overflow-x: auto; margin: 0 0 var(--space-block); }
  .answer table { border-collapse: collapse; width: max-content; }
  .answer th, .answer td { border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35)); padding: 4px 8px; text-align: left; overflow-wrap: break-word; }
  .answer th { background: var(--vscode-editorWidget-background, rgba(128,128,128,0.14)); font-weight: 600; }
  .answer blockquote { margin: 0 0 var(--space-block); padding: 6px 10px; border-radius: 6px; background: var(--vscode-textBlockQuote-background, rgba(128,128,128,0.10)); color: var(--vscode-textBlockQuote-foreground, var(--vscode-descriptionForeground)); }
  .answer blockquote > :first-child { margin-top: 0; }
  .answer blockquote > :last-child { margin-bottom: 0; }
  .answer hr { border: none; border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35)); margin: var(--space-block) 0; }
  .answer a { color: var(--vscode-textLink-foreground); text-decoration: none; cursor: pointer; }
  .answer a:hover { color: var(--vscode-textLink-activeForeground, var(--vscode-textLink-foreground)); text-decoration: underline; }
  .answer li.task { list-style: none; }
  .answer li.task input { margin: 0 5px 0 -17px; vertical-align: -2px; }
  .empty { color: var(--vscode-descriptionForeground); padding: 8px 2px; }
  .load-error { color: var(--vscode-errorForeground); margin-bottom: 10px; }
  footer { flex: none; padding: 0 10px 10px; }
  .composer { border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.4)); border-radius: 10px; background: var(--vscode-input-background); padding: 7px 8px 6px; }
  .composer:focus-within { border-color: var(--vscode-focusBorder); }
  .composer textarea { width: 100%; box-sizing: border-box; border: none; background: transparent; color: var(--vscode-input-foreground); resize: none; font-family: inherit; font-size: inherit; line-height: 1.4; padding: 0; }
  /* Live Markdown preview of the draft: sits above the textarea
     inside the composer, capped at ~38% of the panel height with
     its own scroll; hidden while the draft is empty. */
  .composer-preview { max-height: 38vh; overflow-y: auto; border-bottom: 1px solid var(--vscode-input-border, rgba(128,128,128,0.25)); padding: 2px 2px 7px; margin-bottom: 7px; }
  .drag-handle { height: 8px; margin: -3px 0 3px; cursor: ns-resize; display: flex; align-items: center; justify-content: center; touch-action: none; }
  .drag-handle::after { content: ''; width: 36px; height: 3px; border-radius: 999px; background: var(--vscode-descriptionForeground); opacity: 0.35; transition: opacity 0.15s ease; }
  .drag-handle:hover::after, .drag-handle.dragging::after { opacity: 0.85; }
  .composer textarea:focus { outline: none; }
  .composer-row { display: flex; align-items: center; gap: 8px; margin-top: 5px; }
  .chip { font-size: 0.85em; color: var(--vscode-descriptionForeground); background: rgba(128,128,128,0.16); border-radius: 999px; padding: 1px 8px; max-width: 52%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .composer-row .hint { color: var(--vscode-descriptionForeground); font-size: 0.8em; flex: 1; text-align: right; }
  .send-btn { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; width: 26px; height: 26px; border-radius: 50%; cursor: pointer; display: flex; align-items: center; justify-content: center; padding: 0; flex: none; }
  .send-btn:hover { background: var(--vscode-button-hoverBackground); }
  .send-btn:disabled { background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.2)); color: var(--vscode-disabledForeground, var(--vscode-descriptionForeground)); cursor: default; pointer-events: none; }
  .send-btn svg { width: 14px; height: 14px; }
  .error { color: var(--vscode-errorForeground); margin-top: 6px; white-space: pre-wrap; }
  .notice { display: flex; align-items: flex-start; gap: 8px; padding: 6px 10px; font-size: 0.92em; background: var(--vscode-editorWidget-background); border-bottom: 1px solid var(--vscode-sideBar-border, var(--vscode-panel-border, rgba(128,128,128,0.25))); flex: none; }
  .notice.error { color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground, var(--vscode-editorWidget-background)); border-bottom-color: var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground)); }
  .notice .notice-text { flex: 1; white-space: pre-wrap; overflow-wrap: break-word; padding-top: 2px; }
  .notice .icon-btn svg { width: 13px; height: 13px; }
</style>
</head>
<body>
  <header>
    <span class="dot" id="dot"></span>
    <span class="title">Muse Bridge</span>
    <span class="conn" id="statusText">…</span>
    <span class="spacer"></span>
    <button class="icon-btn" id="copyAllBtn" title="Copy conversation"><span class="btn-label">${ICON_COPY}</span></button>
    <button class="icon-btn" id="refreshBtn" title="Refresh">${ICON_REFRESH}</button>
    <button class="icon-btn" id="settingsBtn" title="Muse Bridge settings">${ICON_GEAR}</button>
    <button class="icon-btn" id="toggleBtn" title="Connect">${ICON_POWER}</button>
  </header>
  <div class="meta" id="metaLine" style="display:none"></div>
  <div class="notice" id="notice" style="display:none">
    <span class="notice-text" id="noticeText"></span>
    <button class="icon-btn" id="noticeClose" title="Dismiss">${ICON_CLOSE}</button>
  </div>
  <main id="stream"></main>
  <footer>
    <div class="composer">
      <div class="drag-handle" id="dragHandle" title="拖动调整输入框高度"></div>
      <div class="composer-preview" id="composerPreview" style="display:none"><div class="answer" id="composerPreviewBody"></div></div>
      <textarea id="instruction" rows="1" placeholder="Ask Muse to work on this workspace…"></textarea>
      <div class="composer-row">
        <span class="chip" id="contextChip">No active file</span>
        <span class="hint">Enter 发送 · Shift+Enter 换行</span>
        <button class="send-btn" id="sendBtn" title="Send to Muse" disabled>${ICON_SEND}</button>
      </div>
    </div>
    <div class="error" id="error"></div>
  </footer>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const dot = document.getElementById('dot');
  const statusText = document.getElementById('statusText');
  const metaLine = document.getElementById('metaLine');
  const stream = document.getElementById('stream');
  const textarea = document.getElementById('instruction');
  const sendBtn = document.getElementById('sendBtn');
  const errorBox = document.getElementById('error');
  const contextChip = document.getElementById('contextChip');
  const dragHandle = document.getElementById('dragHandle');
  const previewBox = document.getElementById('composerPreview');
  const previewBody = document.getElementById('composerPreviewBody');
  const toggleBtn = document.getElementById('toggleBtn');
  const noticeBox = document.getElementById('notice');
  const noticeText = document.getElementById('noticeText');
  let configured = false;
  let connState = 'offline';
  let sending = false;
  let pairingPending = false;

  // Mirror of canSend in the host's panelView.ts: only non-whitespace
  // composer text is sendable. The send button greys out on this and
  // the send path itself no-ops, so an empty task can never be posted.
  function canSend(text) {
    return !!text && text.trim().length > 0;
  }

  function updateSendBtn() {
    sendBtn.disabled = !configured || sending || pairingPending || !canSend(textarea.value);
  }

  // Host-originated feedback (task outcomes, connection and pairing
  // errors) arrives as a 'notice' message and renders here as a
  // dismissible inline bar — the panel is the UI now, not OS toasts.
  function showNotice(text, tone) {
    noticeText.textContent = text || '';
    noticeBox.className = 'notice' + (tone === 'error' ? ' error' : '');
    noticeBox.style.display = text ? '' : 'none';
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function renderSpans(parent, spans) {
    for (const span of spans || []) {
      if (span.kind === 'bold') parent.appendChild(el('strong', '', span.text));
      else if (span.kind === 'italic') parent.appendChild(el('em', '', span.text));
      else if (span.kind === 'strike') parent.appendChild(el('del', '', span.text));
      else if (span.kind === 'code') parent.appendChild(el('code', '', span.text));
      else if (span.kind === 'link' || span.kind === 'image') {
        // Links and image placeholders never navigate inside the
        // webview: the click is handed to the host, which opens the
        // URL externally (and re-checks the scheme). Images are not
        // loaded — they render as a link-styled "[图片：alt]" chip.
        const label = span.kind === 'image'
          ? (span.text ? '[图片：' + span.text + ']' : '[图片]')
          : span.text;
        const a = el('a', '', label);
        a.setAttribute('href', span.href);
        a.addEventListener('click', (e) => {
          e.preventDefault();
          vscode.postMessage({ type: 'openExternal', url: span.href });
        });
        parent.appendChild(a);
      }
      else parent.appendChild(document.createTextNode(span.text));
    }
  }

  function renderBlocks(parent, blocks) {
    for (const block of blocks || []) {
      if (block.kind === 'heading') {
        const h = el(block.level <= 3 ? 'h3' : 'h4');
        renderSpans(h, block.spans);
        parent.appendChild(h);
      } else if (block.kind === 'code') {
        // Settled/final code blocks get a hover action cluster at the
        // top-right: 复制 (copy this block's text through the usual
        // host copy path) and 自动换行 (toggle wrapping for this
        // block only). The buttons live in the wrapper, outside the
        // <pre>/<code> text nodes, so append-only streaming
        // reconciliation never sees them. The streaming tail is plain
        // text and never reaches this branch.
        const wrap = el('div', 'code-wrap');
        const pre = el('pre');
        pre.appendChild(el('code', '', block.text));
        wrap.appendChild(pre);
        const actions = el('div', 'code-actions');
        const copyBtn = el('button', 'code-act');
        copyBtn.title = '复制代码';
        const copyLabel = el('span', 'btn-label', '复制');
        copyBtn.appendChild(copyLabel);
        copyBtn._labelEl = copyLabel;
        copyBtn._restoreLabel = '复制';
        const key = 'code:' + (++codeCopySeq);
        copyBtns.set(key, copyBtn);
        copyBtn.addEventListener('click', () => {
          vscode.postMessage({ type: 'copy', key, text: block.text });
        });
        actions.appendChild(copyBtn);
        const wrapBtn = el('button', 'code-act', '自动换行');
        wrapBtn.title = '自动换行';
        wrapBtn.setAttribute('aria-pressed', 'false');
        wrapBtn.addEventListener('click', () => {
          const on = nextCodeWrap(wrap.classList.contains('wrapped'));
          wrap.classList.toggle('wrapped', on);
          wrapBtn.classList.toggle('on', on);
          wrapBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        actions.appendChild(wrapBtn);
        wrap.appendChild(actions);
        parent.appendChild(wrap);
      } else if (block.kind === 'list') {
        const list = el(block.ordered ? 'ol' : 'ul');
        for (const item of block.items) {
          const li = el('li');
          if (item.task) {
            li.className = 'task';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.disabled = true;
            if (item.checked) box.checked = true;
            li.appendChild(box);
          }
          renderSpans(li, item.spans);
          if (item.sub) {
            const sub = el(item.sub.ordered ? 'ol' : 'ul');
            for (const subItem of item.sub.items) {
              const subLi = el('li');
              renderSpans(subLi, subItem);
              sub.appendChild(subLi);
            }
            li.appendChild(sub);
          }
          list.appendChild(li);
        }
        parent.appendChild(list);
      } else if (block.kind === 'quote') {
        const quote = el('blockquote');
        renderBlocks(quote, block.blocks);
        parent.appendChild(quote);
      } else if (block.kind === 'hr') {
        parent.appendChild(el('hr'));
      } else if (block.kind === 'table') {
        const wrap = el('div', 'table-wrap');
        const table = el('table');
        const thead = el('thead');
        const headRow = el('tr');
        (block.header || []).forEach((cell, i) => {
          const th = el('th');
          const align = (block.aligns || [])[i];
          if (align) th.style.textAlign = align;
          renderSpans(th, cell);
          headRow.appendChild(th);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);
        const tbody = el('tbody');
        for (const row of block.rows || []) {
          const tr = el('tr');
          row.forEach((cell, i) => {
            const td = el('td');
            const align = (block.aligns || [])[i];
            if (align) td.style.textAlign = align;
            renderSpans(td, cell);
            tr.appendChild(td);
          });
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        parent.appendChild(wrap);
      } else {
        const p = el('p');
        renderSpans(p, block.spans);
        parent.appendChild(p);
      }
    }
  }

  // ------------------------------------------------------------------
  // Conversation rendering is incremental and stable: each task keeps
  // its DOM nodes between polls (turns are keyed by task id) and only
  // the delta is applied — a status change touches only the receipt,
  // the activity indicator and the footer, never the answer nodes.
  // One assistant card wraps the task's WHOLE reply: every block of
  // the answer renders inside the single card, in order, so one
  // message reads as one message. While a task is claimed, the
  // answer streams formatted at block level: settled blocks
  // (blank-line terminated, pre-parsed by the host) are appended
  // once — inside the card — and never touched again; only the
  // trailing still-growing block is plain text, also inside the
  // card, updated in place. When the task lands, the tail retires
  // and the remaining parsed blocks are appended into the same
  // card — the streamed body is never replaced — and only a
  // minimal status line appears in the footer.
  // ------------------------------------------------------------------
  const turns = new Map();
  let noticeEl = null;
  // False until the first state render lands: the initial scroll to
  // the bottom is instant; later auto-scrolls (only while the user is
  // already near the bottom) animate, so new content visibly rolls in.
  let hasRendered = false;

  function setNotice(text, className) {
    if (text) {
      if (!noticeEl) {
        noticeEl = el('div', '');
        stream.insertBefore(noticeEl, stream.firstChild);
      }
      noticeEl.className = className;
      noticeEl.textContent = text;
    } else if (noticeEl) {
      noticeEl.remove();
      noticeEl = null;
    }
  }

  function clearTurns() {
    for (const [id, rec] of turns) {
      rec.root.remove();
      copyBtns.delete(id + ':user');
      copyBtns.delete(id + ':assistant');
    }
    turns.clear();
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svgRoot(strokeWidth) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', strokeWidth);
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    return svg;
  }
  function svgPath(d) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    return path;
  }
  function checkSvg() {
    const svg = svgRoot('2.6');
    svg.appendChild(svgPath('M4 12.5l5 5L20 6.5'));
    return svg;
  }
  function copySvg() {
    const svg = svgRoot('2');
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', '9');
    rect.setAttribute('y', '9');
    rect.setAttribute('width', '13');
    rect.setAttribute('height', '13');
    rect.setAttribute('rx', '2');
    svg.appendChild(rect);
    svg.appendChild(svgPath('M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'));
    return svg;
  }

  // Copy buttons (per-message, per-code-block and the header's
  // copy-all) register here by key so the host's 'copied' ack can
  // flash the right one. Every registered button carries a
  // persistent inner label span (_labelEl) that owns its visible
  // content: the flash swaps ONLY the span's content (check glyph
  // in, original content back), never the button's own — the button
  // element, its size and its click listener survive the flash, so
  // a clicked copy button is still there, labelled and clickable,
  // once the feedback fades.
  const copyBtns = new Map();
  let codeCopySeq = 0;
  function flashCopied(key) {
    const btn = copyBtns.get(key);
    if (!btn) return;
    const label = btn._labelEl;
    if (!label) return;
    if (btn._copyTimer) clearTimeout(btn._copyTimer);
    label.textContent = '';
    label.appendChild(checkSvg());
    btn.classList.add('copied');
    btn._copyTimer = setTimeout(() => {
      label.textContent = '';
      // Text-labelled buttons (the code-block 复制 button) restore
      // their label; icon buttons restore the copy glyph.
      if (btn._restoreLabel) label.textContent = btn._restoreLabel;
      else label.appendChild(copySvg());
      btn.classList.remove('copied');
      btn._copyTimer = undefined;
    }, 1200);
  }

  // Mirror of nextCodeWrap in the host's panelView.ts.
  function nextCodeWrap(wrapped) { return !wrapped; }

  // --- chat timestamps: each side of a turn gets a small muted,
  // centered time line above its bubble(s) (WeChat-style) — the
  // user's send time above the user bubble, the assistant's read /
  // completion time above the assistant card. Always visible;
  // the text is pre-formatted by the host (formatChatTime). ---

  // Mirror of planBlockAppend in the host's panelView.ts.
  function planBlockAppend(renderedCount, nextCount) {
    if (nextCount < renderedCount) return { reset: true, appendFrom: 0 };
    return { reset: false, appendFrom: renderedCount };
  }

  // One settled answer block, appended inside the turn's single
  // assistant card (into its persistent .answer box). Blocks land in
  // order and are never touched again — the card grows in place as
  // the reply streams in.
  function appendAnswerBlock(rec, block) {
    renderBlocks(rec.answerBox, [block]);
  }

  // The user's own bubble renders the Markdown they typed through
  // the same block pipeline as answers (the host pre-parses it into
  // instructionBlocks). Display only: the raw typed text is what was
  // sent to the relay, and it is what copy/export keep using.
  function fillUserBubble(bubble, item) {
    bubble.textContent = '';
    const blocks = item.instructionBlocks || [];
    if (blocks.length) {
      const box = el('div', 'answer');
      renderBlocks(box, blocks);
      bubble.appendChild(box);
    } else {
      bubble.textContent = item.instructionText || item.instruction || '';
    }
  }

  // Fallback content for a plain-text answer with no parsed blocks:
  // a single paragraph inside the same card.
  function appendAnswerText(rec, text) {
    rec.answerBox.appendChild(el('p', '', text));
  }

  function clearSettledBlocks(rec) {
    rec.answerBox.textContent = '';
    rec.settledCount = 0;
  }

  function resetStream(rec) {
    clearSettledBlocks(rec);
    rec.tailEl.textContent = '';
    rec.tailText = '';
    rec.card.style.display = 'none';
  }

  function createTurn(t) {
    const root = el('div', 'convo');
    const userTimeLine = el('div', 'time-line');
    userTimeLine.style.display = 'none';
    root.appendChild(userTimeLine);
    const userTurn = el('div', 'turn user');
    const userBubble = el('div', 'bubble user-bubble');
    fillUserBubble(userBubble, t);
    userTurn.appendChild(userBubble);
    root.appendChild(userTurn);

    const receipt = el('div', 'receipt');
    const checks = el('span', 'checks');
    const receiptLabel = el('span', '', '');
    receipt.appendChild(checks);
    receipt.appendChild(receiptLabel);
    root.appendChild(receipt);

    const assistantTimeLine = el('div', 'time-line');
    assistantTimeLine.style.display = 'none';
    root.appendChild(assistantTimeLine);
    const assistantTurn = el('div', 'turn assistant');
    // ONE card per task holds the whole reply. Settled blocks append
    // into the card's persistent .answer box, in order; the
    // still-growing plain-text tail and the activity indicator live
    // inside the card below them. At completion the tail retires and
    // the remaining blocks take its place — the card itself never
    // moves and nothing hops between cards.
    const card = el('div', 'assistant-card');
    const answerBox = el('div', 'answer');
    card.appendChild(answerBox);
    const tailEl = el('div', 'stream-text');
    tailEl.style.display = 'none';
    const activity = el('span', 'activity');
    activity.appendChild(el('span', 'pulse-dot'));
    const dots = el('span', 'dots');
    dots.appendChild(el('span', '', '.'));
    dots.appendChild(el('span', '', '.'));
    dots.appendChild(el('span', '', '.'));
    activity.appendChild(dots);
    card.appendChild(tailEl);
    card.appendChild(activity);
    card.style.display = 'none';
    const footerEl = el('div', 'answer-footer');
    footerEl.style.display = 'none';
    assistantTurn.appendChild(card);
    assistantTurn.appendChild(footerEl);
    root.appendChild(assistantTurn);

    const userCopyBtn = el('button', 'copy-btn');
    userCopyBtn.title = 'Copy message';
    const userCopyLabel = el('span', 'btn-label');
    userCopyLabel.appendChild(copySvg());
    userCopyBtn.appendChild(userCopyLabel);
    userCopyBtn._labelEl = userCopyLabel;
    userTurn.appendChild(userCopyBtn);
    const assistantCopyBtn = el('button', 'copy-btn');
    assistantCopyBtn.title = 'Copy answer';
    const assistantCopyLabel = el('span', 'btn-label');
    assistantCopyLabel.appendChild(copySvg());
    assistantCopyBtn.appendChild(assistantCopyLabel);
    assistantCopyBtn._labelEl = assistantCopyLabel;
    assistantTurn.appendChild(assistantCopyBtn);

    const rec = {
      root, userBubble, receipt, checks, receiptLabel,
      assistantTurn, card, answerBox, tailEl, footerEl, activity,
      userTimeLine, assistantTimeLine,
      instruction: t.instruction, status: '', mode: 'none',
      settledCount: 0, tailText: '', userTimeText: '', assistantTimeText: '',
      copyUserText: '', copyAssistantText: '',
    };
    // Copy buttons live in the turn containers, outside the
    // answer/stream nodes, so streaming reconciliation never sees them.
    copyBtns.set(t.id + ':user', userCopyBtn);
    copyBtns.set(t.id + ':assistant', assistantCopyBtn);
    userCopyBtn.addEventListener('click', () => {
      if (rec.copyUserText) vscode.postMessage({ type: 'copy', key: t.id + ':user', text: rec.copyUserText });
    });
    assistantCopyBtn.addEventListener('click', () => {
      if (rec.copyAssistantText) vscode.postMessage({ type: 'copy', key: t.id + ':assistant', text: rec.copyAssistantText });
    });
    return rec;
  }

  function updateReceipt(rec, t) {
    const r = t.receipt || { label: t.status, checks: 0, tone: 'muted' };
    rec.receipt.className = 'receipt' + (r.tone && r.tone !== 'muted' ? ' ' + r.tone : '');
    rec.checks.textContent = '';
    for (let i = 0; i < (r.checks || 0); i++) rec.checks.appendChild(checkSvg());
    rec.receiptLabel.textContent = r.label;
  }

  function updateTurn(rec, t) {
    if (rec.instruction !== t.instruction) {
      fillUserBubble(rec.userBubble, t);
      rec.instruction = t.instruction;
    }
    rec.copyUserText = t.instructionText || t.instruction || '';
    rec.copyAssistantText = t.answer || '';
    const userTime = t.userTimeText || '';
    if (rec.userTimeText !== userTime) {
      rec.userTimeText = userTime;
      rec.userTimeLine.textContent = userTime;
      rec.userTimeLine.style.display = userTime ? '' : 'none';
    }
    const assistantTime = t.assistantTimeText || '';
    if (rec.assistantTimeText !== assistantTime) {
      rec.assistantTimeText = assistantTime;
      rec.assistantTimeLine.textContent = assistantTime;
    }
    if (rec.status !== t.status) {
      rec.status = t.status;
      updateReceipt(rec, t);
    }
    if (t.status === 'claimed') {
      rec.assistantTurn.style.display = '';
      rec.activity.className = 'activity on';
      if (rec.mode !== 'streaming') {
        rec.mode = 'streaming';
        resetStream(rec);
      }
      // Formatted streaming: each newly settled block is appended
      // once, inside the one card; blocks already on screen are
      // never touched again.
      const blocks = t.streamSettledBlocks || [];
      const plan = planBlockAppend(rec.settledCount, blocks.length);
      if (plan.reset) clearSettledBlocks(rec);
      for (let i = plan.appendFrom; i < blocks.length; i++) {
        appendAnswerBlock(rec, blocks[i]);
      }
      rec.settledCount = blocks.length;
      // The still-growing tail block is the only plain-text part; it
      // lives inside the card too, below the settled blocks (the
      // card is visible for the activity indicator even before any
      // text lands).
      const tail = t.streamTail || '';
      if (tail !== rec.tailText) {
        rec.tailEl.textContent = tail;
        rec.tailText = tail;
      }
      rec.tailEl.style.display = tail ? '' : 'none';
      rec.card.style.display = '';
    } else if (t.status === 'done' || t.status === 'failed') {
      rec.activity.className = 'activity';
      if (rec.mode !== 'final') {
        rec.mode = 'final';
        // Finalise in place: the streamed settled blocks are a prefix
        // of the final parse, so only the remainder is appended —
        // into the same card — and the tail retires. The body the
        // user watched is kept, never replaced.
        const blocks = t.answerBlocks || [];
        const plan = planBlockAppend(rec.settledCount, blocks.length);
        if (plan.reset) clearSettledBlocks(rec);
        const from = plan.reset ? 0 : plan.appendFrom;
        for (let i = from; i < blocks.length; i++) {
          appendAnswerBlock(rec, blocks[i]);
        }
        if (!blocks.length && t.answer) appendAnswerText(rec, t.answer);
        rec.settledCount = blocks.length;
        rec.tailEl.textContent = '';
        rec.tailText = '';
        rec.tailEl.style.display = 'none';
        rec.card.style.display = (blocks.length || t.answer) ? '' : 'none';
        const footer = t.answerFooter || '';
        rec.footerEl.textContent = footer;
        rec.footerEl.style.display = footer ? '' : 'none';
        rec.assistantTurn.style.display = (blocks.length || t.answer || footer) ? '' : 'none';
      }
    } else {
      // queued (or unknown): nothing to show but the receipt yet.
      rec.activity.className = 'activity';
      rec.assistantTurn.style.display = 'none';
      if (rec.mode !== 'none') {
        rec.mode = 'none';
        resetStream(rec);
        rec.footerEl.textContent = '';
        rec.footerEl.style.display = 'none';
      }
    }
    // The assistant time line rides on the assistant turn's
    // visibility: no line while there is nothing to show under it.
    rec.assistantTimeLine.style.display =
      rec.assistantTimeText && rec.assistantTurn.style.display !== 'none' ? '' : 'none';
  }

  function render(state) {
    configured = !!state.configured;
    connState = state.connState || 'offline';
    pairingPending = state.deviceStatus === 'pending';
    dot.className = 'dot' + (connState === 'connected' ? ' connected' : (connState === 'connecting' || pairingPending) ? ' connecting' : '');
    statusText.textContent = pairingPending ? 'Waiting for approval' : state.connLabel;
    toggleBtn.title = (connState === 'connected' || connState === 'connecting') ? 'Disconnect' : 'Connect';
    if (state.relayUrl) {
      metaLine.style.display = '';
      metaLine.textContent = 'Relay: ' + state.relayUrl + (state.deviceId ? ' · Device: ' + state.deviceId : '');
      metaLine.title = 'Connected through the relay configured in the museBridge.relayUrl setting';
    } else {
      metaLine.style.display = 'none';
    }
    contextChip.textContent = state.activeFile ? state.activeFile : 'No active file';
    contextChip.title = state.activeFile ? 'Active file attached as context: ' + state.activeFile : 'No active file — tasks are sent without file context';
    updateSendBtn();
    textarea.disabled = !configured || pairingPending;

    const wasNearBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight <= 48;
    if (!configured) {
      clearTurns();
      setNotice('Not paired yet. Run “Muse Bridge: Connect / Reconnect” — this VS Code creates its own device identity automatically (there is no device code to enter), then waits for the relay owner to approve it.', 'empty');
    } else if (pairingPending) {
      clearTurns();
      setNotice('待批准 · Device ' + (state.deviceId || '') + ' was created automatically by this VS Code and is waiting for approval. The relay owner can approve it in the admin console — or ask Muse to approve it — and this panel then connects automatically.', 'empty');
    } else {
      const tasks = state.tasks || [];
      if (state.tasksError) setNotice('Could not load tasks from the relay.', 'load-error');
      else if (!tasks.length) setNotice('No tasks yet — ask Muse to do something in this workspace below.', 'empty');
      else setNotice(null);
      const seen = new Set();
      for (const t of tasks) {
        seen.add(t.id);
        let rec = turns.get(t.id);
        if (!rec) {
          rec = createTurn(t);
          turns.set(t.id, rec);
        }
        updateTurn(rec, t);
        stream.appendChild(rec.root);
      }
      for (const [id, rec] of turns) {
        if (!seen.has(id)) {
          rec.root.remove();
          turns.delete(id);
          copyBtns.delete(id + ':user');
          copyBtns.delete(id + ':assistant');
        }
      }
    }
    if (wasNearBottom) {
      if (hasRendered) stream.scrollTo({ top: stream.scrollHeight, behavior: 'smooth' });
      else stream.scrollTop = stream.scrollHeight;
    }
    hasRendered = true;
  }

  // Mirror of clampComposerHeight in the host's panelView.ts.
  function clampComposerHeight(px, panelHeight) {
    const min = 64;
    const max = Math.max(min, Math.floor(panelHeight * 0.6));
    if (!Number.isFinite(px)) return min;
    return Math.min(max, Math.max(min, Math.round(px)));
  }

  // Once the user drags the composer taller/shorter, this pins a
  // manual height: autoGrow stops resizing and sends keep it.
  let composerManualHeight = null;
  function autoGrow() {
    if (composerManualHeight !== null) {
      textarea.style.height = composerManualHeight + 'px';
      return;
    }
    textarea.style.height = 'auto';
    textarea.style.height = Math.min(textarea.scrollHeight, 160) + 'px';
  }

  // Drag-to-resize via the slim handle on the composer's top edge:
  // dragging up grows the textarea (it is docked at the bottom; the
  // flex layout shrinks the conversation area to make room). The
  // height is kept in memory only — this webview uses no
  // setState/getState — so it lasts for the panel's lifetime.
  let dragStart = null;
  dragHandle.addEventListener('pointerdown', (e) => {
    dragStart = { y: e.clientY, height: textarea.offsetHeight };
    dragHandle.classList.add('dragging');
    if (dragHandle.setPointerCapture) dragHandle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  dragHandle.addEventListener('pointermove', (e) => {
    if (!dragStart) return;
    composerManualHeight = clampComposerHeight(
      dragStart.height + (dragStart.y - e.clientY), window.innerHeight);
    textarea.style.height = composerManualHeight + 'px';
  });
  const endDrag = () => { dragStart = null; dragHandle.classList.remove('dragging'); };
  dragHandle.addEventListener('pointerup', endDrag);
  dragHandle.addEventListener('pointercancel', endDrag);

  // --- Live Markdown preview of the draft -------------------------
  // The textarea stays plain text (reliable editing and IME); the
  // strip above it shows the draft rendered through the SAME
  // markdown pipeline as messages: the webview posts the draft to
  // the host, the host parses it with parseMarkdownLite — the one
  // parser, no second copy in here — and posts the blocks back, and
  // renderBlocks draws them. Each request carries a sequence
  // number; a response is only drawn when it still matches the
  // latest request, so fast typing never paints a stale draft.
  // The preview is display-only: sending still sends the raw draft.
  let previewSeq = 0;
  let composing = false;
  function hidePreview() {
    previewBody.textContent = '';
    previewBox.style.display = 'none';
  }
  function requestPreview() {
    const text = textarea.value;
    if (!text.trim()) {
      // Invalidate any in-flight response and hide at once.
      previewSeq++;
      hidePreview();
      return;
    }
    const seq = ++previewSeq;
    vscode.postMessage({ type: 'preview', seq, text });
  }
  function renderPreview(blocks) {
    previewBody.textContent = '';
    if (!blocks || !blocks.length) {
      previewBox.style.display = 'none';
      return;
    }
    renderBlocks(previewBody, blocks);
    previewBox.style.display = '';
    previewBox.scrollTop = previewBox.scrollHeight;
  }

  function send() {
    // Empty or whitespace-only composer: a hard no-op (the button is
    // greyed out in this state too) — no empty task is ever posted.
    if (!canSend(textarea.value)) return;
    const instruction = textarea.value.trim();
    errorBox.textContent = '';
    sending = true;
    updateSendBtn();
    vscode.postMessage({ type: 'send', instruction });
  }

  const copyAllBtn = document.getElementById('copyAllBtn');
  copyAllBtn._labelEl = copyAllBtn.querySelector('.btn-label');
  copyBtns.set('all', copyAllBtn);
  copyAllBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'copyAll' });
  });

  sendBtn.addEventListener('click', send);
  textarea.addEventListener('keydown', (e) => {
    // Standard chat keys: Enter sends; Shift+Enter / Ctrl+Enter newline.
    if (e.key !== 'Enter' || e.isComposing) return;
    if (e.shiftKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    send();
  });
  textarea.addEventListener('input', (e) => {
    autoGrow();
    updateSendBtn();
    // While an IME composition is in progress the draft holds
    // pinyin intermediates — the preview waits for the committed
    // text instead of flickering through them.
    if (!composing && !e.isComposing) requestPreview();
  });
  textarea.addEventListener('compositionstart', () => { composing = true; });
  textarea.addEventListener('compositionend', () => {
    composing = false;
    requestPreview();
  });
  document.getElementById('noticeClose').addEventListener('click', () => {
    noticeBox.style.display = 'none';
  });
  document.getElementById('refreshBtn').addEventListener('click', () => {
    vscode.postMessage({ type: 'refresh' });
  });
  document.getElementById('settingsBtn').addEventListener('click', () => {
    vscode.postMessage({ type: 'openSettings' });
  });
  toggleBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'toggleConnection' });
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'state') render(msg);
    else if (msg.type === 'sent') { textarea.value = ''; previewSeq++; hidePreview(); autoGrow(); sending = false; updateSendBtn(); }
    else if (msg.type === 'sendError') { errorBox.textContent = msg.error; sending = false; updateSendBtn(); }
    else if (msg.type === 'notice') showNotice(msg.text, msg.tone);
    else if (msg.type === 'preview') { if (msg.seq === previewSeq) renderPreview(msg.blocks); }
    else if (msg.type === 'copied') flashCopied(msg.key);
    else if (msg.type === 'copyError') { errorBox.textContent = msg.error || 'Copy failed'; }
  });

  vscode.postMessage({ type: 'refresh' });
</script>
</body>
</html>`;
}
