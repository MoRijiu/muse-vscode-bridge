// Unit tests for src/writePlan.ts — the pure validation/planning half
// of the Phase 2 write tools. Run under plain node:
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertWritableRelativePath,
  awaitConfirmation,
  decodeTextFile,
  encodeTextContent,
  planEdit,
  writeError,
  ERR_CONTENT_REFUSED,
  ERR_EDIT_MISMATCH,
  ERR_PATH_REFUSED,
  MAX_WRITE_BYTES,
} from '../src/writePlan';

test('.git paths are refused, ordinary paths pass', () => {
  assert.throws(() => assertWritableRelativePath('.git/config'), new RegExp(ERR_PATH_REFUSED));
  assert.throws(() => assertWritableRelativePath('src/.git/HEAD'), new RegExp(ERR_PATH_REFUSED));
  assert.throws(() => assertWritableRelativePath(''), new RegExp(ERR_PATH_REFUSED));
  assertWritableRelativePath('src/git.ts');
  assertWritableRelativePath('.github/workflows/ci.yml');
});

test('decodeTextFile accepts UTF-8 text and refuses binary / invalid / oversized', () => {
  assert.equal(decodeTextFile(new TextEncoder().encode('héllo\n'), 'f'), 'héllo\n');
  assert.throws(
    () => decodeTextFile(new Uint8Array([0x61, 0x00, 0x62]), 'f'),
    new RegExp(ERR_CONTENT_REFUSED),
  );
  assert.throws(
    () => decodeTextFile(new Uint8Array([0xff, 0xfe, 0x61]), 'f'),
    new RegExp(ERR_CONTENT_REFUSED),
  );
  assert.throws(
    () => decodeTextFile(new Uint8Array(MAX_WRITE_BYTES + 1).fill(0x61), 'f'),
    new RegExp(ERR_CONTENT_REFUSED),
  );
});

test('encodeTextContent enforces the size cap and refuses NUL', () => {
  assert.equal(encodeTextContent('abc', 'proposed').length, 3);
  assert.throws(() => encodeTextContent('a\0b', 'proposed'), new RegExp(ERR_CONTENT_REFUSED));
  assert.throws(
    () => encodeTextContent('x'.repeat(MAX_WRITE_BYTES + 1), 'proposed'),
    new RegExp(ERR_CONTENT_REFUSED),
  );
  // Multibyte characters count as their UTF-8 bytes.
  assert.equal(encodeTextContent('é', 'proposed').length, 2);
});

test('planEdit replaces a single exact match', () => {
  assert.equal(planEdit('a b c', 'b', 'B'), 'a B c');
  // `$` sequences in the replacement stay literal.
  assert.equal(planEdit('x = 1', '1', '$& + $1'), 'x = $& + $1');
});

test('planEdit refuses zero matches and multiple matches', () => {
  assert.throws(() => planEdit('a b c', 'z', 'B'), new RegExp(`${ERR_EDIT_MISMATCH}.*not found`));
  assert.throws(() => planEdit('b b b', 'b', 'B'), new RegExp(`${ERR_EDIT_MISMATCH}.*matches 3 times`));
  assert.throws(() => planEdit('a b c', '', 'B'), new RegExp(ERR_EDIT_MISMATCH));
  assert.throws(() => planEdit('a b c', 'b', 'b'), new RegExp(ERR_EDIT_MISMATCH));
});

test('awaitConfirmation resolves approved / rejected', async () => {
  assert.equal(await awaitConfirmation(Promise.resolve('approved'), 1000), 'approved');
  assert.equal(await awaitConfirmation(Promise.resolve('rejected'), 1000), 'rejected');
});

test('awaitConfirmation times out when no decision arrives', async () => {
  const never = new Promise<'approved' | 'rejected'>(() => {});
  assert.equal(await awaitConfirmation(never, 20), 'timeout');
});

test('a late approval after the timeout is inert (race already settled)', async () => {
  let decide: (v: 'approved' | 'rejected') => void = () => {};
  const pending = new Promise<'approved' | 'rejected'>((r) => {
    decide = r;
  });
  const outcome = await awaitConfirmation(pending, 20);
  assert.equal(outcome, 'timeout');
  decide('approved'); // must not throw or change the settled outcome
});

test('writeError prefixes the machine-readable code', () => {
  assert.equal(writeError('some_code', 'details').message, 'some_code: details');
});
