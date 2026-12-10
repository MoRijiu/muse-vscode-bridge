// Pure view logic for the sidebar panel: HTML escaping, task-list data
// preparation, a small safe markdown parser, relay-URL resolution, and
// the static webview document. Kept free of the vscode API so it can be
// unit-tested under plain node (see test/panelView.test.ts).
//
// The panel is a conversation view (Codex-extension style): the user's
// instructions and Muse's answers sit in chat bubbles, with a
// chat-style read receipt under the user's bubble. While a task is
// claimed, its accumulated `progress` text streams into the answer
// bubble append-only (plain text, never re-parsed); when the task
// lands, one final render swaps in the markdown rendering of the
// result.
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
  createdAt: string;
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

// ---------------------------------------------------------------------------
// Markdown-lite: a deliberately small block/inline model. The webview
// turns these blocks into DOM nodes with textContent, so nothing in the
// source text can ever become markup.
// ---------------------------------------------------------------------------

export interface MdSpan {
  kind: 'text' | 'bold' | 'code';
  text: string;
}

export type MdBlock =
  | { kind: 'heading'; level: number; spans: MdSpan[] }
  | { kind: 'paragraph'; spans: MdSpan[] }
  | { kind: 'code'; text: string }
  | { kind: 'list'; ordered: boolean; items: MdSpan[][] };

/** Split a line into text / **bold** / `code` spans. Unmatched markers
 *  stay literal text. */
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
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        spans.push({ kind: 'code', text: text.slice(i + 1, end) });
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

/** Parse markdown-lite into blocks: ATX headings, fenced code blocks,
 *  grouped list items, and paragraphs (soft line breaks preserved). */
export function parseMarkdownLite(text: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let para: string[] = [];
  let list: { ordered: boolean; items: MdSpan[][] } | undefined;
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

  for (const line of lines) {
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
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flushPara();
      const ordered = Boolean(numbered);
      if (!list || list.ordered !== ordered) {
        flushList();
        list = { ordered, items: [] };
      }
      list.items.push(parseInline((bullet ?? numbered)![1]));
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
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
 * Which text an assistant turn shows: while a task is claimed, the
 * streaming progress; once it finishes, the result summary (falling
 * back to whatever progress accumulated if there is no summary).
 */
export function displayAnswer(
  status: string,
  summary: string,
  progress: string,
): { source: AnswerSource; text: string } {
  if (status === 'done' || status === 'failed') {
    if (summary) return { source: 'summary', text: summary };
    if (progress) return { source: 'progress', text: progress };
    return { source: 'none', text: '' };
  }
  if (status === 'claimed' && progress) return { source: 'progress', text: progress };
  return { source: 'none', text: '' };
}

/**
 * Normalise raw relay tasks into render-ready items: newest first,
 * instruction previews capped, result summary and streaming progress
 * lifted out, and the visible answer pre-parsed into markdown blocks.
 * Unknown or malformed entries are dropped rather than rendered.
 */
export function prepareTaskItems(tasks: unknown, cap: number = TASK_LIST_CAP): TaskItem[] {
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
    items.push({
      id,
      instruction: capText(asString(t.instruction), INSTRUCTION_PREVIEW_CAP),
      status,
      receipt: receiptForStatus(status),
      summary,
      progress,
      answer: answer.text,
      answerSource: answer.source,
      answerBlocks: answer.text ? parseMarkdownLite(answer.text) : [],
      createdAt: asString(t.created_at),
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

export function buildPanelHtml(nonce: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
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
  .meta { padding: 4px 12px 0; color: var(--vscode-descriptionForeground); font-size: 0.85em; word-break: break-all; }
  #stream { flex: 1; overflow-y: auto; padding: 12px; }
  .convo { margin-bottom: 14px; }
  .turn { display: flex; }
  .turn.user { justify-content: flex-end; }
  .turn.assistant { justify-content: flex-start; margin-top: 6px; }
  .bubble { border-radius: 12px; padding: 7px 11px; max-width: 88%; white-space: pre-wrap; word-break: break-word; }
  .user-bubble { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-bottom-right-radius: 4px; }
  .assistant-bubble { background: var(--vscode-editorWidget-background, rgba(128,128,128,0.14)); border-bottom-left-radius: 4px; white-space: normal; }
  .receipt { display: flex; align-items: center; justify-content: flex-end; gap: 4px; margin-top: 3px; font-size: 0.8em; color: var(--vscode-descriptionForeground); }
  .receipt .checks { display: inline-flex; align-items: center; }
  .receipt .checks svg { width: 12px; height: 12px; }
  .receipt .checks svg + svg { margin-left: -8px; }
  .receipt.active { color: var(--vscode-focusBorder); }
  .receipt.done { color: var(--vscode-testing-iconPassed, #3fb27f); }
  .receipt.failed { color: var(--vscode-errorForeground); }
  .stream-text { white-space: pre-wrap; word-break: break-word; }
  .activity { display: none; align-items: center; gap: 6px; margin-left: 5px; vertical-align: baseline; }
  .activity.on { display: inline-flex; }
  .pulse-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--vscode-focusBorder); animation: pulse 1.2s ease-in-out infinite; flex: none; }
  @keyframes pulse { 0%, 100% { opacity: 0.25; } 50% { opacity: 1; } }
  .dots span { animation: blink 1.2s infinite; }
  .dots span:nth-child(2) { animation-delay: 0.2s; }
  .dots span:nth-child(3) { animation-delay: 0.4s; }
  @keyframes blink { 0%, 60%, 100% { opacity: 0.15; } 30% { opacity: 1; } }
  .answer p { margin: 0 0 8px; white-space: pre-wrap; word-break: break-word; }
  .answer h3, .answer h4, .answer h5, .answer h6 { margin: 10px 0 4px; font-size: 1.02em; }
  .answer ul, .answer ol { margin: 0 0 8px; padding-left: 20px; }
  .answer li { margin: 2px 0; }
  .answer code { font-family: var(--vscode-editor-font-family); font-size: 0.92em; background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.18)); padding: 0 3px; border-radius: 3px; }
  .answer pre { background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.14)); border-radius: 6px; padding: 8px 10px; overflow-x: auto; margin: 0 0 8px; }
  .answer pre code { background: transparent; padding: 0; white-space: pre; }
  .empty { color: var(--vscode-descriptionForeground); padding: 8px 2px; }
  .load-error { color: var(--vscode-errorForeground); margin-bottom: 10px; }
  footer { flex: none; padding: 0 10px 10px; }
  .composer { border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.4)); border-radius: 10px; background: var(--vscode-input-background); padding: 7px 8px 6px; }
  .composer:focus-within { border-color: var(--vscode-focusBorder); }
  .composer textarea { width: 100%; box-sizing: border-box; border: none; background: transparent; color: var(--vscode-input-foreground); resize: none; font-family: inherit; font-size: inherit; line-height: 1.4; max-height: 160px; padding: 0; }
  .composer textarea:focus { outline: none; }
  .composer-row { display: flex; align-items: center; gap: 8px; margin-top: 5px; }
  .chip { font-size: 0.85em; color: var(--vscode-descriptionForeground); background: rgba(128,128,128,0.16); border-radius: 999px; padding: 1px 8px; max-width: 52%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .composer-row .hint { color: var(--vscode-descriptionForeground); font-size: 0.8em; flex: 1; text-align: right; }
  .send-btn { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; width: 26px; height: 26px; border-radius: 50%; cursor: pointer; display: flex; align-items: center; justify-content: center; padding: 0; flex: none; }
  .send-btn:hover { background: var(--vscode-button-hoverBackground); }
  .send-btn:disabled { opacity: 0.45; cursor: default; }
  .send-btn svg { width: 14px; height: 14px; }
  .error { color: var(--vscode-errorForeground); margin-top: 6px; white-space: pre-wrap; }
</style>
</head>
<body>
  <header>
    <span class="dot" id="dot"></span>
    <span class="title">Muse Bridge</span>
    <span class="conn" id="statusText">…</span>
    <span class="spacer"></span>
    <button class="icon-btn" id="refreshBtn" title="Refresh">${ICON_REFRESH}</button>
    <button class="icon-btn" id="settingsBtn" title="Muse Bridge settings">${ICON_GEAR}</button>
    <button class="icon-btn" id="toggleBtn" title="Connect">${ICON_POWER}</button>
  </header>
  <div class="meta" id="metaLine" style="display:none"></div>
  <main id="stream"></main>
  <footer>
    <div class="composer">
      <textarea id="instruction" rows="1" placeholder="Ask Muse to work on this workspace…"></textarea>
      <div class="composer-row">
        <span class="chip" id="contextChip">No active file</span>
        <span class="hint">Enter 发送 · Shift+Enter 换行</span>
        <button class="send-btn" id="sendBtn" title="Send to Muse">${ICON_SEND}</button>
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
  const toggleBtn = document.getElementById('toggleBtn');
  let configured = false;
  let connState = 'offline';
  let sending = false;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function renderSpans(parent, spans) {
    for (const span of spans || []) {
      if (span.kind === 'bold') parent.appendChild(el('strong', '', span.text));
      else if (span.kind === 'code') parent.appendChild(el('code', '', span.text));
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
        const pre = el('pre');
        pre.appendChild(el('code', '', block.text));
        parent.appendChild(pre);
      } else if (block.kind === 'list') {
        const list = el(block.ordered ? 'ol' : 'ul');
        for (const item of block.items) {
          const li = el('li');
          renderSpans(li, item);
          list.appendChild(li);
        }
        parent.appendChild(list);
      } else {
        const p = el('p');
        renderSpans(p, block.spans);
        parent.appendChild(p);
      }
    }
  }

  // ------------------------------------------------------------------
  // Conversation rendering is incremental: each task keeps its DOM
  // nodes between polls and only the delta is applied. While a task is
  // claimed, its progress text is appended suffix-only (plain text —
  // already-rendered text is never re-parsed or re-laid-out); when the
  // task lands, the answer is rendered once from its markdown blocks.
  // ------------------------------------------------------------------
  const turns = new Map();
  let noticeEl = null;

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
    for (const rec of turns.values()) rec.root.remove();
    turns.clear();
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function checkSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M4 12.5l5 5L20 6.5');
    svg.appendChild(path);
    return svg;
  }

  function createTurn(t) {
    const root = el('div', 'convo');
    const userTurn = el('div', 'turn user');
    const userBubble = el('div', 'bubble user-bubble', t.instruction);
    userTurn.appendChild(userBubble);
    root.appendChild(userTurn);

    const receipt = el('div', 'receipt');
    const checks = el('span', 'checks');
    const receiptLabel = el('span', '', '');
    receipt.appendChild(checks);
    receipt.appendChild(receiptLabel);
    root.appendChild(receipt);

    const assistantTurn = el('div', 'turn assistant');
    const bubble = el('div', 'bubble assistant-bubble');
    const streamText = el('div', 'stream-text');
    const answerBox = el('div', 'answer');
    const activity = el('span', 'activity');
    activity.appendChild(el('span', 'pulse-dot'));
    const dots = el('span', 'dots');
    dots.appendChild(el('span', '', '.'));
    dots.appendChild(el('span', '', '.'));
    dots.appendChild(el('span', '', '.'));
    activity.appendChild(dots);
    bubble.appendChild(streamText);
    bubble.appendChild(answerBox);
    bubble.appendChild(activity);
    assistantTurn.appendChild(bubble);
    root.appendChild(assistantTurn);

    return {
      root, userBubble, receipt, checks, receiptLabel,
      assistantTurn, streamText, answerBox, activity,
      instruction: t.instruction, status: '', rendered: '', mode: 'none',
    };
  }

  function updateReceipt(rec, t) {
    const r = t.receipt || { label: t.status, checks: 0, tone: 'muted' };
    rec.receipt.className = 'receipt' + (r.tone && r.tone !== 'muted' ? ' ' + r.tone : '');
    rec.checks.textContent = '';
    for (let i = 0; i < (r.checks || 0); i++) rec.checks.appendChild(checkSvg());
    rec.receiptLabel.textContent = r.label;
  }

  function suffixOf(rendered, next) {
    if (next === rendered) return '';
    if (next.indexOf(rendered) === 0) return next.slice(rendered.length);
    return null;
  }

  function updateTurn(rec, t) {
    if (rec.instruction !== t.instruction) {
      rec.userBubble.textContent = t.instruction;
      rec.instruction = t.instruction;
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
        rec.rendered = '';
        rec.streamText.textContent = '';
        rec.answerBox.textContent = '';
        rec.answerBox.style.display = 'none';
        rec.streamText.style.display = '';
      }
      const next = t.answer || '';
      const suffix = suffixOf(rec.rendered, next);
      if (suffix === null) {
        rec.streamText.textContent = next;
      } else if (suffix) {
        rec.streamText.appendChild(document.createTextNode(suffix));
      }
      rec.rendered = next;
    } else if (t.status === 'done' || t.status === 'failed') {
      rec.activity.className = 'activity';
      const hasAnswer = (t.answerBlocks && t.answerBlocks.length) || t.answer;
      rec.assistantTurn.style.display = hasAnswer ? '' : 'none';
      if (rec.mode !== 'final') {
        rec.mode = 'final';
        rec.streamText.textContent = '';
        rec.streamText.style.display = 'none';
        rec.answerBox.style.display = '';
        rec.answerBox.textContent = '';
        if (t.answerBlocks && t.answerBlocks.length) renderBlocks(rec.answerBox, t.answerBlocks);
        else if (t.answer) rec.answerBox.appendChild(el('p', '', t.answer));
      }
    } else {
      // queued (or unknown): nothing to show but the receipt yet.
      rec.activity.className = 'activity';
      rec.assistantTurn.style.display = 'none';
      rec.mode = 'none';
      rec.rendered = '';
    }
  }

  function render(state) {
    configured = !!state.configured;
    connState = state.connState || 'offline';
    dot.className = 'dot' + (connState === 'connected' ? ' connected' : connState === 'connecting' ? ' connecting' : '');
    statusText.textContent = state.connLabel;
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
    sendBtn.disabled = !configured || sending;
    textarea.disabled = !configured;

    const wasNearBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight <= 48;
    if (!configured) {
      clearTurns();
      setNotice('Not paired yet. Run “Muse Bridge: Connect / Reconnect” to finish setup, then send Muse a task from here.', 'empty');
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
        }
      }
    }
    if (wasNearBottom) stream.scrollTop = stream.scrollHeight;
  }

  function autoGrow() {
    textarea.style.height = 'auto';
    textarea.style.height = Math.min(textarea.scrollHeight, 160) + 'px';
  }

  function send() {
    const instruction = textarea.value.trim();
    if (!instruction) { errorBox.textContent = 'Instruction is required'; return; }
    errorBox.textContent = '';
    sending = true;
    sendBtn.disabled = true;
    vscode.postMessage({ type: 'send', instruction });
  }

  sendBtn.addEventListener('click', send);
  textarea.addEventListener('keydown', (e) => {
    // Standard chat keys: Enter sends; Shift+Enter / Ctrl+Enter newline.
    if (e.key !== 'Enter' || e.isComposing) return;
    if (e.shiftKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    send();
  });
  textarea.addEventListener('input', autoGrow);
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
    else if (msg.type === 'sent') { textarea.value = ''; autoGrow(); sending = false; sendBtn.disabled = !configured; }
    else if (msg.type === 'sendError') { errorBox.textContent = msg.error; sending = false; sendBtn.disabled = !configured; }
  });

  vscode.postMessage({ type: 'refresh' });
</script>
</body>
</html>`;
}
