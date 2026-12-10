// Unit tests for src/pathGuard.ts — pure logic, run under plain node:
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { isPathInside, resolveWorkspacePath, toWorkspaceRelative } from '../src/pathGuard';

const ROOT = path.resolve('/home/dev/project');
const ROOTS = [ROOT];

test('relative path inside the workspace resolves', () => {
  const r = resolveWorkspacePath(ROOTS, 'src/a.ts');
  assert.equal(r.root, ROOT);
  assert.equal(r.absolutePath, path.join(ROOT, 'src', 'a.ts'));
  assert.equal(r.relativePath, 'src/a.ts');
});

test('empty input resolves to the workspace root', () => {
  const r = resolveWorkspacePath(ROOTS, '');
  assert.equal(r.absolutePath, ROOT);
  assert.equal(r.relativePath, '');
  const r2 = resolveWorkspacePath(ROOTS, undefined);
  assert.equal(r2.absolutePath, ROOT);
});

test('dot segments that stay inside are allowed', () => {
  const r = resolveWorkspacePath(ROOTS, 'src/../README.md');
  assert.equal(r.absolutePath, path.join(ROOT, 'README.md'));
  assert.equal(r.relativePath, 'README.md');
});

test('relative escape via .. is rejected', () => {
  assert.throws(() => resolveWorkspacePath(ROOTS, '../secret.txt'), /escapes the workspace/);
  assert.throws(() => resolveWorkspacePath(ROOTS, 'src/../../secret.txt'), /escapes the workspace/);
});

test('absolute path inside the workspace resolves', () => {
  const abs = path.join(ROOT, 'lib', 'b.ts');
  const r = resolveWorkspacePath(ROOTS, abs);
  assert.equal(r.absolutePath, abs);
  assert.equal(r.relativePath, 'lib/b.ts');
});

test('absolute path outside the workspace is rejected', () => {
  assert.throws(() => resolveWorkspacePath(ROOTS, path.resolve('/etc/passwd')), /escapes the workspace/);
});

test('sibling directory sharing a name prefix is not inside', () => {
  const sibling = path.resolve('/home/dev/project-evil/x.ts');
  assert.equal(isPathInside(ROOT, sibling), false);
  assert.throws(() => resolveWorkspacePath(ROOTS, sibling), /escapes the workspace/);
});

test('root itself counts as inside', () => {
  assert.equal(isPathInside(ROOT, ROOT), true);
  assert.equal(isPathInside(ROOT, path.join(ROOT, 'a')), true);
  assert.equal(isPathInside(ROOT, path.resolve('/home/dev')), false);
});

test('no workspace folder open is an error', () => {
  assert.throws(() => resolveWorkspacePath([], 'src/a.ts'), /no workspace folder/);
});

test('second workspace root is honoured for absolute paths', () => {
  const other = path.resolve('/home/dev/other');
  const abs = path.join(other, 'c.ts');
  const r = resolveWorkspacePath([ROOT, other], abs);
  assert.equal(r.root, other);
  assert.equal(r.relativePath, 'c.ts');
});

test('toWorkspaceRelative uses forward slashes', () => {
  const rel = toWorkspaceRelative(ROOT, path.join(ROOT, 'a', 'b', 'c.ts'));
  assert.equal(rel, 'a/b/c.ts');
});
