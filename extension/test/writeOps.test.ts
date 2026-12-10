// Unit tests for src/writeOps.ts — the write-tool orchestration over
// an in-memory WriteHost (the stand-in for the VS Code API mock: the
// host IS the seam the real adapter implements). Covers the gate, path
// confinement, the exact-match rules end to end, and the confirmation
// approve / reject / timeout paths. Run under plain node:
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import {
  dispatchWriteTool,
  isWriteTool,
  type AppliedWrite,
  type WriteApprovalMode,
  type WriteConfirmationRequest,
  type WriteHost,
} from '../src/writeOps';

const ROOT = path.resolve('/home/dev/project');

interface FakeHost extends WriteHost {
  files: Map<string, Uint8Array>;
  confirmations: WriteConfirmationRequest[];
  applied: AppliedWrite[];
}

function fakeHost(
  decision: 'approved' | 'rejected' | 'never',
  opts: { enabled?: boolean; mode?: WriteApprovalMode } = {},
): FakeHost {
  const files = new Map<string, Uint8Array>();
  const confirmations: WriteConfirmationRequest[] = [];
  const applied: AppliedWrite[] = [];
  return {
    files,
    confirmations,
    applied,
    workspaceRoots: () => [ROOT],
    writesEnabled: () => opts.enabled ?? true,
    approvalMode: () => opts.mode ?? 'ask',
    readFileBytes: async (abs) => files.get(abs),
    writeFileBytes: async (abs, bytes) => {
      files.set(abs, bytes);
    },
    deleteFile: async (abs) => {
      files.delete(abs);
    },
    confirm: (req) => {
      confirmations.push(req);
      if (decision === 'never') return new Promise<'approved' | 'rejected'>(() => {});
      return Promise.resolve(decision);
    },
    onWriteApplied: (record) => {
      applied.push(record);
    },
  };
}

const abs = (rel: string) => path.join(ROOT, ...rel.split('/'));
const text = (absPath: string, host: FakeHost) => new TextDecoder().decode(host.files.get(absPath));

test('isWriteTool recognises exactly the three write tools', () => {
  assert.equal(isWriteTool('write_file'), true);
  assert.equal(isWriteTool('edit_file'), true);
  assert.equal(isWriteTool('delete_file'), true);
  assert.equal(isWriteTool('read_file'), false);
  assert.equal(isWriteTool('run_command'), false);
});

test('writes_disabled when the setting is off — nothing confirmed, nothing written', async () => {
  const host = fakeHost('approved', { enabled: false });
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: 'a.txt', content: 'hi' }),
    /writes_disabled/,
  );
  assert.equal(host.confirmations.length, 0);
  assert.equal(host.files.size, 0);
});

test('path escapes are rejected before any confirmation', async () => {
  const host = fakeHost('approved');
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: '../secret.txt', content: 'hi' }),
    /escapes the workspace/,
  );
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: '/etc/passwd', content: 'hi' }),
    /escapes the workspace/,
  );
  assert.equal(host.confirmations.length, 0);
});

test('.git writes are refused', async () => {
  const host = fakeHost('approved');
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: '.git/config', content: 'x' }),
    /path_refused/,
  );
  assert.equal(host.confirmations.length, 0);
});

test('approved write_file creates the file with the exact bytes', async () => {
  const host = fakeHost('approved');
  const result = (await dispatchWriteTool(host, 'write_file', {
    path: 'src/new.ts',
    content: 'export const x = 1;\n',
  })) as { path: string; bytes_written: number; created: boolean };
  assert.equal(result.path, 'src/new.ts');
  assert.equal(result.created, true);
  assert.equal(result.bytes_written, 20);
  assert.equal(text(abs('src/new.ts'), host), 'export const x = 1;\n');
  // The confirmation carried the tool name, the full original
  // (null = creation) and the proposed content for the panel's
  // confirmation card.
  assert.equal(host.confirmations.length, 1);
  const req = host.confirmations[0];
  assert.equal(req.kind, 'write');
  assert.equal(req.tool, 'write_file');
  if (req.kind === 'write') {
    assert.equal(req.original, null);
    assert.equal(req.proposed, 'export const x = 1;\n');
  }
  // And the applied write was reported for the change log.
  assert.equal(host.applied.length, 1);
  assert.equal(host.applied[0].tool, 'write_file');
  assert.equal(host.applied[0].original, null);
  assert.equal(host.applied[0].proposed, 'export const x = 1;\n');
});

test('rejected write_file writes nothing and fails with user_rejected', async () => {
  const host = fakeHost('rejected');
  host.files.set(abs('a.txt'), new TextEncoder().encode('old'));
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: 'a.txt', content: 'new' }),
    /user_rejected/,
  );
  assert.equal(text(abs('a.txt'), host), 'old');
});

test('an undecided confirmation times out and writes nothing', async () => {
  const host = fakeHost('never');
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: 'a.txt', content: 'new' }, 30),
    /confirmation_timeout/,
  );
  assert.equal(host.files.has(abs('a.txt')), false);
});

test('overwriting a binary file is refused before confirmation', async () => {
  const host = fakeHost('approved');
  host.files.set(abs('img.png'), new Uint8Array([0x89, 0x50, 0x00, 0x47]));
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: 'img.png', content: 'text' }),
    /content_refused/,
  );
  assert.equal(host.confirmations.length, 0);
});

test('oversized proposed content is refused before confirmation', async () => {
  const host = fakeHost('approved');
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: 'big.txt', content: 'x'.repeat(600 * 1024) }),
    /content_refused/,
  );
  assert.equal(host.confirmations.length, 0);
});

test('approved edit_file applies the single exact replacement', async () => {
  const host = fakeHost('approved');
  host.files.set(abs('a.ts'), new TextEncoder().encode('const a = 1;\nconst b = 2;\n'));
  const result = (await dispatchWriteTool(host, 'edit_file', {
    path: 'a.ts',
    old_string: 'const a = 1;',
    new_string: 'const a = 10;',
  })) as { created: boolean };
  assert.equal(result.created, false);
  assert.equal(text(abs('a.ts'), host), 'const a = 10;\nconst b = 2;\n');
});

test('edit_file with zero matches fails and writes nothing', async () => {
  const host = fakeHost('approved');
  host.files.set(abs('a.ts'), new TextEncoder().encode('const a = 1;\n'));
  await assert.rejects(
    dispatchWriteTool(host, 'edit_file', { path: 'a.ts', old_string: 'nope', new_string: 'x' }),
    /edit_mismatch.*not found/,
  );
  assert.equal(text(abs('a.ts'), host), 'const a = 1;\n');
  assert.equal(host.confirmations.length, 0);
});

test('edit_file with two matches fails and writes nothing', async () => {
  const host = fakeHost('approved');
  host.files.set(abs('a.ts'), new TextEncoder().encode('x();\nx();\n'));
  await assert.rejects(
    dispatchWriteTool(host, 'edit_file', { path: 'a.ts', old_string: 'x();', new_string: 'y();' }),
    /edit_mismatch.*matches 2 times/,
  );
  assert.equal(text(abs('a.ts'), host), 'x();\nx();\n');
  assert.equal(host.confirmations.length, 0);
});

test('edit_file on a missing file fails before confirmation', async () => {
  const host = fakeHost('approved');
  await assert.rejects(
    dispatchWriteTool(host, 'edit_file', { path: 'gone.ts', old_string: 'a', new_string: 'b' }),
    /path_refused.*file not found/,
  );
  assert.equal(host.confirmations.length, 0);
});

test('approved delete_file removes the file; the confirmation carries path, size and content', async () => {
  const host = fakeHost('approved');
  host.files.set(abs('old.txt'), new TextEncoder().encode('12345'));
  const result = (await dispatchWriteTool(host, 'delete_file', { path: 'old.txt' })) as {
    deleted: boolean;
    bytes: number;
  };
  assert.equal(result.deleted, true);
  assert.equal(result.bytes, 5);
  assert.equal(host.files.has(abs('old.txt')), false);
  const req = host.confirmations[0];
  assert.equal(req.kind, 'delete');
  assert.equal(req.tool, 'delete_file');
  if (req.kind === 'delete') {
    assert.equal(req.sizeBytes, 5);
    // The removed text rides along so the panel card can render the
    // deletion as a diff (all removals).
    assert.equal(req.original, '12345');
  }
  assert.equal(host.applied.length, 1);
  assert.equal(host.applied[0].proposed, null);
  assert.equal(host.applied[0].original, '12345');
});

test('rejected delete_file keeps the file', async () => {
  const host = fakeHost('rejected');
  host.files.set(abs('old.txt'), new TextEncoder().encode('keep'));
  await assert.rejects(dispatchWriteTool(host, 'delete_file', { path: 'old.txt' }), /user_rejected/);
  assert.equal(text(abs('old.txt'), host), 'keep');
});

test('delete_file on a missing file fails before confirmation', async () => {
  const host = fakeHost('approved');
  await assert.rejects(
    dispatchWriteTool(host, 'delete_file', { path: 'gone.txt' }),
    /path_refused.*file not found/,
  );
  assert.equal(host.confirmations.length, 0);
});

// ---------------------------------------------------------------------------
// Auto mode (museBridge.writeApproval = 'auto'): the owner's setting
// replaces the per-change confirmation. Writes apply immediately —
// the host's confirm() is never invoked — and every applied write is
// reported for the panel's change log. Every other rail (the
// allowWrites gate, confinement, .git, binary/oversize, exact-match)
// fires exactly as in ask mode.
// ---------------------------------------------------------------------------

test('auto mode: write_file applies with no confirmation surface at all', async () => {
  // Decision 'never' would hang an ask-mode call forever; auto mode
  // must not consult confirm() in the first place.
  const host = fakeHost('never', { mode: 'auto' });
  const result = (await dispatchWriteTool(host, 'write_file', {
    path: 'auto.ts',
    content: 'export {};\n',
  })) as { created: boolean };
  assert.equal(result.created, true);
  assert.equal(text(abs('auto.ts'), host), 'export {};\n');
  assert.equal(host.confirmations.length, 0, 'confirm() was never invoked');
  assert.equal(host.applied.length, 1, 'the applied write is reported for the change log');
  assert.equal(host.applied[0].path, 'auto.ts');
});

test('auto mode: edit_file and delete_file also apply directly', async () => {
  const host = fakeHost('rejected', { mode: 'auto' }); // a rejection would fail ask mode
  host.files.set(abs('a.ts'), new TextEncoder().encode('const a = 1;\n'));
  host.files.set(abs('gone.txt'), new TextEncoder().encode('bye'));
  await dispatchWriteTool(host, 'edit_file', {
    path: 'a.ts',
    old_string: 'const a = 1;',
    new_string: 'const a = 2;',
  });
  assert.equal(text(abs('a.ts'), host), 'const a = 2;\n');
  await dispatchWriteTool(host, 'delete_file', { path: 'gone.txt' });
  assert.equal(host.files.has(abs('gone.txt')), false);
  assert.equal(host.confirmations.length, 0);
  assert.deepEqual(
    host.applied.map((r) => r.tool),
    ['edit_file', 'delete_file'],
  );
});

test('auto mode: the allowWrites gate still refuses everything', async () => {
  const host = fakeHost('approved', { mode: 'auto', enabled: false });
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: 'a.txt', content: 'hi' }),
    /writes_disabled/,
  );
  assert.equal(host.files.size, 0);
  assert.equal(host.applied.length, 0);
});

test('auto mode: path, .git, binary, oversize and exact-match rails all still fire', async () => {
  const host = fakeHost('approved', { mode: 'auto' });
  host.files.set(abs('img.png'), new Uint8Array([0x89, 0x50, 0x00, 0x47]));
  host.files.set(abs('a.ts'), new TextEncoder().encode('x();\nx();\n'));
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: '../escape.txt', content: 'hi' }),
    /escapes the workspace/,
  );
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: '.git/config', content: 'x' }),
    /path_refused/,
  );
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: 'img.png', content: 'text' }),
    /content_refused/,
  );
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: 'big.txt', content: 'x'.repeat(600 * 1024) }),
    /content_refused/,
  );
  await assert.rejects(
    dispatchWriteTool(host, 'edit_file', { path: 'a.ts', old_string: 'x();', new_string: 'y();' }),
    /edit_mismatch/,
  );
  assert.equal(host.applied.length, 0, 'nothing was applied through any refusal');
});

test('ask mode (the default) still resolves only on the panel decision', async () => {
  const host = fakeHost('rejected'); // no mode opt → 'ask'
  host.files.set(abs('a.txt'), new TextEncoder().encode('old'));
  await assert.rejects(
    dispatchWriteTool(host, 'write_file', { path: 'a.txt', content: 'new' }),
    /user_rejected/,
  );
  assert.equal(host.applied.length, 0, 'a rejected write is not reported as applied');
});
