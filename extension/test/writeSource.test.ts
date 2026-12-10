// Static guards for the Phase 2 write path, in the style of
// extensionSource.test.ts: the properties that must hold of the
// VS Code adapter no matter how it is refactored — the confirmation is
// modal, the approve buttons are the local ones, and the gate setting
// defaults to off.
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..', '..');
const writeTools = readFileSync(join(root, 'src', 'writeTools.ts'), 'utf8');
const tools = readFileSync(join(root, 'src', 'tools.ts'), 'utf8');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  contributes: { configuration: { properties: Record<string, { default?: unknown }> } };
};

test('the write confirmation is a modal dialog with local approve/reject buttons', () => {
  assert.ok(writeTools.includes('modal: true'), 'confirmation is modal');
  assert.ok(writeTools.includes('批准写入'), 'write approval button present');
  assert.ok(writeTools.includes('拒绝'), 'reject button present');
  assert.ok(writeTools.includes("'vscode.diff'"), 'a diff view is opened before the decision');
});

test('the adapter never writes without going through confirm()', () => {
  // The only fs mutations in the adapter sit behind the WriteHost
  // methods writeOps calls after approval; the raw API calls must not
  // appear anywhere else in the file (e.g. inside the confirm path).
  const mutations = writeTools.match(/workspace\.fs\.(writeFile|delete)\(/g) ?? [];
  assert.equal(mutations.length, 3, 'writeFile x1 + delete x2 (trash, then permanent fallback)');
});

test('tools.ts routes write tools to writeOps and fails closed without a host', () => {
  assert.ok(tools.includes('dispatchWriteTool'), 'write dispatch wired');
  assert.ok(tools.includes('ERR_WRITES_DISABLED'), 'fails closed when no host is supplied');
});

test('museBridge.allowWrites exists and defaults to false', () => {
  const setting = pkg.contributes.configuration.properties['museBridge.allowWrites'];
  assert.ok(setting, 'allowWrites setting declared');
  assert.equal(setting.default, false, 'writes are opt-in');
});
