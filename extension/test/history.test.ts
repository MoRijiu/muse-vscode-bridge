// Unit tests for src/history.ts — the conversation history builder
// behind continuous panel conversations. Covers: completed tasks
// only, the assistant text rule (streamed body over summary), the
// new-conversation boundary, and the turn/text/total caps.
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHistory,
  finalReplyText,
  HISTORY_MAX_TURNS,
  HISTORY_TEXT_CAP,
  HISTORY_TOTAL_CAP,
} from '../src/history';
import type { BridgeTask } from '../src/relayClient';

let seq = 0;
function task(partial: Partial<BridgeTask>): BridgeTask {
  seq++;
  return {
    id: `task_${seq}`,
    device_id: 'dev_1',
    instruction: `instruction ${seq}`,
    status: 'done',
    created_at: `2026-12-10T00:${String(seq).padStart(2, '0')}:00.000Z`,
    result: { status: 'done', summary: `summary ${seq}` },
    ...partial,
  };
}

test('finalReplyText prefers the streamed body, falls back to the summary', () => {
  assert.equal(finalReplyText(task({ progress: 'streamed body', result: { summary: 'sum' } })), 'streamed body');
  assert.equal(finalReplyText(task({ progress: '', result: { summary: 'sum' } })), 'sum');
  assert.equal(finalReplyText(task({ progress: undefined, result: null })), '');
});

test('history pairs completed tasks oldest-first, user then assistant', () => {
  seq = 0;
  const t1 = task({ instruction: 'first question', progress: 'first answer' });
  const t2 = task({ instruction: 'second question', result: { summary: 'second answer' } });
  // The relay lists newest first; the builder sorts.
  const history = buildHistory([t2, t1], null);
  assert.deepEqual(history, [
    { role: 'user', text: 'first question' },
    { role: 'assistant', text: 'first answer' },
    { role: 'user', text: 'second question' },
    { role: 'assistant', text: 'second answer' },
  ]);
});

test('queued and claimed tasks contribute nothing — no final reply exists yet', () => {
  seq = 0;
  const done = task({ instruction: 'done one', progress: 'answer' });
  const claimed = task({ status: 'claimed', instruction: 'in flight', progress: 'partial…' });
  const queued = task({ status: 'queued', instruction: 'waiting', result: null });
  const history = buildHistory([done, claimed, queued], null);
  assert.deepEqual(
    history.map((h) => h.text),
    ['done one', 'answer'],
  );
});

test('failed tasks count as completed; a turn with no visible reply is skipped', () => {
  seq = 0;
  const failed = task({ status: 'failed', instruction: 'try this', result: { summary: 'it broke' } });
  const silent = task({ status: 'done', instruction: 'quiet', progress: '', result: { summary: '' } });
  const history = buildHistory([failed, silent], null);
  assert.deepEqual(
    history.map((h) => h.text),
    ['try this', 'it broke'],
  );
});

test('the new-conversation boundary excludes everything at or before it', () => {
  seq = 0;
  const t1 = task({ instruction: 'old topic', progress: 'old answer' });
  const t2 = task({ instruction: 'boundary task', progress: 'boundary answer' });
  const t3 = task({ instruction: 'new topic', progress: 'new answer' });
  const history = buildHistory([t1, t2, t3], t2.id);
  assert.deepEqual(
    history.map((h) => h.text),
    ['new topic', 'new answer'],
  );
  // A boundary at the newest task empties the history entirely.
  assert.deepEqual(buildHistory([t1, t2, t3], t3.id), []);
  // An unknown boundary id is ignored rather than wiping context.
  assert.equal(buildHistory([t1, t2, t3], 'task_unknown').length, 6);
});

test('only the newest HISTORY_MAX_TURNS pairs are kept', () => {
  seq = 0;
  const tasks: BridgeTask[] = [];
  for (let i = 0; i < HISTORY_MAX_TURNS + 3; i++) {
    tasks.push(task({ instruction: `q${i}`, progress: `a${i}` }));
  }
  const history = buildHistory(tasks, null);
  assert.equal(history.length, HISTORY_MAX_TURNS * 2);
  assert.equal(history[0].text, 'q3', 'the oldest three pairs were dropped');
  assert.equal(history[history.length - 1].text, `a${HISTORY_MAX_TURNS + 2}`);
});

test('each text is capped at HISTORY_TEXT_CAP', () => {
  seq = 0;
  const long = 'x'.repeat(HISTORY_TEXT_CAP + 500);
  const t = task({ instruction: long, progress: long });
  const history = buildHistory([t], null);
  assert.equal(history[0].text.length, HISTORY_TEXT_CAP + 1, 'cap plus the ellipsis');
  assert.ok(history[0].text.endsWith('…'));
  assert.equal(history[1].text.length, HISTORY_TEXT_CAP + 1);
});

test('the total cap drops the oldest pairs first and keeps the newest pair whole', () => {
  seq = 0;
  // Each pair is ~2 * (TEXT_CAP) chars; TOTAL_CAP fits exactly 4 such pairs.
  const fat = 'y'.repeat(HISTORY_TEXT_CAP);
  const tasks: BridgeTask[] = [];
  for (let i = 0; i < 6; i++) {
    tasks.push(task({ instruction: `q${i} ${fat}`, progress: `a${i} ${fat}` }));
  }
  const history = buildHistory(tasks, null);
  const total = history.reduce((n, h) => n + h.text.length, 0);
  assert.ok(total <= HISTORY_TOTAL_CAP + 8, `total ${total} within the cap (plus ellipses)`);
  assert.equal(history[history.length - 1].text.startsWith('a5'), true, 'the newest pair survives');
  assert.ok(history.length >= 2);
});
