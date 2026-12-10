// Static guards for the write path, in the style of
// extensionSource.test.ts: the properties that must hold of the
// VS Code adapter no matter how it is refactored — since v0.6.3 the
// confirmation is drawn by the panel itself (no native modal dialog
// anywhere in the write path), the approval mode is the owner's
// setting, writes stay open by default (the allowWrites opt-out),
// the old mode setting is deprecated rather than live, and the
// dirty-buffer rail guards both write entry points.
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..', '..');
const writeTools = readFileSync(join(root, 'src', 'writeTools.ts'), 'utf8');
const tools = readFileSync(join(root, 'src', 'tools.ts'), 'utf8');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  contributes: {
    configuration: {
      properties: Record<string, { default?: unknown; enum?: string[] }>;
    };
  };
};

test('the write path uses NO native modal dialog — confirmation lives in the panel', () => {
  assert.ok(!writeTools.includes('showWarningMessage'), 'no warning modal in the write adapter');
  assert.ok(!writeTools.includes('showInformationMessage'), 'no info modal in the write adapter');
  assert.ok(!writeTools.includes('showErrorMessage'), 'no error modal in the write adapter');
  assert.ok(!writeTools.includes('modal:'), 'no modal option anywhere in the write adapter');
  assert.ok(
    !writeTools.includes('vscode.diff') && !writeTools.includes('registerTextDocumentContentProvider'),
    'the native diff view is gone too — the panel card is the diff surface',
  );
});

test('the adapter delegates confirmation and applied-write records to the panel center', () => {
  assert.ok(writeTools.includes('center.requestConfirmation(request)'), 'confirm() hands over to the WriteUiCenter');
  assert.ok(writeTools.includes('center.recordApplied(record)'), 'applied writes are recorded for the change log');
  assert.ok(writeTools.includes("get<string>('writeApproval')"), 'the approval mode is read from the setting');
});

test('the adapter never writes without going through the host seam', () => {
  // The only fs mutations in the adapter sit behind the WriteHost
  // methods writeOps calls after approval (or, in auto mode, after
  // the owner's setting allowed it); the raw API calls must not
  // appear anywhere else in the file.
  const mutations = writeTools.match(/workspace\.fs\.(writeFile|delete)\(/g) ?? [];
  assert.equal(mutations.length, 3, 'writeFile x1 + delete x2 (trash, then permanent fallback)');
});

test('the dirty-buffer rail guards both write entry points', () => {
  const guards = writeTools.match(/assertNotDirty\(absolutePath\)/g) ?? [];
  assert.equal(guards.length, 2, 'writeFileBytes and deleteFile both refuse dirty buffers');
  assert.ok(writeTools.includes('useTrash: true'), 'deletes go to trash first (recoverable)');
});

test('tools.ts routes write tools to writeOps and fails closed without a host', () => {
  assert.ok(tools.includes('dispatchWriteTool'), 'write dispatch wired');
  assert.ok(tools.includes('ERR_WRITES_DISABLED'), 'fails closed when no host is supplied');
});

test('museBridge.allowWrites exists and defaults to true (writes open, confirmation is the gate)', () => {
  const setting = pkg.contributes.configuration.properties['museBridge.allowWrites'];
  assert.ok(setting, 'allowWrites setting declared');
  assert.equal(setting.default, true, 'writes are open by default since v0.6.2');
});

test("museBridge.writeApproval is the owner's ask|auto setting, defaulting to ask", () => {
  const setting = pkg.contributes.configuration.properties['museBridge.writeApproval'];
  assert.ok(setting, 'writeApproval setting declared');
  assert.equal(setting.default, 'ask', 'ask is the default: every change is confirmed in the panel');
  assert.deepEqual(setting.enum, ['ask', 'auto'], 'exactly the two modes the owner asked for');
});

test('museBridge.mode is deprecated, not a live permission mode', () => {
  const setting = pkg.contributes.configuration.properties['museBridge.mode'] as
    | { deprecationMessage?: string }
    | undefined;
  assert.ok(setting, 'mode setting kept for back-compat parsing');
  assert.ok(setting.deprecationMessage, 'mode is marked deprecated');
});
