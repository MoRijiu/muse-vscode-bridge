// Unit tests for src/lineDiff.ts — the pure diff computation behind
// the panel's diff viewer. Covers the four change shapes the viewer
// must render (edit in place, create, overwrite, delete), the
// add/remove counts, context collapsing and the display cap.
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeLineDiff, splitDiffLines } from '../src/lineDiff';

test('splitDiffLines treats a trailing newline as a terminator, not a line', () => {
  assert.deepEqual(splitDiffLines(''), []);
  assert.deepEqual(splitDiffLines('a'), ['a']);
  assert.deepEqual(splitDiffLines('a\n'), ['a']);
  assert.deepEqual(splitDiffLines('a\n\nb\n'), ['a', '', 'b']);
  assert.deepEqual(splitDiffLines('a\r\nb'), ['a', 'b']);
});

test('edit in place: one line swapped, counts and numbers line up', () => {
  const diff = computeLineDiff('const a = 1;\nconst b = 2;\n', 'const a = 10;\nconst b = 2;\n');
  assert.equal(diff.added, 1);
  assert.equal(diff.removed, 1);
  assert.equal(diff.truncated, false);
  const kinds = diff.lines.map((l) => l.type);
  assert.deepEqual(kinds, ['remove', 'add', 'context']);
  const add = diff.lines.find((l) => l.type === 'add');
  assert.equal(add?.text, 'const a = 10;');
  assert.equal(add?.newNo, 1);
  const remove = diff.lines.find((l) => l.type === 'remove');
  assert.equal(remove?.oldNo, 1);
  const ctx = diff.lines.find((l) => l.type === 'context');
  assert.equal(ctx?.oldNo, 2);
  assert.equal(ctx?.newNo, 2);
});

test('creation (write_file on a new file) is all additions', () => {
  const diff = computeLineDiff(null, 'one\ntwo\nthree\n');
  assert.equal(diff.added, 3);
  assert.equal(diff.removed, 0);
  assert.ok(diff.lines.every((l) => l.type === 'add'));
  assert.deepEqual(
    diff.lines.map((l) => l.newNo),
    [1, 2, 3],
  );
});

test('deletion (delete_file) is all removals', () => {
  const diff = computeLineDiff('gone\nsoon\n', null);
  assert.equal(diff.added, 0);
  assert.equal(diff.removed, 2);
  assert.ok(diff.lines.every((l) => l.type === 'remove'));
  assert.deepEqual(
    diff.lines.map((l) => l.oldNo),
    [1, 2],
  );
});

test('overwrite with disjoint content removes everything, then adds everything', () => {
  const diff = computeLineDiff('a\nb\n', 'x\ny\nz\n');
  assert.equal(diff.removed, 2);
  assert.equal(diff.added, 3);
  assert.deepEqual(
    diff.lines.map((l) => l.type),
    ['remove', 'remove', 'add', 'add', 'add'],
  );
});

test('identical texts produce an empty diff', () => {
  const diff = computeLineDiff('same\ntext\n', 'same\ntext\n');
  assert.equal(diff.added, 0);
  assert.equal(diff.removed, 0);
  assert.deepEqual(diff.lines, []);
});

test('long unchanged runs collapse to a context window around the change', () => {
  const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const after = [...before];
  after[14] = 'line 15 changed';
  const diff = computeLineDiff(before.join('\n'), after.join('\n'));
  assert.equal(diff.added, 1);
  assert.equal(diff.removed, 1);
  // 3 context + remove + add + 3 context — the other 24 lines collapse.
  assert.equal(diff.lines.length, 8);
  assert.equal(diff.lines[0].type, 'context');
  assert.equal(diff.lines[0].text, 'line 12');
  assert.equal(diff.lines[diff.lines.length - 1].text, 'line 18');
});

test('two distant changes get a hunk separator between their windows', () => {
  const before = Array.from({ length: 40 }, (_, i) => `l${i + 1}`);
  const after = [...before];
  after[2] = 'l3*';
  after[36] = 'l37*';
  const diff = computeLineDiff(before.join('\n'), after.join('\n'));
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 2);
  assert.ok(diff.lines.some((l) => l.type === 'hunk'), 'a separator marks the skipped middle');
});

test('the display cap truncates lines but never the counts', () => {
  const before = Array.from({ length: 100 }, (_, i) => `old ${i}`).join('\n');
  const after = Array.from({ length: 100 }, (_, i) => `new ${i}`).join('\n');
  const diff = computeLineDiff(before, after, { lineCap: 10 });
  assert.equal(diff.lines.length, 10);
  assert.equal(diff.truncated, true);
  assert.equal(diff.added, 100);
  assert.equal(diff.removed, 100);
});

test('an insertion in the middle keeps surrounding line numbers honest', () => {
  const diff = computeLineDiff('a\nb\nc\n', 'a\nx\nb\nc\n');
  assert.equal(diff.added, 1);
  assert.equal(diff.removed, 0);
  const add = diff.lines.find((l) => l.type === 'add');
  assert.equal(add?.newNo, 2);
  const lastCtx = diff.lines[diff.lines.length - 1];
  assert.equal(lastCtx.text, 'c');
  assert.equal(lastCtx.oldNo, 3);
  assert.equal(lastCtx.newNo, 4);
});
