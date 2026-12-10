// Unit tests for src/writeUi.ts — the panel write-UI center: pending
// confirmation cards (ask mode) and the session change log. Covers
// the decision flow (approve/reject resolve the promise, late
// decisions are inert), the timeout flip, and the change-log bounds.
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WriteUiCenter,
  MAX_CHANGE_RECORDS,
  MAX_RESOLVED_CONFIRMATIONS,
} from '../src/writeUi';
import type { WriteConfirmationRequest } from '../src/writeOps';

const writeReq: WriteConfirmationRequest = {
  kind: 'write',
  tool: 'edit_file',
  path: 'src/a.ts',
  original: 'const a = 1;\n',
  proposed: 'const a = 2;\n',
};

test('a pending confirmation renders as a card with the computed diff', async () => {
  const center = new WriteUiCenter();
  let pendingFired = false;
  center.onNewPending = () => {
    pendingFired = true;
  };
  const decision = center.requestConfirmation(writeReq);
  assert.equal(pendingFired, true, 'the panel is told to reveal itself');
  const cards = center.listConfirmations();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].state, 'pending');
  assert.equal(cards[0].tool, 'edit_file');
  assert.equal(cards[0].path, 'src/a.ts');
  assert.equal(cards[0].diff.added, 1);
  assert.equal(cards[0].diff.removed, 1);
  assert.equal(center.decide(cards[0].id, 'approved'), true);
  assert.equal(await decision, 'approved');
  assert.equal(center.listConfirmations()[0].state, 'approved');
});

test('rejection resolves the promise as rejected and collapses the card', async () => {
  const center = new WriteUiCenter();
  const decision = center.requestConfirmation(writeReq);
  const id = center.listConfirmations()[0].id;
  assert.equal(center.decide(id, 'rejected'), true);
  assert.equal(await decision, 'rejected');
  assert.equal(center.listConfirmations()[0].state, 'rejected');
});

test('a late decision is inert: unknown and settled ids refuse', async () => {
  const center = new WriteUiCenter();
  const decision = center.requestConfirmation(writeReq);
  const id = center.listConfirmations()[0].id;
  assert.equal(center.decide('wc_nope', 'approved'), false);
  assert.equal(center.decide(id, 'approved'), true);
  assert.equal(await decision, 'approved');
  // A second click (or a click after the tool call already settled)
  // changes nothing.
  assert.equal(center.decide(id, 'rejected'), false);
  assert.equal(center.listConfirmations()[0].state, 'approved');
});

test('an undecided card flips to timeout just after the window closes', async () => {
  const center = new WriteUiCenter();
  const decision = center.requestConfirmation(writeReq, 10);
  const id = center.listConfirmations()[0].id;
  // The promise resolves (as a rejection the caller has already
  // stopped waiting for) once the expiry timer fires — at the
  // caller's window plus the grace. (The ref'd sleep keeps this
  // process alive across the center's unref'd timer.)
  const outcome = await Promise.race([
    decision,
    new Promise((resolve) => setTimeout(() => resolve('slept'), 3_000)),
  ]);
  assert.equal(outcome, 'rejected');
  assert.equal(center.listConfirmations()[0].state, 'timeout');
  assert.equal(center.decide(id, 'approved'), false, 'a post-timeout approval is inert');
});

test('delete confirmations carry path + size and an all-removals diff', () => {
  const center = new WriteUiCenter();
  void center.requestConfirmation({
    kind: 'delete',
    tool: 'delete_file',
    path: 'old.txt',
    sizeBytes: 11,
    original: 'hello\nworld\n',
  });
  const card = center.listConfirmations()[0];
  assert.equal(card.kind, 'delete');
  assert.equal(card.sizeBytes, 11);
  assert.equal(card.diff.removed, 2);
  assert.equal(card.diff.added, 0);
  center.decide(card.id, 'approved');
});

test('a binary delete has no diff — the card falls back to path + size', () => {
  const center = new WriteUiCenter();
  void center.requestConfirmation({
    kind: 'delete',
    tool: 'delete_file',
    path: 'img.png',
    sizeBytes: 4096,
  });
  const card = center.listConfirmations()[0];
  assert.deepEqual(card.diff.lines, []);
  assert.equal(card.diff.removed, 0);
  center.decide(card.id, 'rejected');
});

test('resolved cards are retained only up to the cap; pending ones always stay', async () => {
  const center = new WriteUiCenter();
  for (let i = 0; i < MAX_RESOLVED_CONFIRMATIONS + 5; i++) {
    const decision = center.requestConfirmation({ ...writeReq, path: `f${i}.txt` });
    const card = center.listConfirmations().find((c) => c.state === 'pending');
    assert.ok(card);
    center.decide(card.id, 'approved');
    await decision;
  }
  const stuck = center.requestConfirmation({ ...writeReq, path: 'stuck.txt' });
  const cards = center.listConfirmations();
  assert.equal(cards.filter((c) => c.state !== 'pending').length, MAX_RESOLVED_CONFIRMATIONS);
  assert.equal(cards[cards.length - 1].path, 'stuck.txt', 'the pending card survives pruning');
  center.decide(cards[cards.length - 1].id, 'rejected');
  await stuck;
});

test('applied writes land in the change log with their diffs (both modes use this)', () => {
  const center = new WriteUiCenter();
  center.recordApplied({ tool: 'write_file', path: 'new.ts', original: null, proposed: 'a\nb\n' });
  center.recordApplied({
    tool: 'edit_file',
    path: 'a.ts',
    original: 'x = 1\n',
    proposed: 'x = 2\n',
  });
  center.recordApplied({
    tool: 'delete_file',
    path: 'old.txt',
    original: 'bye\n',
    proposed: null,
    sizeBytes: 4,
  });
  const changes = center.listChanges();
  assert.equal(changes.length, 3);
  assert.equal(changes[0].diff.added, 2, 'a creation is all additions');
  assert.equal(changes[1].diff.added, 1);
  assert.equal(changes[1].diff.removed, 1);
  assert.equal(changes[2].diff.removed, 1, 'a deletion is all removals');
  assert.equal(changes[2].sizeBytes, 4);
});

test('the change log evicts the oldest records past its cap', () => {
  const center = new WriteUiCenter();
  for (let i = 0; i < MAX_CHANGE_RECORDS + 3; i++) {
    center.recordApplied({ tool: 'write_file', path: `f${i}.ts`, original: null, proposed: 'x\n' });
  }
  const changes = center.listChanges();
  assert.equal(changes.length, MAX_CHANGE_RECORDS);
  assert.equal(changes[0].path, 'f3.ts', 'the oldest three were evicted');
  assert.equal(changes[changes.length - 1].path, `f${MAX_CHANGE_RECORDS + 2}.ts`);
});

test('onChange fires for requests, decisions and applied writes', async () => {
  const center = new WriteUiCenter();
  let fires = 0;
  center.onChange = () => {
    fires++;
  };
  const decision = center.requestConfirmation(writeReq);
  center.decide(center.listConfirmations()[0].id, 'approved');
  await decision;
  center.recordApplied({ tool: 'write_file', path: 'x.ts', original: null, proposed: 'y\n' });
  assert.equal(fires, 3);
});
