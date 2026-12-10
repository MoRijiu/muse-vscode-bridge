// Unit tests for src/panelView.ts — pure logic, run under plain node:
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendSuffix,
  buildPanelHtml,
  composerKeyAction,
  connStateLabel,
  displayAnswer,
  escapeHtml,
  hasInProgressTask,
  isNearBottom,
  parseInline,
  parseMarkdownLite,
  pollIntervalMs,
  prepareTaskItems,
  receiptForStatus,
  resolveRelayUrl,
  toConversationOrder,
  DEFAULT_RELAY_URL,
  POLL_FAST_MS,
  POLL_SLOW_MS,
} from '../src/panelView';

test('escapeHtml escapes all markup-significant characters', () => {
  assert.equal(escapeHtml('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  assert.equal(escapeHtml('plain text'), 'plain text');
  assert.equal(escapeHtml(''), '');
});

test('prepareTaskItems sorts newest first and lifts the summary out', () => {
  const items = prepareTaskItems([
    { id: 't1', instruction: 'older', status: 'done', created_at: '2026-12-10T01:00:00Z', result: { summary: 'did it' } },
    { id: 't2', instruction: 'newer', status: 'queued', created_at: '2026-12-10T02:00:00Z', result: null },
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].id, 't2');
  assert.equal(items[0].summary, '');
  assert.equal(items[1].id, 't1');
  assert.equal(items[1].summary, 'did it');
});

test('prepareTaskItems drops malformed entries and tolerates non-arrays', () => {
  assert.deepEqual(prepareTaskItems(undefined), []);
  assert.deepEqual(prepareTaskItems('nope'), []);
  const items = prepareTaskItems([null, 42, {}, { id: 'ok', instruction: 'x', status: 'done', created_at: '' }]);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'ok');
});

test('prepareTaskItems caps the list and truncates long instructions', () => {
  const many = Array.from({ length: 60 }, (_, i) => ({
    id: `t${i}`,
    instruction: 'x'.repeat(500),
    status: 'queued',
    created_at: `2026-12-10T00:${String(i).padStart(2, '0')}:00Z`,
  }));
  const items = prepareTaskItems(many);
  assert.equal(items.length, 50);
  assert.ok(items[0].instruction.length <= 201);
  assert.ok(items[0].instruction.endsWith('…'));
  assert.equal(prepareTaskItems(many, 3).length, 3);
});

test('prepareTaskItems streams progress while claimed, summary when done', () => {
  const [claimed] = prepareTaskItems([
    { id: 'c1', instruction: 'work', status: 'claimed', created_at: '2026-12-10T01:00:00Z', progress: 'step one\nstep two', result: null },
  ]);
  assert.equal(claimed.progress, 'step one\nstep two');
  assert.equal(claimed.answerSource, 'progress');
  assert.equal(claimed.answer, 'step one\nstep two');
  assert.ok(claimed.answerBlocks.length > 0);

  const [done] = prepareTaskItems([
    { id: 'd1', instruction: 'work', status: 'done', created_at: '2026-12-10T01:00:00Z', progress: 'partial…', result: { summary: 'all finished' } },
  ]);
  assert.equal(done.answerSource, 'summary');
  assert.equal(done.answer, 'all finished');

  // A done task without a summary falls back to its accumulated progress.
  const [doneNoSummary] = prepareTaskItems([
    { id: 'd2', instruction: 'work', status: 'done', created_at: '2026-12-10T01:00:00Z', progress: 'the whole story', result: null },
  ]);
  assert.equal(doneNoSummary.answerSource, 'progress');
  assert.equal(doneNoSummary.answer, 'the whole story');

  const [queued] = prepareTaskItems([
    { id: 'q1', instruction: 'work', status: 'queued', created_at: '2026-12-10T01:00:00Z', progress: 'should not show yet', result: null },
  ]);
  assert.equal(queued.answerSource, 'none');
  assert.equal(queued.answer, '');
  assert.deepEqual(queued.answerBlocks, []);
});

test('displayAnswer picks summary, then progress, only in the right states', () => {
  assert.deepEqual(displayAnswer('done', 'sum', 'prog'), { source: 'summary', text: 'sum' });
  assert.deepEqual(displayAnswer('failed', '', 'prog'), { source: 'progress', text: 'prog' });
  assert.deepEqual(displayAnswer('claimed', 'sum', 'prog'), { source: 'progress', text: 'prog' });
  assert.deepEqual(displayAnswer('claimed', '', ''), { source: 'none', text: '' });
  assert.deepEqual(displayAnswer('queued', '', 'prog'), { source: 'none', text: '' });
});

test('parseInline splits bold and code spans, keeps unmatched markers literal', () => {
  assert.deepEqual(parseInline('plain'), [{ kind: 'text', text: 'plain' }]);
  assert.deepEqual(parseInline('a **bold** b'), [
    { kind: 'text', text: 'a ' },
    { kind: 'bold', text: 'bold' },
    { kind: 'text', text: ' b' },
  ]);
  assert.deepEqual(parseInline('run `npm test` now'), [
    { kind: 'text', text: 'run ' },
    { kind: 'code', text: 'npm test' },
    { kind: 'text', text: ' now' },
  ]);
  assert.deepEqual(parseInline('a **unclosed'), [{ kind: 'text', text: 'a **unclosed' }]);
  assert.deepEqual(parseInline('a `unclosed'), [{ kind: 'text', text: 'a `unclosed' }]);
  assert.deepEqual(parseInline(''), []);
});

test('parseMarkdownLite parses headings, lists, code fences and paragraphs', () => {
  const blocks = parseMarkdownLite(
    ['# Title', '', 'intro **text**', 'second line', '', '- one', '- two', '', '1. first', '2. second', '', '```ts', 'const x = 1;', '```', '', '## Sub'].join('\n'),
  );
  assert.equal(blocks.length, 6);
  assert.deepEqual(blocks[0], { kind: 'heading', level: 1, spans: [{ kind: 'text', text: 'Title' }] });
  assert.equal(blocks[1].kind, 'paragraph');
  assert.equal(blocks[2].kind, 'list');
  if (blocks[2].kind === 'list') {
    assert.equal(blocks[2].ordered, false);
    assert.equal(blocks[2].items.length, 2);
  }
  assert.equal(blocks[3].kind, 'list');
  if (blocks[3].kind === 'list') assert.equal(blocks[3].ordered, true);
  assert.deepEqual(blocks[4], { kind: 'code', text: 'const x = 1;' });
  assert.equal(blocks[5].kind, 'heading');
  if (blocks[5].kind === 'heading') assert.equal(blocks[5].level, 2);
});

test('parseMarkdownLite keeps sections as separate paragraphs and soft breaks intact', () => {
  // Regression: streamed sections used to reach the panel concatenated
  // with no breaks at all. With the relay joining chunks on "\n\n",
  // a two-section text must parse into two paragraph blocks…
  const sections = parseMarkdownLite('First section.\n\nSecond section.');
  assert.equal(sections.length, 2);
  assert.deepEqual(sections[0], {
    kind: 'paragraph',
    spans: [{ kind: 'text', text: 'First section.' }],
  });
  assert.deepEqual(sections[1], {
    kind: 'paragraph',
    spans: [{ kind: 'text', text: 'Second section.' }],
  });

  // …and a single "\n" inside a paragraph must survive parsing as a
  // soft line break in the span text (the renderers show it because
  // both the final answer and the streaming text use pre-wrap).
  const soft = parseMarkdownLite('line one\nline two');
  assert.equal(soft.length, 1);
  assert.equal(soft[0].kind, 'paragraph');
  if (soft[0].kind === 'paragraph') {
    assert.equal(soft[0].spans.map((s) => s.text).join(''), 'line one\nline two');
  }
  const html = buildPanelHtml('NONCE123', "'self' https://example.invalid");
  assert.match(html, /\.answer p \{[^}]*white-space: pre-wrap/);
  assert.match(html, /\.stream-text \{[^}]*white-space: pre-wrap/);
});

test('parseMarkdownLite tolerates empty input and unclosed fences', () => {
  assert.deepEqual(parseMarkdownLite(''), []);
  assert.deepEqual(parseMarkdownLite('\n\n'), []);
  const blocks = parseMarkdownLite('```\ncode without end');
  assert.deepEqual(blocks, [{ kind: 'code', text: 'code without end' }]);
});

test('pollIntervalMs is fast only while a task is claimed', () => {
  assert.equal(pollIntervalMs([]), POLL_SLOW_MS);
  assert.equal(pollIntervalMs([{ status: 'done' }, { status: 'queued' }]), POLL_SLOW_MS);
  assert.equal(pollIntervalMs([{ status: 'done' }, { status: 'claimed' }]), POLL_FAST_MS);
  assert.equal(hasInProgressTask([{ status: 'claimed' }]), true);
  assert.equal(hasInProgressTask([{ status: 'failed' }]), false);
});

test('isNearBottom honours the threshold', () => {
  assert.equal(isNearBottom({ scrollTop: 952, scrollHeight: 1000, clientHeight: 0 }), true);
  assert.equal(isNearBottom({ scrollTop: 500, scrollHeight: 1000, clientHeight: 400 }), false);
  assert.equal(isNearBottom({ scrollTop: 560, scrollHeight: 1000, clientHeight: 400 }), true);
  assert.equal(isNearBottom({ scrollTop: 0, scrollHeight: 300, clientHeight: 400 }), true);
  assert.equal(isNearBottom({ scrollTop: 500, scrollHeight: 1000, clientHeight: 400 }, 10), false);
});

test('toConversationOrder reverses without mutating the input', () => {
  const items = prepareTaskItems([
    { id: 'old', instruction: 'a', status: 'done', created_at: '2026-12-10T01:00:00Z' },
    { id: 'new', instruction: 'b', status: 'done', created_at: '2026-12-10T02:00:00Z' },
  ]);
  const convo = toConversationOrder(items);
  assert.deepEqual(convo.map((i) => i.id), ['old', 'new']);
  assert.deepEqual(items.map((i) => i.id), ['new', 'old']);
});

test('connStateLabel covers every connection state', () => {
  assert.equal(connStateLabel('connected'), 'Connected');
  assert.equal(connStateLabel('connecting'), 'Connecting…');
  assert.equal(connStateLabel('not-configured'), 'Not configured');
  assert.equal(connStateLabel('offline'), 'Offline');
  assert.equal(connStateLabel('anything-else'), 'Offline');
});

test('buildPanelHtml carries a nonce CSP and no inline event handlers', () => {
  const html = buildPanelHtml('NONCE123', "'self' https://example.invalid");
  assert.ok(html.includes(`script-src 'nonce-NONCE123'`));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(!/\son\w+\s*=/.test(html), 'no inline on* handlers');
  assert.ok(html.includes('textContent'), 'webview renders via textContent');
  assert.ok(!html.includes('innerHTML'), 'webview never touches innerHTML');
});

test('resolveRelayUrl falls back to the default for empty or invalid values', () => {
  assert.equal(DEFAULT_RELAY_URL, 'https://bridge.test.morijiu.cn');
  assert.equal(resolveRelayUrl(undefined), DEFAULT_RELAY_URL);
  assert.equal(resolveRelayUrl(null), DEFAULT_RELAY_URL);
  assert.equal(resolveRelayUrl(''), DEFAULT_RELAY_URL);
  assert.equal(resolveRelayUrl('   '), DEFAULT_RELAY_URL);
  assert.equal(resolveRelayUrl('not a url'), DEFAULT_RELAY_URL);
  assert.equal(resolveRelayUrl('bridge.example.com'), DEFAULT_RELAY_URL);
  assert.equal(resolveRelayUrl('ftp://bridge.example.com'), DEFAULT_RELAY_URL);
  assert.equal(resolveRelayUrl('ws://bridge.example.com'), DEFAULT_RELAY_URL);
});

test('resolveRelayUrl keeps custom values and normalises them', () => {
  assert.equal(resolveRelayUrl('https://bridge.example.com'), 'https://bridge.example.com');
  assert.equal(resolveRelayUrl('https://bridge.example.com/'), 'https://bridge.example.com');
  assert.equal(resolveRelayUrl('https://bridge.example.com///'), 'https://bridge.example.com');
  assert.equal(resolveRelayUrl('  http://localhost:8787/  '), 'http://localhost:8787');
  assert.equal(resolveRelayUrl('https://bridge.example.com/relay/'), 'https://bridge.example.com/relay');
});

test('receiptForStatus maps task statuses to chat read receipts', () => {
  assert.deepEqual(receiptForStatus('queued'), { label: '已发送', checks: 1, tone: 'muted' });
  assert.deepEqual(receiptForStatus('claimed'), { label: '已读 · 处理中', checks: 2, tone: 'active' });
  assert.deepEqual(receiptForStatus('done'), { label: '已完成', checks: 2, tone: 'done' });
  assert.deepEqual(receiptForStatus('failed'), { label: '失败', checks: 0, tone: 'failed' });
  assert.deepEqual(receiptForStatus('mystery'), { label: 'mystery', checks: 0, tone: 'muted' });
});

test('prepareTaskItems attaches the receipt for each task status', () => {
  const items = prepareTaskItems([
    { id: 'a', instruction: 'x', status: 'claimed', created_at: '2026-12-10T01:00:00Z' },
    { id: 'b', instruction: 'y', status: 'done', created_at: '2026-12-10T02:00:00Z' },
  ]);
  const byId = new Map(items.map((i) => [i.id, i]));
  assert.equal(byId.get('a')?.receipt.label, '已读 · 处理中');
  assert.equal(byId.get('a')?.receipt.checks, 2);
  assert.equal(byId.get('b')?.receipt.label, '已完成');
  assert.equal(byId.get('b')?.receipt.tone, 'done');
});

test('appendSuffix returns only the new tail, or null on divergence', () => {
  assert.equal(appendSuffix('', 'hello'), 'hello');
  assert.equal(appendSuffix('hello', 'hello'), '');
  assert.equal(appendSuffix('hello', 'hello world'), ' world');
  assert.equal(appendSuffix('hello world', 'hello'), null);
  assert.equal(appendSuffix('abc', 'abd'), null);
  assert.equal(appendSuffix('abc', 'xyz'), null);
});

test('composerKeyAction implements Enter-send / Shift+Enter / Ctrl+Enter newline', () => {
  assert.equal(composerKeyAction({ key: 'Enter' }), 'send');
  assert.equal(composerKeyAction({ key: 'Enter', shiftKey: true }), 'newline');
  assert.equal(composerKeyAction({ key: 'Enter', ctrlKey: true }), 'newline');
  assert.equal(composerKeyAction({ key: 'Enter', metaKey: true }), 'newline');
  assert.equal(composerKeyAction({ key: 'Enter', shiftKey: true, ctrlKey: true }), 'newline');
  assert.equal(composerKeyAction({ key: 'a' }), 'none');
  assert.equal(composerKeyAction({ key: 'Backspace' }), 'none');
  assert.equal(composerKeyAction({ key: 'Enter', isComposing: true }), 'none');
});

test('buildPanelHtml has chat bubbles, receipts and the settings gear', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes('user-bubble'), 'user bubble style');
  assert.ok(html.includes('assistant-bubble'), 'assistant bubble style');
  assert.ok(html.includes('receipt'), 'read receipt rendering');
  assert.ok(html.includes('id="settingsBtn"'), 'settings gear button');
  assert.ok(html.includes('openSettings'), 'gear button posts to the host');
  assert.ok(html.includes('Enter 发送 · Shift+Enter 换行'), 'composer key hint');
  assert.ok(html.includes('stream-text'), 'append-only streaming text node');
  assert.ok(html.includes('suffixOf'), 'webview appends only the new suffix');
  assert.ok(html.includes('Relay: '), 'header meta shows the configured relay');
});

test('buildPanelHtml has the conversation layout: stream, composer, chip', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes('id="stream"'), 'conversation stream');
  assert.ok(html.includes('id="instruction"'), 'composer textarea');
  assert.ok(html.includes('id="sendBtn"'), 'round send button');
  assert.ok(html.includes('id="contextChip"'), 'active-file context chip');
  assert.ok(html.includes('id="refreshBtn"'), 'header refresh action');
  assert.ok(html.includes('id="toggleBtn"'), 'header connect/disconnect action');
  assert.ok(html.includes('Ask Muse to work on this workspace…'), 'composer placeholder');
  assert.ok(html.includes('answerBlocks'), 'assistant turns render parsed markdown blocks');
  assert.ok(html.includes('toggleConnection'), 'toggle button posts to the host');
});
