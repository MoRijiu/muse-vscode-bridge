// Unit tests for src/panelView.ts — pure logic, run under plain node:
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendSuffix,
  assistantChatTime,
  buildConversationMarkdown,
  buildPanelHtml,
  canSend,
  completionFooter,
  composerKeyAction,
  connStateLabel,
  displayAnswer,
  escapeHtml,
  formatChatTime,
  hasInProgressTask,
  isNearBottom,
  clampComposerHeight,
  dragComposerHeight,
  finalCardTexts,
  flowSequenceIntact,
  formatElapsed,
  nextCodeWrap,
  parseInline,
  parseMarkdownLite,
  parseTableSeparator,
  planBlockAppend,
  pollIntervalMs,
  prepareChunkCards,
  prepareStreamRender,
  prepareTaskItems,
  receiptForStatus,
  resolveRelayUrl,
  splitStreamText,
  splitTableRow,
  toConversationOrder,
  userChatTime,
  workingPhraseAt,
  COMPOSER_MIN_HEIGHT_PX,
  DEFAULT_RELAY_URL,
  FOOTER_REASON_CAP,
  POLL_FAST_MS,
  POLL_SLOW_MS,
  WORKING_PHRASES,
  WORKING_PHRASE_MS,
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

test('prepareTaskItems carries seen_at into the item (receipt + assistant time)', () => {
  const [seen] = prepareTaskItems([
    {
      id: 's1', instruction: 'work', status: 'queued',
      created_at: '2026-12-10T01:00:00Z', seen_at: '2026-12-10T01:00:03Z', result: null,
    },
  ]);
  assert.equal(seen.seenAt, '2026-12-10T01:00:03Z');
  assert.deepEqual(seen.receipt, { label: '已读 · 处理中', checks: 2, tone: 'active' });
  assert.notEqual(seen.assistantTimeText, '', 'the read time shows while queued-but-seen');

  const [unseen] = prepareTaskItems([
    { id: 's2', instruction: 'work', status: 'queued', created_at: '2026-12-10T01:00:00Z', result: null },
  ]);
  assert.equal(unseen.seenAt, '');
  assert.deepEqual(unseen.receipt, { label: '已发送', checks: 1, tone: 'muted' });
  assert.equal(unseen.assistantTimeText, '');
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
  // Completion keeps the streamed body; done tasks get no footer
  // at all — the read receipt already conveys completion.
  assert.equal(done.answerSource, 'progress');
  assert.equal(done.answer, 'partial…');
  assert.equal(done.answerFooter, '');

  // A done task that never streamed shows its summary as the body.
  const [doneSummaryOnly] = prepareTaskItems([
    { id: 'd3', instruction: 'work', status: 'done', created_at: '2026-12-10T01:00:00Z', result: { summary: 'quick answer' } },
  ]);
  assert.equal(doneSummaryOnly.answerSource, 'summary');
  assert.equal(doneSummaryOnly.answer, 'quick answer');
  assert.equal(doneSummaryOnly.answerFooter, '');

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

test('completionFooter is empty for done and clamps the reason for failed', () => {
  // Done: no footer at all — the read receipt already conveys
  // completion, so a "完成" line after every answer was noise.
  assert.equal(completionFooter('done', 'all finished', 'the long body'), '');
  assert.equal(completionFooter('done', 'a whole paragraph of summary text', 'body'), '');
  assert.equal(completionFooter('done', 'sum', ''), '');
  assert.equal(completionFooter('done', '', 'body'), '');
  assert.equal(completionFooter('done', '', ''), '');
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

test('splitTableRow strips the outer pipes and trims cells', () => {
  assert.deepEqual(splitTableRow('| a | b |'), ['a', 'b']);
  assert.deepEqual(splitTableRow('a | b'), ['a', 'b']);
  assert.deepEqual(splitTableRow('| a|b |'), ['a', 'b']);
  assert.deepEqual(splitTableRow('| only |'), ['only']);
  assert.deepEqual(splitTableRow('||'), ['']);
});

test('parseTableSeparator reads alignments and rejects non-separators', () => {
  assert.deepEqual(parseTableSeparator('|---|---|'), [undefined, undefined]);
  assert.deepEqual(parseTableSeparator('|:--|:-:|--:|'), ['left', 'center', 'right']);
  assert.deepEqual(parseTableSeparator('| --- | ---: |'), [undefined, 'right']);
  assert.equal(parseTableSeparator('| a | b |'), null);
  assert.equal(parseTableSeparator('not a table line'), null);
  assert.equal(parseTableSeparator('| -- | x |'), null);
  assert.equal(parseTableSeparator(''), null);
});

test('parseMarkdownLite parses a pipe table with header, alignments and rows', () => {
  const blocks = parseMarkdownLite([
    '| 场景 | 视口宽 | 最终宽 |',
    '| --- | ---: | :---: |',
    '| 大屏电脑 | 1200px | **576px** |',
    '| 手机 | 375px | 343px |',
  ].join('\n'));
  assert.equal(blocks.length, 1);
  const table = blocks[0];
  assert.equal(table.kind, 'table');
  if (table.kind !== 'table') return;
  assert.deepEqual(table.aligns, [undefined, 'right', 'center']);
  assert.deepEqual(
    table.header.map((cell) => cell.map((s) => s.text).join('')),
    ['场景', '视口宽', '最终宽'],
  );
  assert.equal(table.rows.length, 2);
  assert.deepEqual(
    table.rows[0].map((cell) => cell.map((s) => s.text).join('')),
    ['大屏电脑', '1200px', '576px'],
  );
  // Inline markup inside cells is still parsed into spans.
  assert.deepEqual(table.rows[0][2], [{ kind: 'bold', text: '576px' }]);
  assert.deepEqual(
    table.rows[1].map((cell) => cell.map((s) => s.text).join('')),
    ['手机', '375px', '343px'],
  );
});

test('parseMarkdownLite accepts tables without outer pipes and pads/truncates rows', () => {
  const blocks = parseMarkdownLite(['A | B', '--- | ---', '1 | 2 | 3', '4'].join('\n'));
  const table = blocks[0];
  assert.equal(table.kind, 'table');
  if (table.kind !== 'table') return;
  assert.equal(table.rows.length, 1, 'the pipe-less line "4" ends the table body');
  // Extra cells are truncated to the header width.
  assert.deepEqual(
    table.rows[0].map((cell) => cell.map((s) => s.text).join('')),
    ['1', '2'],
  );
  // …and the trailing pipe-less line is parsed on its own, as a
  // paragraph after the table.
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].kind, 'paragraph');

  const [padded] = parseMarkdownLite(['| A | B |', '|---|---|', '| 1 |'].join('\n'));
  assert.equal(padded.kind, 'table');
  if (padded.kind === 'table') {
    assert.deepEqual(
      padded.rows[0].map((cell) => cell.map((s) => s.text).join('')),
      ['1', ''],
      'short rows are padded with empty cells',
    );
  }
});

test('parseMarkdownLite falls back to a paragraph when no valid separator follows', () => {
  // No separator row at all: the pipe lines stay plain paragraph text.
  const noSep = parseMarkdownLite('| a | b |\n| c | d |');
  assert.equal(noSep.length, 1);
  assert.equal(noSep[0].kind, 'paragraph');
  if (noSep[0].kind === 'paragraph') {
    assert.equal(noSep[0].spans.map((s) => s.text).join(''), '| a | b |\n| c | d |');
  }
  // Separator of the wrong width: also not a table.
  const wrongWidth = parseMarkdownLite('| a | b |\n|---|');
  assert.equal(wrongWidth.length, 1);
  assert.equal(wrongWidth[0].kind, 'paragraph');
  // A lone header line followed by prose.
  const prose = parseMarkdownLite('| a | b |\njust text');
  assert.equal(prose.length, 1);
  assert.equal(prose[0].kind, 'paragraph');
});

test('a table between paragraphs is its own block', () => {
  const blocks = parseMarkdownLite('前文段落\n\n| A |\n|---|\n| 1 |\n\n后文段落');
  assert.deepEqual(blocks.map((b) => b.kind), ['paragraph', 'table', 'paragraph']);
});

test('streaming never splits a table: it settles whole at its terminating blank line', () => {
  const tableText = '| A | B |\n|---|---|\n| 1 | 2 |';
  // While the table is still the growing tail (no blank line yet),
  // none of it settles — it is shown as one plain-text block.
  const growing = prepareStreamRender(`说明\n\n${tableText}`);
  assert.deepEqual(growing.settledBlocks.map((b) => b.kind), ['paragraph']);
  assert.equal(growing.tail, tableText);

  // Once the terminating blank line lands, the whole table settles at
  // once, as a single table block — a prefix of the final parse.
  const full = `说明\n\n${tableText}\n\n结尾`;
  const settled = prepareStreamRender(full);
  assert.equal(settled.tail, '结尾');
  assert.deepEqual(settled.settledBlocks.map((b) => b.kind), ['paragraph', 'table']);
  assert.deepEqual(settled.settledBlocks, parseMarkdownLite(full).slice(0, 2));

  // Growth simulation across the table boundary: settled blocks only
  // ever extend, never change shape mid-table.
  const steps = [
    '说明',
    '说明\n\n| A | B |',
    '说明\n\n| A | B |\n|---|---|',
    `说明\n\n${tableText}`,
    `说明\n\n${tableText}\n\n`,
    full,
  ];
  let prev: ReturnType<typeof prepareStreamRender>['settledBlocks'] = [];
  for (const step of steps) {
    const now = prepareStreamRender(step).settledBlocks;
    assert.deepEqual(now.slice(0, prev.length), prev);
    prev = now;
  }
  assert.deepEqual(prev.map((b) => b.kind), ['paragraph', 'table']);
});

test('parseMarkdownLite parses a blockquote run as one quote block', () => {
  const blocks = parseMarkdownLite('前文\n\n> 小口诀：min() =「封顶」\n> 第二行\n\n后文');
  assert.deepEqual(blocks.map((b) => b.kind), ['paragraph', 'quote', 'paragraph']);
  const quote = blocks[1];
  assert.equal(quote.kind, 'quote');
  if (quote.kind !== 'quote') return;
  assert.equal(quote.blocks.length, 1);
  assert.equal(quote.blocks[0].kind, 'paragraph');
  if (quote.blocks[0].kind === 'paragraph') {
    assert.equal(
      quote.blocks[0].spans.map((s) => s.text).join(''),
      '小口诀：min() =「封顶」\n第二行',
      'the literal ">" markers are stripped, the text is kept',
    );
  }
});

test('parseMarkdownLite parses quote paragraphs and lists inside a quote', () => {
  const blocks = parseMarkdownLite('> 第一段\n>\n> 第二段\n> - 甲\n> - 乙');
  assert.equal(blocks.length, 1);
  const quote = blocks[0];
  assert.equal(quote.kind, 'quote');
  if (quote.kind !== 'quote') return;
  // The bare ">" line is a blank line inside the quote: it splits
  // the inner paragraphs without ending the quote run.
  assert.deepEqual(quote.blocks.map((b) => b.kind), ['paragraph', 'paragraph', 'list']);
});

test('streaming never splits a blockquote run', () => {
  const quoteText = '> 第一行\n> 第二行';
  // Still growing: the whole run stays in the tail as plain text.
  const growing = prepareStreamRender(`说明\n\n${quoteText}`);
  assert.deepEqual(growing.settledBlocks.map((b) => b.kind), ['paragraph']);
  assert.equal(growing.tail, quoteText);
  // Terminated: the run settles whole, as one quote block, and stays
  // a prefix of the final parse as more text lands after it.
  const full = `说明\n\n${quoteText}\n\n结尾`;
  const settled = prepareStreamRender(full);
  assert.deepEqual(settled.settledBlocks.map((b) => b.kind), ['paragraph', 'quote']);
  assert.deepEqual(settled.settledBlocks, parseMarkdownLite(full).slice(0, 2));
});

test('parseMarkdownLite parses horizontal rules', () => {
  for (const rule of ['---', '***', '___', '- - -', ' * * * ']) {
    const blocks = parseMarkdownLite(`上文\n\n${rule}\n\n下文`);
    assert.deepEqual(blocks.map((b) => b.kind), ['paragraph', 'hr', 'paragraph'], `rule: ${rule}`);
  }
  // Two markers are not a rule, and mixed markers are not a rule.
  assert.equal(parseMarkdownLite('--')[0].kind, 'paragraph');
  assert.equal(parseMarkdownLite('-*-')[0].kind, 'paragraph');
});

test('parseInline parses strikethrough and italic', () => {
  assert.deepEqual(parseInline('a ~~gone~~ b'), [
    { kind: 'text', text: 'a ' },
    { kind: 'strike', text: 'gone' },
    { kind: 'text', text: ' b' },
  ]);
  assert.deepEqual(parseInline('a *soft* b'), [
    { kind: 'text', text: 'a ' },
    { kind: 'italic', text: 'soft' },
    { kind: 'text', text: ' b' },
  ]);
  assert.deepEqual(parseInline('a _soft_ b'), [
    { kind: 'text', text: 'a ' },
    { kind: 'italic', text: 'soft' },
    { kind: 'text', text: ' b' },
  ]);
  // Underscores inside identifiers are not emphasis.
  assert.deepEqual(parseInline('use snake_case_names here'), [
    { kind: 'text', text: 'use snake_case_names here' },
  ]);
  assert.deepEqual(parseInline('a ~~unclosed'), [{ kind: 'text', text: 'a ~~unclosed' }]);
});

test('parseInline links only http/https URLs and keeps other schemes literal', () => {
  assert.deepEqual(parseInline('see [docs](https://example.com/a) now'), [
    { kind: 'text', text: 'see ' },
    { kind: 'link', text: 'docs', href: 'https://example.com/a' },
    { kind: 'text', text: ' now' },
  ]);
  assert.deepEqual(parseInline('[x](http://a.example)'), [
    { kind: 'link', text: 'x', href: 'http://a.example' },
  ]);
  for (const bad of ['[x](javascript:alert(1))', '[x](data:text/html;base64,AAAA)', '[x](file:///etc/passwd)', '[x](ftp://a.example/f)', '[x](/relative/path)', '[x](not a url)']) {
    const spans = parseInline(bad);
    assert.ok(spans.every((s) => s.kind === 'text'), `stays literal: ${bad}`);
    assert.equal(spans.map((s) => s.text).join(''), bad);
  }
  assert.deepEqual(parseInline('[unclosed](https://a.example'), [
    { kind: 'text', text: '[unclosed](https://a.example' },
  ]);
});

test('parseInline images become placeholder spans, never loaded resources', () => {
  assert.deepEqual(parseInline('look ![示意图](https://a.example/x.png) end'), [
    { kind: 'text', text: 'look ' },
    { kind: 'image', text: '示意图', href: 'https://a.example/x.png' },
    { kind: 'text', text: ' end' },
  ]);
  const bad = parseInline('![x](data:image/png;base64,AAAA)');
  assert.ok(bad.every((s) => s.kind === 'text'), 'non-http image stays literal');
});

test('parseMarkdownLite nests one level of list items by indentation', () => {
  const blocks = parseMarkdownLite('- 父项一\n  - 子项甲\n  - 子项乙\n- 父项二\n    1. 子项丙');
  assert.equal(blocks.length, 1);
  const list = blocks[0];
  assert.equal(list.kind, 'list');
  if (list.kind !== 'list') return;
  assert.equal(list.items.length, 2);
  const first = list.items[0];
  assert.equal(first.spans.map((s) => s.text).join(''), '父项一');
  assert.ok(first.sub);
  assert.equal(first.sub.ordered, false);
  assert.deepEqual(
    first.sub.items.map((spans) => spans.map((s) => s.text).join('')),
    ['子项甲', '子项乙'],
  );
  // A deeper indent clamps into the same single nesting level, and
  // the sub-list flavour comes from its first item.
  const second = list.items[1];
  assert.ok(second.sub);
  assert.equal(second.sub.ordered, true);
  assert.deepEqual(
    second.sub.items.map((spans) => spans.map((s) => s.text).join('')),
    ['子项丙'],
  );
  // A flat list is untouched by all this.
  const [flat] = parseMarkdownLite('- a\n- b');
  assert.equal(flat.kind, 'list');
  if (flat.kind === 'list') {
    assert.equal(flat.items.length, 2);
    assert.equal(flat.items[0].sub, undefined);
  }
});

test('parseMarkdownLite reads task-list markers into checkbox items', () => {
  const [list] = parseMarkdownLite('- [ ] 待办事项\n- [x] 已完成\n- 普通项');
  assert.equal(list.kind, 'list');
  if (list.kind !== 'list') return;
  assert.equal(list.items.length, 3);
  assert.equal(list.items[0].task, true);
  assert.equal(list.items[0].checked, false);
  assert.equal(list.items[0].spans.map((s) => s.text).join(''), '待办事项');
  assert.equal(list.items[1].task, true);
  assert.equal(list.items[1].checked, true);
  assert.equal(list.items[2].task, undefined);
});

test('buildPanelHtml renders quotes, rules, links and task checkboxes', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes("block.kind === 'quote'"), 'webview handles quote blocks');
  assert.ok(html.includes("el('blockquote')"), 'quotes render as <blockquote>');
  // v0.5.3: no accent bar — the ">"-style left border read as a stray
  // glyph. A quote is now a quiet tinted block: rounded, padded,
  // muted text, no border at all.
  assert.ok(!/\.answer blockquote \{[^}]*border-(left|top|right|bottom)\s*:/.test(html),
    'blockquote has no border side (border-radius is fine)');
  assert.ok(!/\.answer blockquote \{[^}]*;\s*border:/.test(html),
    'blockquote has no border shorthand either');
  assert.match(html, /\.answer blockquote \{[^}]*border-radius: 6px/);
  assert.match(html, /\.answer blockquote \{[^}]*background: var\(--vscode-textBlockQuote-background/);
  assert.match(html, /\.answer blockquote \{[^}]*color: var\(--vscode-textBlockQuote-foreground/);
  assert.ok(html.includes("block.kind === 'hr'"), 'webview handles rule blocks');
  assert.ok(html.includes("el('hr')"), 'rules render as <hr>');
  // Inline additions: emphasis, strike, and host-routed links.
  assert.ok(html.includes("span.kind === 'italic'"), 'italic spans render');
  assert.ok(html.includes("span.kind === 'strike'"), 'strike spans render');
  assert.ok(html.includes("span.kind === 'del'") || html.includes("el('del'"), 'strike renders as <del>');
  assert.ok(html.includes("type: 'openExternal'"), 'link clicks are posted to the host');
  assert.ok(html.includes('preventDefault'), 'links never navigate inside the webview');
  assert.ok(html.includes('[图片：'), 'images render as text placeholders, not <img>');
  assert.ok(!html.includes("el('img')"), 'no remote image is ever loaded');
  assert.match(html, /\.answer a \{[^}]*color: var\(--vscode-textLink-foreground\)/);
  // Task items get a real (disabled) checkbox.
  assert.ok(html.includes("box.type = 'checkbox'"), 'task items render a checkbox');
  assert.ok(html.includes('box.disabled = true'), 'the checkbox is display-only');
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

test('prepareChunkCards parses finished deliveries whole and streams only the last', () => {
  const cards = prepareChunkCards(['## Plan\n\nfirst section', 'second sect'], true);
  assert.equal(cards.length, 2);
  // A finished delivery is parsed whole — its last block is NOT left
  // as a plain-text tail just because it has no trailing blank line.
  assert.equal(cards[0].tail, '');
  assert.deepEqual(cards[0].settledBlocks, parseMarkdownLite('## Plan\n\nfirst section'));
  // The last delivery is still being written: stream split applies.
  assert.deepEqual(cards[1], { settledBlocks: [], tail: 'second sect' });
  // Not streaming (final pass): the last chunk parses whole too.
  const finalCards = prepareChunkCards(['a\n\nb'], false);
  assert.deepEqual(finalCards, [{ settledBlocks: parseMarkdownLite('a\n\nb'), tail: '' }]);
  assert.deepEqual(prepareChunkCards([], true), [], 'no deliveries, no cards');
});

test('finalCardTexts: one card per delivery, result card unless it repeats the stream', () => {
  const chunks = ['Section one.', 'Section two.'];
  const progress = 'Section one.\n\nSection two.';
  // A distinct result summary is its own card after the deliveries.
  assert.deepEqual(finalCardTexts('all done', progress, chunks),
    ['Section one.', 'Section two.', 'all done']);
  // A result identical to the accumulated deliveries adds NO card —
  // the user already watched exactly that text stream in.
  assert.deepEqual(finalCardTexts(progress, progress, chunks), chunks);
  // No summary at all: just the deliveries.
  assert.deepEqual(finalCardTexts('', progress, chunks), chunks);
  // Content-free deliveries never become empty cards.
  assert.deepEqual(finalCardTexts('only result', '', ['', '  ']), ['only result']);
});

test('prepareTaskItems renders one card per delivery when chunk data exists', () => {
  const chunks = ['## Plan\n\nfirst section', 'second section'];
  const progress = chunks.join('\n\n');
  const [claimed] = prepareTaskItems([
    {
      id: 'c1', instruction: 'work', status: 'claimed', created_at: '2026-12-10T01:00:00Z',
      progress, progress_chunks: chunks, result: null,
    },
  ]);
  assert.equal(claimed.hasChunkData, true);
  assert.equal(claimed.streamCards.length, 2, 'two deliveries, two streaming cards');
  assert.deepEqual(claimed.streamCards[0].settledBlocks, parseMarkdownLite(chunks[0]),
    'blocks inside one delivery stay together in its card');
  assert.equal(claimed.streamCards[1].tail, 'second section', 'the live delivery keeps its tail');

  // Finished: the deliveries stay separate cards; a distinct summary
  // is one more card…
  const [done] = prepareTaskItems([
    {
      id: 'c2', instruction: 'work', status: 'done', created_at: '2026-12-10T01:00:00Z',
      progress, progress_chunks: chunks, result: { status: 'done', summary: 'wrapped up' },
    },
  ]);
  assert.equal(done.answerCards.length, 3, 'two deliveries + the result card');
  assert.deepEqual(done.answerCards[0], parseMarkdownLite(chunks[0]));
  assert.deepEqual(done.answerCards[1], parseMarkdownLite(chunks[1]));
  assert.deepEqual(done.answerCards[2], parseMarkdownLite('wrapped up'));

  // …but a summary that repeats the whole streamed answer does not
  // duplicate it into another card.
  const [doneEcho] = prepareTaskItems([
    {
      id: 'c3', instruction: 'work', status: 'done', created_at: '2026-12-10T01:00:00Z',
      progress, progress_chunks: chunks, result: { status: 'done', summary: progress },
    },
  ]);
  assert.equal(doneEcho.answerCards.length, 2, 'identical result text is not duplicated');
});

test('prepareTaskItems without chunk data keeps the single-card fallback', () => {
  // Older relays omit progress_chunks entirely: the whole reply is
  // one card (v0.5.4 behaviour), streamed via the legacy whole-text
  // split, and the summary never becomes a second card.
  const [claimed] = prepareTaskItems([
    {
      id: 'o1', instruction: 'work', status: 'claimed', created_at: '2026-12-10T01:00:00Z',
      progress: 'one\n\ntwo', result: null,
    },
  ]);
  assert.equal(claimed.hasChunkData, false);
  assert.equal(claimed.streamCards.length, 1, 'the whole stream is a single card');
  const [done] = prepareTaskItems([
    {
      id: 'o2', instruction: 'work', status: 'done', created_at: '2026-12-10T01:00:00Z',
      progress: 'one\n\ntwo', result: { status: 'done', summary: 'a different summary' },
    },
  ]);
  assert.equal(done.hasChunkData, false);
  assert.equal(done.answerCards.length, 1, 'single card, streamed body kept');
  assert.deepEqual(done.answerCards[0], done.answerBlocks);
  // An explicitly empty chunk list IS chunk data (new relay, no
  // deliveries yet) — not the legacy fallback.
  const [fresh] = prepareTaskItems([
    {
      id: 'o3', instruction: 'work', status: 'claimed', created_at: '2026-12-10T01:00:00Z',
      progress: '', progress_chunks: [], result: null,
    },
  ]);
  assert.equal(fresh.hasChunkData, true);
  assert.deepEqual(fresh.streamCards, []);
});

test('workingPhraseAt rotates the generic phrases on a fixed cadence', () => {
  assert.ok(WORKING_PHRASES.length >= 3, 'several phrases to rotate through');
  assert.equal(workingPhraseAt(0), WORKING_PHRASES[0]);
  assert.equal(workingPhraseAt(WORKING_PHRASE_MS - 1), WORKING_PHRASES[0]);
  assert.equal(workingPhraseAt(WORKING_PHRASE_MS), WORKING_PHRASES[1]);
  assert.equal(
    workingPhraseAt(WORKING_PHRASE_MS * WORKING_PHRASES.length),
    WORKING_PHRASES[0],
    'rotation wraps around',
  );
  assert.equal(workingPhraseAt(-5), WORKING_PHRASES[0], 'negative elapsed clamps to the first phrase');
});

test('formatElapsed renders m:ss with clamped, floored input', () => {
  assert.equal(formatElapsed(0), '0:00');
  assert.equal(formatElapsed(7_400), '0:07');
  assert.equal(formatElapsed(59_999), '0:59');
  assert.equal(formatElapsed(60_000), '1:00');
  assert.equal(formatElapsed(83_000), '1:23');
  assert.equal(formatElapsed(3_723_000), '62:03');
  assert.equal(formatElapsed(-1), '0:00');
  assert.equal(formatElapsed(Number.NaN), '0:00');
});

test('v0.6.2: the working indicator carries phrase, elapsed and a glowing card', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // Phrase + elapsed readout live inside the indicator, driven by a
  // shared ticker that only runs while something is claimed.
  assert.ok(html.includes('activity-phrase'), 'rotating phrase element');
  assert.ok(html.includes('activity-elapsed'), 'elapsed readout element');
  for (const phrase of WORKING_PHRASES) {
    assert.ok(html.includes(phrase), `phrase ${phrase} ships in the webview`);
  }
  assert.ok(html.includes('workingPhraseAt'), 'webview mirrors the phrase rotation');
  assert.ok(html.includes('formatElapsed'), 'webview mirrors the elapsed format');
  assert.ok(html.includes('setInterval(tickWorking, 500)'), 'one shared 500ms ticker');
  assert.ok(html.includes('clearInterval(workingTimer)'), 'the ticker stops when nothing works');
  // The indicator lives in the card being written (the tail area of
  // the last card) — settled cards are never re-rendered for it.
  assert.ok(html.includes('lastCard.card.appendChild(rec.activity)'),
    'indicator moves into the current card only');
  assert.match(html, /\.assistant-card\.working \{[^}]*animation: cardGlow/,
    'the working card carries the subtle glow accent');
  assert.match(html, /\.activity-elapsed \{[^}]*font-variant-numeric: tabular-nums/,
    'the elapsed readout does not jitter as digits change');
});

test('formatChatTime shows HH:mm on the same day and M月D日 HH:mm otherwise', () => {
  // All values are built from local components and compared against a
  // fixed local `now`, so the expectations hold in any timezone.
  const now = new Date(2026, 11, 10, 15, 30, 0);
  const sameDay = new Date(2026, 11, 10, 9, 5, 3).toISOString();
  assert.equal(formatChatTime(sameDay, now), '09:05');
  const sameDayLate = new Date(2026, 11, 10, 23, 59, 58).toISOString();
  assert.equal(formatChatTime(sameDayLate, now), '23:59');
  const yesterday = new Date(2026, 11, 9, 9, 5, 3).toISOString();
  assert.equal(formatChatTime(yesterday, now), '12月9日 09:05');
  const lastYear = new Date(2025, 0, 2, 8, 0, 0).toISOString();
  assert.equal(formatChatTime(lastYear, now), '1月2日 08:00');
  assert.equal(formatChatTime('', now), '');
  assert.equal(formatChatTime('not a date', now), '');
});

test('chat time helpers pick send / read / finish times per status', () => {
  const now = new Date(2026, 11, 10, 15, 0, 0);
  const created = new Date(2026, 11, 10, 9, 0, 0).toISOString();
  const claimed = new Date(2026, 11, 10, 9, 0, 20).toISOString();
  const updated = new Date(2026, 11, 10, 9, 2, 45).toISOString();
  assert.equal(userChatTime(created, now), '09:00');
  assert.equal(userChatTime('', now), '');
  // Still working → the read (claimed) time, not a finish time.
  assert.equal(assistantChatTime('claimed', claimed, updated, now), '09:00');
  // Finished → completion time from updated_at.
  assert.equal(assistantChatTime('done', claimed, updated, now), '09:02');
  assert.equal(assistantChatTime('failed', claimed, updated, now), '09:02');
  // Queued / missing data → no line.
  assert.equal(assistantChatTime('queued', '', updated, now), '');
  assert.equal(assistantChatTime('claimed', '', updated, now), '');
  assert.equal(assistantChatTime('done', claimed, '', now), '');
});

test('prepareTaskItems attaches timestamps and chat time lines', () => {
  const now = new Date(2026, 11, 10, 15, 0, 0);
  const created = new Date(2026, 11, 10, 9, 0, 0).toISOString();
  const claimed = new Date(2026, 11, 10, 9, 0, 20).toISOString();
  const updated = new Date(2026, 11, 10, 9, 2, 45).toISOString();
  const [item] = prepareTaskItems([
    {
      id: 'h1', instruction: 'work', status: 'done', created_at: created,
      claimed_at: claimed, updated_at: updated, progress: 'body', result: { summary: 'ok' },
    },
  ], 50, now);
  assert.equal(item.createdAt, created);
  assert.equal(item.claimedAt, claimed);
  assert.equal(item.updatedAt, updated);
  assert.equal(item.userTimeText, '09:00');
  assert.equal(item.assistantTimeText, '09:02');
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
  // inline code is nowrap everywhere (the v0.5.3 wrap audit — tokens
  // like calc(100vw - 2rem) must never split mid-token), while fenced
  // code keeps pre so its inner spacing and line breaks are exact.
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.match(html, /\.answer code \{[^}]*white-space: nowrap/);
  assert.match(html, /\.answer pre code \{[^}]*white-space: pre/);
});

test('parseMarkdownLite tolerates empty input and unclosed fences', () => {
  assert.deepEqual(parseMarkdownLite(''), []);
  assert.deepEqual(parseMarkdownLite('\n\n'), []);
  const blocks = parseMarkdownLite('```\ncode without end');
  assert.deepEqual(blocks, [{ kind: 'code', text: 'code without end' }]);
});

test('pollIntervalMs is fast while a task is queued or claimed', () => {
  assert.equal(pollIntervalMs([]), POLL_SLOW_MS);
  assert.equal(pollIntervalMs([{ status: 'done' }, { status: 'queued' }]), POLL_FAST_MS);
  assert.equal(pollIntervalMs([{ status: 'done' }, { status: 'claimed' }]), POLL_FAST_MS);
  assert.equal(pollIntervalMs([{ status: 'done' }, { status: 'failed' }]), POLL_SLOW_MS);
  assert.equal(hasInProgressTask([{ status: 'queued' }]), false);
  assert.equal(
    hasInProgressTask([{ status: 'queued', seenAt: '2026-01-01T00:00:30.000Z' }]),
    true,
    'a seen queued task already counts as in progress',
  );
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

test('flowSequenceIntact matches only the exact tail sequence', () => {
  const a = {}, b = {}, c = {}, notice = {};
  // The managed flow sits at the END of the child list; anything
  // before it (the notice element) is ignored.
  assert.equal(flowSequenceIntact([notice, a, b, c], [a, b, c]), true);
  assert.equal(flowSequenceIntact([a, b, c], [a, b, c]), true);
  assert.equal(flowSequenceIntact([], []), true);
  // Wrong order, a missing node, or an extra trailing node all
  // break the sequence (placement must then run).
  assert.equal(flowSequenceIntact([notice, a, c, b], [a, b, c]), false);
  assert.equal(flowSequenceIntact([notice, a, b], [a, b, c]), false);
  assert.equal(flowSequenceIntact([a, b, c, notice], [a, b, c]), false);
  assert.equal(flowSequenceIntact([a, b], [a, b, c]), false);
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
  assert.deepEqual(
    receiptForStatus('queued', '2026-01-01T00:00:30.000Z'),
    { label: '已读 · 处理中', checks: 2, tone: 'active' },
    'a seen queued task already reads as in-progress',
  );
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

test('buildPanelHtml wires the command confirmation cards', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes('updateCommandConfirmations'), 'command cards are reconciled on state pushes');
  assert.ok(html.includes('commandConfirmations'), 'the webview consumes the host command-card list');
  assert.ok(html.includes('cmd-block'), 'the command line renders in its own monospace block');
  assert.ok(html.includes("type: 'commandDecision'"), 'decisions post back as commandDecision');
  assert.ok(html.includes('批准运行'), 'the approve button is labelled for commands');
});

test('buildPanelHtml leaves no settled confirmation cards behind', () => {
  // v0.7.1 (owner's call): a decided card is removed, never collapsed
  // to an outcome line — none of the old outcome strings may render.
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(!html.includes('已批准写入'), 'no settled write outcome line');
  assert.ok(!html.includes('已拒绝 · 未写入'), 'no rejected write outcome line');
  assert.ok(!html.includes('已超时 · 未运行'), 'no timed-out command outcome line');
  assert.ok(html.includes("c.state !== 'pending'"), 'the webview renders pending cards only');
});

test('buildPanelHtml has chat bubbles, receipts and the settings gear', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes('user-bubble'), 'user bubble style');
  assert.ok(html.includes('assistant-card'), 'assistant card style');
  assert.ok(html.includes('receipt'), 'read receipt rendering');
  assert.ok(html.includes('id="settingsBtn"'), 'settings gear button');
  assert.ok(html.includes('openSettings'), 'gear button posts to the host');
  assert.ok(html.includes('Enter 发送 · Shift+Enter 换行'), 'composer key hint');
  assert.ok(html.includes('stream-text'), 'streaming tail text node');
  assert.ok(html.includes('planBlockAppend'), 'webview appends settled blocks per the block plan');
  assert.ok(html.includes('streamCards'), 'webview consumes the host per-delivery card plan');
  assert.ok(html.includes('answerCards'), 'webview consumes the host final card plan');
  assert.ok(html.includes('Relay: '), 'header meta shows the configured relay');
});

test('buildPanelHtml shows chat time lines above the bubbles, no hover chips', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(!html.includes('time-chip'), 'the hover time chips are gone');
  assert.ok(!html.includes('userTimeLabel'), 'no chip label wiring remains');
  assert.ok(!html.includes('assistantTimeLabel'), 'no chip label wiring remains');
  assert.ok(html.includes('time-line'), 'turns carry a centered time line');
  assert.ok(html.includes('userTimeText'), 'user time line text is wired');
  assert.ok(html.includes('assistantTimeText'), 'assistant time line text is wired');
  // WeChat-style: small, muted, centered, always visible (no :hover
  // reveal rule anywhere near it).
  assert.match(html, /\.time-line \{[^}]*text-align: center/);
  assert.match(html, /\.time-line \{[^}]*color: var\(--vscode-descriptionForeground\)/);
  assert.ok(!/:hover \.time-line/.test(html), 'time lines are not hover-revealed');
});

test('buildPanelHtml renders one assistant card per delivery, blocks inside it', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // v0.6.2 granularity: v0.5.2/v0.5.3 made every block its own card
  // (too fine) and v0.5.4 merged a whole reply into one card (too
  // coarse). Cards are now per DELIVERY — created on demand by the
  // createCard factory as deliveries arrive, stacked in cardsBox…
  assert.ok(html.includes('assistant-card'), 'assistant card style');
  assert.ok(html.includes('assistant-cards'), 'the per-delivery card stack exists');
  assert.ok(!html.includes('assistant-stack'), 'the per-block stack stays gone');
  assert.ok(!html.includes('assistant-bubble'), 'no per-block bubble class remains');
  assert.ok(!html.includes('addAssistantBubble'), 'no per-block bubble factory remains');
  assert.ok(html.includes('function createCard(rec)'), 'cards are born in one factory');
  assert.ok(html.includes("el('div', 'assistant-card')"), 'the factory builds card elements');
  assert.ok(html.includes('ensureCards(rec,'), 'the stack grows to the delivery count');
  // …and settled blocks append INTO their own delivery's card, in
  // order, through the single per-card sync helper.
  assert.ok(html.includes('syncCardBlocks'), 'blocks append through one per-card helper');
  assert.ok(html.includes('renderBlocks(crec.answerBox, [blocks[i]])'),
    'blocks render into their card’s answer box, in order');
});

test('v0.6.2: streaming prefixes and the final answer share their delivery cards', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // Both the claimed (streaming) path and the done/failed path sync
  // through syncCardBlocks, card by card — a delivery streamed in
  // prefixes and its final parse live in the same card, and the
  // result only ever appends one more card at the end.
  assert.ok(html.includes('syncCardBlocks(crec, sc.settledBlocks'),
    'the streaming path syncs into the per-delivery cards');
  assert.ok(html.includes('syncCardBlocks(crec, blocks'),
    'the final path syncs into the same per-delivery cards');
  // A per-card reset only empties that card's answer box in place.
  assert.ok(html.includes("crec.answerBox.textContent = ''"),
    'reset empties the card’s answer box in place');
  assert.ok(html.includes('crec.card.style.display'),
    'card visibility is toggled, never rebuilt');
  // Turns are still keyed by task id — two tasks, two turns.
  assert.ok(html.includes('turns.set(t.id, rec)'), 'turns are keyed by task id');
  assert.ok(html.includes('rec = createTurn(t)'), 'one turn per task');
});

test('buildPanelHtml renders pipe tables as real tables', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes("block.kind === 'table'"), 'webview handles table blocks');
  assert.ok(html.includes("el('table')"), 'a real <table> element is built');
  assert.ok(html.includes("el('thead')"), 'header goes in <thead>');
  assert.ok(html.includes("el('tbody')"), 'body rows go in <tbody>');
  assert.ok(html.includes('textAlign'), 'column alignment is applied to cells');
  assert.match(html, /\.answer th, \.answer td \{[^}]*border: 1px solid var\(--vscode-panel-border/);
  assert.match(html, /\.answer th \{[^}]*font-weight: 600/);
});

test('buildPanelHtml gives the header meta line bottom breathing room', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // The meta block ("Relay: … · Device: …") gets a real bottom
  // padding of its own…
  assert.match(html, /\.meta \{[^}]*padding: 6px 12px 12px/);
  // …and the stream's top padding shrinks to match, so the combined
  // gap between the meta line and the conversation lands at ~14px
  // instead of the two paddings stacking up.
  assert.match(html, /#stream \{[^}]*padding: 2px 12px 12px/);
});

test('buildPanelHtml auto-scrolls smoothly, but not on the initial render', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes("behavior: 'smooth'"), 'auto-scroll animates on updates');
  assert.ok(html.includes('scrollTo'), 'animated scroll goes through scrollTo');
  assert.ok(html.includes('hasRendered'), 'the first render is exempt from animation');
  assert.match(html, /else stream\.scrollTop = stream\.scrollHeight/,
    'initial load still snaps straight to the bottom');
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
  assert.ok(html.includes('answerCards'), 'assistant turns render the per-card parsed blocks');
  assert.ok(html.includes('toggleConnection'), 'toggle button posts to the host');
});

test('v0.5.3: the assistant card uses the full conversation width', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // The v0.5.2 stack capped itself at 88% and every bubble capped at
  // 88% of that — replies left a wide dead margin on the right. The
  // card stack (v0.5.4, per-delivery since v0.6.2) stretches the full
  // width instead, and each card in it is full width too.
  assert.match(html, /\.assistant-cards \{[^}]*align-self: stretch/);
  assert.match(html, /\.assistant-card \{[^}]*margin-right: 4px/);
  assert.ok(!/\.assistant-card \{[^}]*max-width/.test(html), 'card has no width cap');
  // User bubbles keep their content-hugging cap.
  assert.match(html, /\.bubble \{[^}]*max-width: 88%/);
});

test('v0.5.3: the assistant card is a visible card, not bare text', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // v0.5.2's bubbles existed structurally but their editorWidget
  // background matched the panel in the user's theme — replies read
  // as plain text. The card uses the input background (a surface
  // that differs from the side bar on light and dark themes) plus a
  // defining border even where the colours happen to be close.
  assert.match(html, /\.assistant-card \{[^}]*background: var\(--vscode-input-background\)/);
  assert.match(html, /\.assistant-card \{[^}]*border: 1px solid var\(--vscode-panel-border/);
  assert.match(html, /\.assistant-card \{[^}]*border-radius: 10px/);
  assert.match(html, /\.assistant-card \{[^}]*padding: 8px 10px/);
  // The user bubble keeps its accent treatment and stays distinct.
  assert.match(html, /\.user-bubble \{[^}]*background: var\(--vscode-button-background\)/);
});

test('v0.5.3 wrap audit: nothing in the stylesheet breaks text mid-token', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  const style = html.slice(html.indexOf('<style'), html.indexOf('</style>'));
  assert.ok(!style.includes('break-all'), 'no word-break: break-all anywhere');
  assert.ok(!style.includes('anywhere'), 'no overflow-wrap: anywhere anywhere');
  // Fenced code never wraps: pre + horizontal scroll.
  assert.match(html, /\.answer pre \{[^}]*white-space: pre/);
  assert.match(html, /\.answer pre \{[^}]*overflow-x: auto/);
  // Inline code never wraps either (pinned with the parse tests too).
  assert.match(html, /\.answer code \{[^}]*white-space: nowrap/);
  // Prose still wraps — at spaces, via break-word at most.
  assert.match(html, /\.answer p \{[^}]*overflow-wrap: break-word/);
  assert.match(html, /\.stream-text \{[^}]*overflow-wrap: break-word/);
});

test('v0.5.3: tables size to content and scroll instead of crushing', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.match(html, /\.table-wrap \{[^}]*overflow-x: auto/);
  assert.match(html, /\.answer table \{[^}]*width: max-content/);
  // Cells wrap at spaces first (break-word); tokens stay intact
  // because the column can grow — and in-cell code is nowrap via the
  // global .answer code rule above.
  assert.match(html, /\.answer th, \.answer td \{[^}]*overflow-wrap: break-word/);
});

test('v0.5.5: the composer carries a live Markdown preview strip above the textarea', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // The strip lives inside the composer, above the textarea, and
  // starts hidden (the draft is empty).
  assert.ok(html.includes('id="composerPreview"'), 'preview strip element');
  assert.ok(html.includes('id="composerPreviewBody"'), 'preview render target');
  assert.ok(html.indexOf('id="composerPreview"') < html.indexOf('id="instruction"'),
    'the strip sits above the textarea');
  // Capped at ~38% of the panel height, with its own vertical
  // scroll, so a long draft never pushes the send controls away.
  assert.match(html, /\.composer-preview \{[^}]*max-height: 38vh/);
  assert.match(html, /\.composer-preview \{[^}]*overflow-y: auto/);
  // Edits round-trip the draft to the host — which parses it with
  // the one parseMarkdownLite — tagged with a sequence number, and
  // only the response that still matches the latest request is
  // drawn, through the same block renderer as messages.
  assert.ok(html.includes("type: 'preview', seq, text"), 'draft posts to the host for parsing');
  assert.ok(html.includes('msg.seq === previewSeq'), 'stale preview responses are dropped');
  assert.ok(html.includes('renderBlocks(previewBody, blocks)'),
    'preview draws through the message block renderer');
  // An emptied draft hides the strip immediately, and sending (which
  // clears the draft) hides it too.
  assert.ok(html.includes('hidePreview'), 'the strip has a hide path');
  assert.match(html, /msg\.type === 'sent'\) \{[^}]*hidePreview\(\)/,
    'a sent draft hides the preview');
});

test('v0.5.5: the composer preview pauses while an IME composition is in progress', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes("addEventListener('compositionstart'"), 'composition start is tracked');
  assert.ok(html.includes("addEventListener('compositionend'"), 'composition end is tracked');
  assert.ok(html.includes('composing = false'), 'composition end clears the flag');
  assert.ok(html.includes('!composing && !e.isComposing'),
    'input during composition does not re-render the preview');
  assert.match(html, /compositionend'[^;]*\{[^}]*requestPreview\(\)/,
    'the preview refreshes once the composition commits');
});

test('v0.5.5: copy buttons survive their own copied-flash', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // Root cause of the vanishing button: the flash used to wipe the
  // button's OWN content (btn.textContent = '') and rebuild it —
  // and the check glyph it swapped into the code-block button had
  // no size rule anywhere, so the viewBox-only svg rendered at the
  // default replaced-element size and the button effectively
  // disappeared. The flash now swaps only the content of a
  // persistent inner label span: click → check shows → timeout →
  // original label back, with the button element (and its click
  // listener) untouched throughout, still present and clickable.
  assert.ok(!html.includes("btn.textContent = ''"), 'the flash never wipes the button itself');
  assert.ok(html.includes("el('span', 'btn-label'"), 'copy buttons are built with an inner label span');
  assert.ok(html.includes('btn._labelEl'), 'buttons register their label span for the flash');
  assert.ok(html.includes('const label = btn._labelEl'), 'the flash resolves the label span');
  assert.ok(html.includes('label.appendChild(checkSvg())'), 'the flash swaps the check into the span');
  assert.ok(html.includes('label.textContent = btn._restoreLabel'),
    'the restore writes the original label back into the span');
  assert.ok(html.includes('label.appendChild(copySvg())'),
    'icon buttons restore their glyph into the span');
  // The check glyph is pinned to button scale inside the spans.
  assert.match(html, /\.copy-btn \.btn-label svg, \.code-act \.btn-label svg \{[^}]*width: 12px; height: 12px/);
  // The code-block copy button keeps its text label inside the span,
  // and the header copy-all glyph is wrapped in one too.
  assert.ok(html.includes("el('span', 'btn-label', '复制')"), 'code copy label lives in the span');
  assert.ok(html.includes('<span class="btn-label">'), 'copy-all glyph is wrapped in a label span');
});

test('nextCodeWrap toggles the code-block wrap state', () => {
  assert.equal(nextCodeWrap(false), true);
  assert.equal(nextCodeWrap(true), false);
});

test('clampComposerHeight floors at the one-line minimum, not a hidden larger one', () => {
  // The floor is the smallest height the textarea can already be
  // (one line). The old 64px floor was larger than the auto-grown
  // one-line height, so the first drag movement snapped the box up.
  assert.equal(COMPOSER_MIN_HEIGHT_PX, 20, 'nominal one-line floor');
  assert.equal(clampComposerHeight(10, 800), COMPOSER_MIN_HEIGHT_PX, 'min height wins');
  assert.equal(clampComposerHeight(200, 800), 200, 'in-range heights pass through');
  assert.equal(clampComposerHeight(9999, 800), 480, 'max is 60% of the panel height');
  assert.equal(clampComposerHeight(Number.NaN, 800), COMPOSER_MIN_HEIGHT_PX,
    'non-finite input falls back to the min');
  // A measured floor (the webview measures its own) replaces the
  // nominal one — and a bogus measurement falls back to it.
  assert.equal(clampComposerHeight(5, 800, 26), 26, 'measured floor wins');
  assert.equal(clampComposerHeight(5, 800, 0), COMPOSER_MIN_HEIGHT_PX, 'zero floor ignored');
  assert.equal(clampComposerHeight(5, 800, Number.NaN), COMPOSER_MIN_HEIGHT_PX, 'NaN floor ignored');
});

test('dragComposerHeight is continuous: no snap at drag start, exact px per px', () => {
  const min = COMPOSER_MIN_HEIGHT_PX;
  // Zero movement returns the ACTUAL start height unchanged — even
  // when that height is below the old 64px floor (the snap case:
  // starting a drag from the one-line auto height jumped to 64).
  assert.equal(dragComposerHeight(min, 0, 800), min, 'no snap at the floor');
  assert.equal(dragComposerHeight(37, 0, 800), 37, 'no snap mid-range');
  // N px of pointer movement changes the height by exactly N px,
  // from the first pixel, in both directions.
  assert.equal(dragComposerHeight(37, 1, 800), 38, 'first pixel up moves exactly 1px');
  assert.equal(dragComposerHeight(37, -1, 800), 36, 'first pixel down moves exactly 1px');
  assert.equal(dragComposerHeight(37, 53, 800), 90, 'larger moves are exact too');
  assert.equal(dragComposerHeight(200, -40, 800), 160, 'shrinking is exact too');
  // The bounds still apply: the measured floor below, 60% above.
  assert.equal(dragComposerHeight(37, -100, 800), min, 'floor is the one-line minimum');
  assert.equal(dragComposerHeight(37, -100, 800, 26), 26, 'floor is the measured minimum');
  assert.equal(dragComposerHeight(400, 200, 800), 480, 'ceiling is 60% of the panel');
});

test('v0.6.2: the composer drag measures its start height and floor live', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // The drag starts from the textarea's ACTUAL rendered height…
  assert.ok(html.includes('textarea.getBoundingClientRect().height'),
    'drag start height is the rendered height at pointerdown');
  // …with the floor measured from the box itself (CSS pins it to one
  // line), never a hard-coded larger minimum.
  assert.ok(html.includes('measureComposerMinHeight'), 'the floor is measured, not assumed');
  assert.ok(html.includes("textarea.style.height = '0px'"), 'the probe requests the minimum');
  assert.match(html, /\.composer textarea \{[^}]*min-height: 1\.4em/,
    'CSS pins the same one-line floor the clamp uses');
  assert.ok(!html.includes('const min = 64'), 'the old fixed 64px floor is gone');
  assert.ok(html.includes('dragComposerHeight('), 'the webview mirrors the pure drag helper');
});

test('v0.5.3: settled code blocks carry copy and wrap-toggle buttons', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes("el('div', 'code-wrap')"), 'code blocks render inside a wrapper');
  assert.ok(html.includes('code-actions'), 'the hover action cluster exists');
  assert.ok(html.includes("'复制'"), 'a copy button is labelled 复制');
  assert.ok(html.includes("'自动换行'"), 'a wrap toggle is labelled 自动换行');
  assert.ok(html.includes("type: 'copy', key, text: block.text"),
    'code copy posts the block text through the host clipboard path');
  assert.match(html, /\.code-wrap\.wrapped pre[^{]*\{[^}]*white-space: pre-wrap/,
    'the wrapped state switches the block to pre-wrap');
  assert.ok(html.includes("classList.toggle('wrapped'"), 'the toggle flips the wrapper class');
});

test('v0.5.3: the composer has a drag handle and no CSS height cap', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  assert.ok(html.includes('id="dragHandle"'), 'drag handle element exists');
  assert.match(html, /\.drag-handle \{[^}]*cursor: ns-resize/);
  assert.ok(html.includes('pointermove'), 'dragging is pointer-driven');
  assert.ok(html.includes('composerManualHeight'), 'a dragged height is pinned in memory');
  assert.ok(!/\.composer textarea \{[^}]*max-height/.test(html),
    'the old 160px CSS cap no longer fights manual resizing');
});

test('prepareTaskItems parses the typed instruction for the user bubble, raw text kept', () => {
  const raw = '请 **重点** 看 `run()`：\n\n- 第一项\n- 第二项';
  const [item] = prepareTaskItems([
    { id: 'u1', instruction: raw, status: 'done', created_at: '2026-12-10T01:00:00Z', result: { summary: 'ok' } },
  ]);
  // The bubble gets formatted blocks: a paragraph carrying bold and
  // inline-code spans, then the list.
  assert.deepEqual(item.instructionBlocks.map((b) => b.kind), ['paragraph', 'list']);
  const para = item.instructionBlocks[0];
  assert.equal(para.kind, 'paragraph');
  if (para.kind === 'paragraph') {
    assert.ok(para.spans.some((s) => s.kind === 'bold' && s.text === '重点'));
    assert.ok(para.spans.some((s) => s.kind === 'code' && s.text === 'run()'));
  }
  // …while copy/export inputs stay the raw typed text.
  assert.equal(item.instructionText, raw);
  const md = buildConversationMarkdown([item]);
  assert.ok(md.includes(`## 我\n\n${raw}`), 'export keeps the raw markdown source');
});

test('v0.6.3: the composer carries the approval-mode selector and the new-conversation button', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // Mode selector in the composer footer, with exactly the two modes.
  assert.ok(html.includes('id="approvalSelect"'), 'the approval selector exists');
  assert.ok(html.includes('<option value="ask">批准写入</option>'), 'ask mode is offered');
  assert.ok(html.includes('<option value="auto">自动写入</option>'), 'auto mode is offered');
  // Changing it posts the mode to the host (which persists the setting).
  assert.ok(html.includes("type: 'setWriteApproval', mode: approvalSelect.value"), 'the selector reports changes');
  assert.ok(html.includes('state.writeApproval'), 'the selector mirrors the state push');
  // New conversation button (moved to the header toolbar in v0.6.4).
  assert.ok(html.includes('id="newConvoBtn"'), 'the new-conversation button exists');
  assert.ok(html.includes("postMessage({ type: 'newConversation' })"), 'the button posts the reset');
});

test('v0.6.4: the composer footer is decluttered — one-line row, caption hint, header new-conversation', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // The footer action row never wraps, so it stays one line tall.
  assert.match(html, /\.composer-row \{[^}]*flex-wrap: nowrap/, 'the action row is nowrap');
  // v0.6.6: the send button is pinned to the far right of the row
  // (owner: it looked wrong floating next to the mode selector).
  assert.match(html, /\.send-btn \{[^}]*margin-left: auto/, 'the send button is right-aligned');
  // The key hint is a caption line of its own UNDER the composer
  // box (after the send button in document order), single-line CSS.
  const hintAt = html.indexOf('class="composer-hint"');
  assert.ok(hintAt > html.indexOf('id="sendBtn"'), 'the hint caption sits below the composer box');
  assert.ok(html.includes('Enter 发送 · Shift+Enter 换行'), 'the hint text is kept');
  assert.match(html, /\.composer-hint \{[^}]*white-space: nowrap/, 'the hint can never wrap');
  // 新对话 is an icon button in the header toolbar (before <main>),
  // not a text button in the footer.
  const btnAt = html.indexOf('id="newConvoBtn"');
  assert.ok(btnAt > -1 && btnAt < html.indexOf('<main'), 'the new-conversation button lives in the header');
  assert.ok(html.includes('class="icon-btn" id="newConvoBtn"'), 'it is an icon button');
  assert.ok(html.includes('新对话 · New conversation'), 'its tooltip is bilingual');
  assert.ok(!html.includes('class="text-btn"'), 'the footer text button is gone');
  // The context chip truncates instead of squeezing the others.
  assert.match(html, /\.chip \{[^}]*text-overflow: ellipsis/, 'the chip ellipsises');
  assert.match(html, /\.chip \{[^}]*min-width: 0/, 'the chip may shrink');
});

test('v0.6.4: expanding a diff never scrolls the message list to the top', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // Placement is guarded: renders place the flow through
  // placeChildren, which is a no-op when the sequence is intact —
  // no appendChild churn of the scroll container's children.
  assert.ok(html.includes('function placeChildren(parent, expected)'), 'the guarded placer exists');
  assert.ok(html.includes('if (flowIntact(parent, expected)) return;'), 'intact sequences are left untouched');
  assert.ok(html.includes('placeChildren(stream, [...turnRoots, confirmBox, changeBox])'), 'render places the flow through the guard');
  assert.ok(html.includes('placeChildren(confirmBox, updateConfirmations('), 'confirmation cards are placed through the guard');
  assert.ok(html.includes('placeChildren(changeBox, updateChanges('), 'change entries are placed through the guard');
  // A state push restores the reader's exact scroll position; the
  // only push-driven scroll is the stick-to-bottom for a reader
  // who is already at the bottom.
  assert.ok(html.includes('const prevScrollTop = stream.scrollTop;'), 'render captures the scroll position');
  assert.ok(html.includes('stream.scrollTop = prevScrollTop;'), 'render restores it for readers in history');
  // The expand/collapse toggle itself works in place and pins the
  // clicked entry: it must not re-render the list, must not reset
  // the scroll position, and must not smooth-scroll anywhere.
  const start = html.indexOf('function createChangeRec');
  const end = html.indexOf('function updateChanges');
  assert.ok(start > -1 && end > start, 'the change-entry region is found');
  const region = html.slice(start, end);
  assert.ok(region.includes('headTopBefore'), 'the toggle records the entry position first');
  assert.ok(region.includes('stream.scrollTop +='), 'the toggle only corrects by the measured delta');
  assert.ok(!region.includes('scrollTo('), 'the toggle never scrolls the list');
  assert.ok(!region.includes('scrollTop ='), 'the toggle never assigns a scroll position');
  assert.ok(!region.includes('render(state'), 'the toggle never triggers a full render');
});

test('v0.6.3: the panel draws its own write confirmation — diff viewer, buttons, no native modal', () => {
  const html = buildPanelHtml('NONCE123', "'self'");
  // Confirmation cards render from the state payload and post the
  // decision back; the shared diff viewer draws both them and the
  // change-log entries.
  assert.ok(html.includes('updateConfirmations(state.confirmations'), 'cards render from state');
  assert.ok(html.includes("type: 'writeDecision', id: c.id, decision: 'approved'"), 'approve posts the decision');
  assert.ok(html.includes("type: 'writeDecision', id: c.id, decision: 'rejected'"), 'reject posts the decision');
  assert.ok(html.includes('function renderDiff(diff)'), 'the diff viewer exists');
  assert.ok(html.includes('diff-line '), 'diff lines carry their kind class');
  assert.ok(html.includes('updateChanges(state.changes'), 'the change log renders from state');
  assert.ok(html.includes('change-tag'), 'change entries carry the 变更 tag');
  // Decided cards are removed, not collapsed (the collapse-to-outcome
  // behaviour pinned here in v0.6.3 was overruled by the owner in
  // v0.7.1 — see the dedicated no-settled-cards test above).
  assert.ok(!html.includes('已批准写入'), 'no approved outcome line');
  assert.ok(!html.includes('已拒绝 · 未写入'), 'no rejected outcome line');
  assert.ok(!html.includes('已超时 · 未写入'), 'no timeout outcome line');
});
