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

test('every %key% in package.json resolves in both nls files', () => {
  const root = join(__dirname, '..', '..');
  const pkgText = readFileSync(join(root, 'package.json'), 'utf8');
  const keys = new Set([...pkgText.matchAll(/%([A-Za-z0-9.]+)%/g)].map((m) => m[1]));
  assert.ok(keys.size > 0, 'package.json uses localised string references');
  for (const file of ['package.nls.json', 'package.nls.zh-cn.json']) {
    const nls = JSON.parse(readFileSync(join(root, file), 'utf8')) as Record<string, string>;
    for (const key of keys) {
      assert.ok(nls[key], `${file} is missing a value for %${key}%`);
    }
  }
});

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
  // Listing strings are localised: package.json carries a %key%
  // reference and the nls files resolve it in both languages.
  assert.equal(cmd.title, '%command.useExistingKey.title%');
  const nlsEn = JSON.parse(
    readFileSync(join(__dirname, '..', '..', 'package.nls.json'), 'utf8'),
  ) as Record<string, string>;
  assert.equal(
    nlsEn['command.useExistingKey.title'],
    'Muse Bridge: Use Existing Device Key (Advanced)',
  );
  const nlsZh = JSON.parse(
    readFileSync(join(__dirname, '..', '..', 'package.nls.zh-cn.json'), 'utf8'),
  ) as Record<string, string>;
  assert.ok(nlsZh['command.useExistingKey.title'], 'zh-cn title exists for the Advanced command');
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
