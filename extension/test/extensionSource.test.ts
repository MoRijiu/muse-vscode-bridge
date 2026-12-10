// Static guard for the "no toast notifications" rule: the panel is
// the extension's UI, so src/extension.ts must not raise VS Code
// toast notifications. The single allowlisted exception is the modal
// confirmation inside resetIdentity — a decision the user must make,
// not a notification. (Input boxes and quick picks are input UI, not
// notifications, and are not covered here.)
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(join(__dirname, '..', '..', 'src', 'extension.ts'), 'utf8');

function occurrences(needle: string): number[] {
  const hits: number[] = [];
  for (let i = source.indexOf(needle); i !== -1; i = source.indexOf(needle, i + 1)) {
    hits.push(i);
  }
  return hits;
}

test('extension.ts raises no toast notifications', () => {
  assert.deepEqual(occurrences('showInformationMessage('), [], 'info toasts are gone');
  assert.deepEqual(occurrences('showErrorMessage('), [], 'error toasts are gone');
  assert.deepEqual(occurrences('withProgress('), [], 'no progress notifications');
});

test('the default flow offers no pairing choice — no quick pick anywhere', () => {
  assert.deepEqual(
    occurrences('showQuickPick('),
    [],
    'the generate-vs-paste quick pick is gone; the default flow just generates',
  );
});

test('the legacy paste path exists only as the Advanced command', () => {
  assert.ok(
    source.includes("registerCommand('museBridge.useExistingKey'"),
    'the Advanced command is registered',
  );
  const pkg = JSON.parse(
    readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'),
  ) as { contributes: { commands: Array<{ command: string; title: string }> } };
  const cmd = pkg.contributes.commands.find((c) => c.command === 'museBridge.useExistingKey');
  assert.ok(cmd, 'the Advanced command is contributed in package.json');
  assert.equal(cmd.title, 'Muse Bridge: Use Existing Device Key (Advanced)');
});

test('the only showWarningMessage is the modal resetIdentity confirmation', () => {
  const hits = occurrences('showWarningMessage(');
  assert.equal(hits.length, 1, 'exactly one warning dialog remains');
  const fnStart = source.indexOf('async function resetIdentity');
  assert.ok(fnStart !== -1, 'resetIdentity exists');
  const fnEnd = source.indexOf('\nfunction ', fnStart);
  assert.ok(
    hits[0] > fnStart && (fnEnd === -1 || hits[0] < fnEnd),
    'the warning dialog sits inside resetIdentity',
  );
  const callSite = source.slice(hits[0], hits[0] + 400);
  assert.ok(callSite.includes('modal: true'), 'the confirmation is modal');
});
