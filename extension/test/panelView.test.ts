// Unit tests for src/panelView.ts — pure logic, run under plain node:
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPanelHtml, connStateLabel, escapeHtml, prepareTaskItems } from '../src/panelView';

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
  // The composer and history affordances are present.
  assert.ok(html.includes('id="instruction"'));
  assert.ok(html.includes('id="send"'));
  assert.ok(html.includes('id="refresh"'));
  assert.ok(html.includes('id="tasks"'));
});
