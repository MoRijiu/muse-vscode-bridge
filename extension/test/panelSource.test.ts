// Static guard for the link-routing rule: links and image
// placeholders in an answer never navigate inside the webview. The
// webview posts { type: 'openExternal', url } and src/panel.ts must
// open the URL through vscode.env.openExternal — after re-checking
// that the scheme is http/https (the parser already filters, this
// is the host-side defence in depth).
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(join(__dirname, '..', '..', 'src', 'panel.ts'), 'utf8');

test('panel.ts routes openExternal messages to vscode.env.openExternal', () => {
  assert.ok(source.includes("msg.type === 'openExternal'"), 'the message is handled');
  assert.ok(source.includes('vscode.env.openExternal('), 'opening goes through the host API');
});

test('panel.ts re-checks the scheme before opening anything', () => {
  assert.ok(source.includes("uri.scheme !== 'http'"), 'non-http(s) schemes are refused');
  assert.ok(source.includes("uri.scheme !== 'https'") || source.includes("'https'"), 'https is allowed');
});

test('panel.ts answers composer preview requests through the one markdown parser', () => {
  // The webview's live draft preview round-trips through the host so
  // the draft is parsed by parseMarkdownLite itself — the single
  // parser — never by a second copy inside the webview.
  assert.ok(source.includes("msg.type === 'preview'"), 'the preview message is handled');
  assert.ok(source.includes('parseMarkdownLite('), 'the draft is parsed by parseMarkdownLite');
  assert.ok(source.includes("type: 'preview', seq"), 'the reply carries the sequence number back');
});
