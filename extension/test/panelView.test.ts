// Unit tests for src/panelView.ts — pure logic, run under plain node:
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendSuffix,
  buildConversationMarkdown,
  buildPanelHtml,
  canSend,
  completionFooter,
  composerKeyAction,
  connStateLabel,
  displayAnswer,
  escapeHtml,
  formatTimestamp,
  hasInProgressTask,
  isNearBottom,
  parseInline,
  parseMarkdownLite,
  planBlockAppend,
  pollIntervalMs,
  prepareStreamRender,
  prepareTaskItems,
  receiptForStatus,
  receiveTimeLabel,
  resolveRelayUrl,
  sendTimeLabel,
  splitStreamText,
  toConversationOrder,
  DEFAULT_RELAY_URL,
  FOOTER_REASON_CAP,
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
  // Completion keeps the streamed body; the footer is state-only —
  // the summary is not repeated under the answer.
  assert.equal(done.answerSource, 'progress');
  assert.equal(done.answer, 'partial…');
  assert.equal(done.answerFooter, '完成');

  // A done task that never streamed shows its summary as the body.
  const [doneSummaryOnly] = prepareTaskItems([
    { id: 'd3', instruction: 'work', status: 'done', created_at: '2026-12-10T01:00:00Z', result: { summary: 'quick answer' } },
  ]);
  assert.equal(doneSummaryOnly.answerSource, 'summary');
  assert.equal(doneSummaryOnly.answer, 'quick answer');
  assert.equal(doneSummaryOnly.answerFooter, '完成');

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

test('displayAnswer keeps the streamed body at completion; summary is body only when nothing streamed', () => {
  assert.deepEqual(displayAnswer('done', 'sum', 'prog'), { source: 'progress', text: 'prog' });
  assert.deepEqual(displayAnswer('failed', 'sum', 'prog'), { source: 'progress', text: 'prog' });
  assert.deepEqual(displayAnswer('done', 'sum', ''), { source: 'summary', text: 'sum' });
  assert.deepEqual(displayAnswer('failed', '', 'prog'), { source: 'progress', text: 'prog' });
  assert.deepEqual(displayAnswer('done', '', ''), { source: 'none', text: '' });
  assert.deepEqual(displayAnswer('claimed', 'sum', 'prog'), { source: 'progress', text: 'prog' });
  assert.deepEqual(displayAnswer('claimed', '', ''), { source: 'none', text: '' });
  assert.deepEqual(displayAnswer('queued', '', 'prog'), { source: 'none', text: '' });
});

test('completionFooter is state-only for done and clamps the reason for failed', () => {
  // Done: just the state — the result summary is never appended,
  // however long it is (the full answer body is already on screen).
  assert.equal(completionFooter('done', 'all finished', 'the long body'), '完成');
  assert.equal(completionFooter('done', 'a whole paragraph of summary text', 'body'), '完成');
  assert.ok(!completionFooter('done', 'summary wording', 'body').includes('summary'));
  assert.equal(completionFooter('done', 'sum', ''), '完成');
  assert.equal(completionFooter('done', '', 'body'), '完成');
  assert.equal(completionFooter('done', '', ''), '完成');
  // Failed with a short reason: carried in full under the streamed body.
  assert.equal(completionFooter('failed', 'boom reason', 'partial body'), '失败 · boom reason');
  // Failed with a paragraph-long reason: clamped to the cap + ellipsis.
  assert.equal(
    completionFooter('failed', 'x'.repeat(200), 'partial body'),
    `失败 · ${'x'.repeat(FOOTER_REASON_CAP)}…`,
  );
  assert.equal(
    completionFooter('failed', 'y'.repeat(FOOTER_REASON_CAP), 'partial body'),
    `失败 · ${'y'.repeat(FOOTER_REASON_CAP)}`,
    'a reason exactly at the cap is not truncated',
  );
  assert.equal(
    completionFooter('failed', 'y'.repeat(FOOTER_REASON_CAP + 1), 'partial body'),
    `失败 · ${'y'.repeat(FOOTER_REASON_CAP)}…`,
    'one character over the cap truncates',
  );
  // Failed when the summary already IS the body (nothing streamed),
  // or there is no reason to carry: just the state, no duplication.
  assert.equal(completionFooter('failed', 'boom reason', ''), '失败');
  assert.equal(completionFooter('failed', '', 'partial body'), '失败');
  assert.equal(completionFooter('failed', 'same', 'same'), '失败');
  // Unfinished tasks have no footer.
  assert.equal(completionFooter('claimed', 'sum', 'prog'), '', 'not finished yet');
  assert.equal(completionFooter('queued', 'sum', 'prog'), '');
});

test('splitStreamText settles everything up to the last blank-line boundary', () => {
  assert.deepEqual(splitStreamText(''), { settled: '', tail: '' });
  assert.deepEqual(splitStreamText('growing'), { settled: '', tail: 'growing' });
  // A lone trailing newline does not settle a paragraph.
  assert.deepEqual(splitStreamText('para\n'), { settled: '', tail: 'para\n' });
  assert.deepEqual(splitStreamText('para\n\n'), { settled: 'para\n\n', tail: '' });
  assert.deepEqual(splitStreamText('one\n\ntwo\n\nthree grow'), {
    settled: 'one\n\ntwo\n\n',
    tail: 'three grow',
  });
  assert.deepEqual(splitStreamText('one\r\n\r\ntwo'), { settled: 'one\n\n', tail: 'two' });
});

test('splitStreamText never treats blank lines inside a code fence as boundaries', () => {
  const open = '```ts\nconst a = 1;\n\nconst b = 2;';
  assert.deepEqual(splitStreamText(open), { settled: '', tail: open });
  const closed = 'intro\n\n```\nx\n```\n\ntail';
  assert.deepEqual(splitStreamText(closed), {
    settled: 'intro\n\n```\nx\n```\n\n',
    tail: 'tail',
  });
});

test('prepareStreamRender settled blocks are a prefix of the final parse', () => {
  const full = '## Head\n\npara one\n\n- a\n- b\n\ntail growing';
  const { settledBlocks, tail } = prepareStreamRender(full);
  assert.equal(tail, 'tail growing');
  assert.equal(settledBlocks.length, 3);
  assert.deepEqual(settledBlocks, parseMarkdownLite(full).slice(0, 3));

  // Growth simulation: as chunks land, settled blocks only ever extend.
  const steps = ['section one', 'section one\n\nsection two', 'section one\n\nsection two\n\nsection three'];
  let prev: ReturnType<typeof prepareStreamRender>['settledBlocks'] = [];
  for (const step of steps) {
    const now = prepareStreamRender(step).settledBlocks;
    assert.deepEqual(now.slice(0, prev.length), prev);
    prev = now;
  }
});

test('planBlockAppend appends only new blocks and resets on shrink', () => {
  assert.deepEqual(planBlockAppend(0, 0), { reset: false, appendFrom: 0 });
  assert.deepEqual(planBlockAppend(0, 3), { reset: false, appendFrom: 0 });
  assert.deepEqual(planBlockAppend(2, 3), { reset: false, appendFrom: 2 });
  assert.deepEqual(planBlockAppend(3, 3), { reset: false, appendFrom: 3 });
  assert.deepEqual(planBlockAppend(3, 2), { reset: true, appendFrom: 0 });
});

test('prepareTaskItems exposes settled blocks and tail while claimed', () => {
  const [item] = prepareTaskItems([
    {
      id: 's1', instruction: 'work', status: 'claimed', created_at: '2026-12-10T01:00:00Z',
      progress: '## Plan\n\nfirst section\n\nsecond sect', result: null,
    },
  ]);
  assert.equal(item.streamTail, 'second sect');
  assert.equal(item.streamSettledBlocks.length, 2);
  assert.deepEqual(item.streamSettledBlocks, item.answerBlocks.slice(0, 2));

  const [queued] = prepareTaskItems([
    { id: 's2', instruction: 'work', status: 'queued', created_at: '2026-12-10T01:00:00Z', progress: 'x\n\ny', result: null },
  ]);
  assert.deepEqual(queued.streamSettledBlocks, []);
  assert.equal(queued.streamTail, '');
});

test('formatTimestamp renders local YYYY-MM-DD HH:mm:ss and tolerates junk', () => {
  // Built from local components so the expectation holds in any TZ.
  const iso = new Date(2026, 11, 10, 9, 5, 3).toISOString();
  assert.equal(formatTimestamp(iso), '2026-12-10 09:05:03');
  const iso2 = new Date(2026, 0, 2, 23, 59, 58).toISOString();
  assert.equal(formatTimestamp(iso2), '2026-01-02 23:59:58');
  assert.equal(formatTimestamp(''), '');
  assert.equal(formatTimestamp('not a date'), '');
});

test('time chip labels compose send / read / finish times per status', () => {
  const created = new Date(2026, 11, 10, 9, 0, 0).toISOString();
  const claimed = new Date(2026, 11, 10, 9, 0, 20).toISOString();
  const updated = new Date(2026, 11, 10, 9, 2, 45).toISOString();
  assert.equal(sendTimeLabel(created), '发送时间：2026-12-10 09:00:00');
  assert.equal(sendTimeLabel(''), '');
  // Still working → the read (claimed) time, not a finish time.
  assert.equal(receiveTimeLabel('claimed', claimed, updated), '已读时间：2026-12-10 09:00:20');
  // Finished → completion time from updated_at.
  assert.equal(receiveTimeLabel('done', claimed, updated), '完成时间：2026-12-10 09:02:45');
  assert.equal(receiveTimeLabel('failed', claimed, updated), '完成时间：2026-12-10 09:02:45');
  // Queued / missing data → no chip.
  assert.equal(receiveTimeLabel('queued', '', updated), '');
  assert.equal(receiveTimeLabel('claimed', '', updated), '');
  assert.equal(receiveTimeLabel('done', claimed, ''), '');
});

test('prepareTaskItems attaches timestamps and hover time labels', () => {
  const created = new Date(2026, 11, 10, 9, 0, 0).toISOString();
  const claimed = new Date(2026, 11, 10, 9, 0, 20).toISOString();
  const updated = new Date(2026, 11, 10, 9, 2, 45).toISOString();
  const [item] = prepareTaskItems([
    {
      id: 'h1', instruction: 'work', status: 'done', created_at: created,
      claimed_at: claimed, updated_at: updated, progress: 'body', result: { summary: 'ok' },
    },
  ]);
  assert.equal(item.createdAt, created);
  assert.equal(item.claimedAt, claimed);
  assert.equal(item.updatedAt, updated);
  assert.equal(item.userTimeLabel, '发送时间：2026-12-10 09:00:00');
  assert.equal(item.assistantTimeLabel, '完成时间：2026-12-10 09:02:45');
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

test('indented fenced code survives both parse paths byte-for-byte', () => {
  // Regression guard for the "code loses its indentation" report: the
  // panel must hand fenced code through untouched — function bodies,
  // nested literals and continuation lines keep their leading spaces,
  // and a blank line inside the fence does not split the block.
  const sample = [
    '说明在前。',
    '',
    '```ts',
    'function correlationId() {',
    '  return crypto.randomUUID();',
    '}',
    '',
    'const NO_STORE = {',
    '  "Cache-Control": "no-store, max-age=0",',
    '};',
    '',
    'import {',
    '  AUTH_TRANSACTION_COOKIE,',
    '  AuthFlowError,',
    '} from "@/lib/auth/provider-adapters";',
    '```',
    '',
    '结尾段落。',
  ].join('\n');
  const expectedCode = [
    'function correlationId() {',
    '  return crypto.randomUUID();',
    '}',
    '',
    'const NO_STORE = {',
    '  "Cache-Control": "no-store, max-age=0",',
    '};',
    '',
    'import {',
    '  AUTH_TRANSACTION_COOKIE,',
    '  AuthFlowError,',
    '} from "@/lib/auth/provider-adapters";',
  ].join('\n');

  // Final-answer path.
  const blocks = parseMarkdownLite(sample);
  const codeBlocks = blocks.filter((b) => b.kind === 'code');
  assert.equal(codeBlocks.length, 1);
  assert.deepEqual(codeBlocks[0], { kind: 'code', text: expectedCode });

  // Streaming path: the settled blocks must carry the same bytes.
  const { settledBlocks, tail } = prepareStreamRender(sample);
  assert.equal(tail, '结尾段落。');
  assert.deepEqual(
    settledBlocks.filter((b) => b.kind === 'code'),
    [{ kind: 'code', text: expectedCode }],
  );

  // End to end through task preparation, claimed (streaming) and done.
  const raw = {
    id: 'ind1', instruction: 'annotate', status: 'claimed',
    created_at: '2026-12-10T01:00:00Z', progress: sample, result: null,
  };
  const [claimed] = prepareTaskItems([raw]);
  assert.deepEqual(
    claimed.streamSettledBlocks.filter((b) => b.kind === 'code'),
    [{ kind: 'code', text: expectedCode }],
  );
  const [done] = prepareTaskItems([{ ...raw, status: 'done' }]);
  assert.deepEqual(
    done.answerBlocks.filter((b) => b.kind === 'code'),
    [{ kind: 'code', text: expectedCode }],
  );
});

test('inline code spans keep their inner spacing', () => {
  assert.deepEqual(parseInline('run `a  b` now'), [
    { kind: 'text', text: 'run ' },
    { kind: 'code', text: 'a  b' },
    { kind: 'text', text: ' now' },
  ]);
  // …and the stylesheet must not collapse those spaces when rendering:
  // inline code gets an explicit pre-wrap instead of relying on
  // whatever white-space its parent block happens to use.
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.match(html, /\.answer code \{[^}]*white-space: pre-wrap/);
  assert.match(html, /\.answer pre code \{[^}]*white-space: pre/);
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
  assert.equal(connStateLabel('pending'), 'Waiting for approval');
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
  assert.ok(html.includes('stream-text'), 'streaming tail text node');
  assert.ok(html.includes('planBlockAppend'), 'webview appends settled blocks per the block plan');
  assert.ok(html.includes('streamSettledBlocks'), 'webview consumes the host stream plan');
  assert.ok(html.includes('Relay: '), 'header meta shows the configured relay');
});

test('buildPanelHtml shows hover times as per-turn chips, not a floating tooltip', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(!html.includes('id="tooltip"'), 'the shared floating tooltip is gone');
  assert.ok(!html.includes('data-tip'), 'no data-tip tooltip wiring remains');
  assert.ok(html.includes('time-chip'), 'turns carry a time chip element');
  assert.ok(html.includes('userTimeLabel'), 'user turn chip text is wired');
  assert.ok(html.includes('assistantTimeLabel'), 'assistant turn chip text is wired');
  // The chip is pinned inside the turn (no layout shift), revealed by
  // hovering the turn only, and stays hidden while it has no text.
  assert.match(html, /\.time-chip \{[^}]*position: absolute/);
  assert.match(html, /\.turn:hover \.time-chip:not\(:empty\) \{[^}]*display: block/);
  assert.match(html, /\.turn\.user \.time-chip \{[^}]*right: 0/);
  assert.match(html, /\.turn\.assistant \.time-chip \{[^}]*left: 0/);
});

test('buildPanelHtml carries the answer spacing scale as custom properties', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  for (const prop of ['--space-para: 8px', '--space-heading: 14px', '--space-heading-low: 12px',
    '--space-heading-below: 4px', '--space-block: 8px', '--space-list-after: 6px',
    '--space-item: 2px', '--answer-line-height: 1.55']) {
    assert.ok(html.includes(prop), `spacing token ${prop}`);
  }
  assert.match(html, /\.answer \{[^}]*line-height: var\(--answer-line-height\)/);
  assert.match(html, /\.stream-text \{[^}]*line-height: var\(--answer-line-height\)/,
    'streaming tail shares the answer line-height so conversion does not jump');
  assert.match(html, /\.answer > :first-child \{[^}]*margin-top: 0/,
    'a heading as first block gets no top gap');
  assert.match(html, /\.answer > :last-child \{[^}]*margin-bottom: 0/,
    'no gap after the last block');
});

test('buildPanelHtml has per-message and whole-conversation copy controls', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes('id="copyAllBtn"'), 'header copy-all button');
  assert.ok(html.includes('copyAll'), 'copy-all posts to the host');
  assert.ok(html.includes('copy-btn'), 'per-message copy button style');
  assert.ok(html.includes("type: 'copy'"), 'per-message copy posts text + key to the host');
  assert.ok(html.includes('flashCopied'), 'copied ack flashes the button');
  assert.ok(!html.includes('clipboard'), 'webview never touches the clipboard itself');
});

test('buildConversationMarkdown exports alternating sections and skips empty content', () => {
  const items = prepareTaskItems([
    { id: 'n', instruction: 'second ask', status: 'done', created_at: '2026-12-10T02:00:00Z', progress: 'second answer', result: { summary: 's2' } },
    { id: 'o', instruction: 'first ask', status: 'done', created_at: '2026-12-10T01:00:00Z', progress: 'first answer', result: { summary: 's1' } },
    { id: 'q', instruction: 'pending ask', status: 'queued', created_at: '2026-12-10T03:00:00Z' },
    { id: 'e', instruction: '', status: 'done', created_at: '2026-12-10T04:00:00Z', result: null },
  ]);
  const md = buildConversationMarkdown(toConversationOrder(items));
  assert.equal(
    md,
    '## 我\n\nfirst ask\n\n## Muse\n\nfirst answer\n\n' +
    '## 我\n\nsecond ask\n\n## Muse\n\nsecond answer\n\n' +
    '## 我\n\npending ask\n',
  );
  assert.equal(buildConversationMarkdown([]), '');
  assert.equal(buildConversationMarkdown(prepareTaskItems([
    { id: 'e', instruction: '', status: 'done', created_at: '2026-12-10T04:00:00Z', result: null },
  ])), '');
});

test('prepareTaskItems keeps the full instruction for copying', () => {
  const long = 'x'.repeat(500);
  const [item] = prepareTaskItems([
    { id: 'c1', instruction: long, status: 'queued', created_at: '2026-12-10T01:00:00Z' },
  ]);
  assert.ok(item.instruction.length <= 201, 'display preview stays capped');
  assert.equal(item.instructionText, long, 'copy source is uncapped');
});

test('canSend accepts only non-whitespace composer text', () => {
  assert.equal(canSend(''), false);
  assert.equal(canSend('   '), false);
  assert.equal(canSend('\n'), false);
  assert.equal(canSend(' \t\r\n '), false);
  assert.equal(canSend('x'), true);
  assert.equal(canSend('  do the thing  '), true);
  assert.equal(canSend('\nhello\n'), true);
});

test('buildPanelHtml greys the send button out until the composer has content', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // The button starts disabled in the markup (the composer is empty).
  assert.match(html, /<button class="send-btn" id="sendBtn"[^>]*disabled>/);
  // The webview mirrors canSend and re-evaluates the button on input.
  assert.ok(html.includes('function canSend(text)'), 'webview carries the canSend mirror');
  assert.ok(html.includes('updateSendBtn'), 'button state is centralised in updateSendBtn');
  assert.ok(html.includes("addEventListener('input'"), 'typing re-evaluates the button');
  assert.match(html, /function send\(\) \{(?:\s*\/\/[^\n]*\n)*\s*if \(!canSend\(textarea\.value\)\) return;/,
    'the send path itself no-ops on empty content');
  // The disabled look is themed and inert: muted foreground, no clicks.
  assert.match(html, /\.send-btn:disabled \{[^}]*var\(--vscode-disabledForeground/);
  assert.match(html, /\.send-btn:disabled \{[^}]*pointer-events: none/);
});

test('buildPanelHtml renders host feedback as a dismissible inline notice, not a toast', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes('id="notice"'), 'inline notice bar');
  assert.ok(html.includes('id="noticeText"'), 'notice text node');
  assert.ok(html.includes('id="noticeClose"'), 'notice dismiss button');
  assert.ok(html.includes("msg.type === 'notice'"), 'webview handles host notice messages');
  assert.ok(html.includes('showNotice'), 'notice rendering helper');
  assert.match(html, /\.notice\.error \{[^}]*var\(--vscode-errorForeground/,
    'error notices are themed with the error colours');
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
