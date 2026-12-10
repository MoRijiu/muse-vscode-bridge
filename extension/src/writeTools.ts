// VS Code adapter for the Phase 2 write tools: builds the WriteHost
// that writeOps.ts orchestrates against. Everything user-facing lives
// here — the diff view and the modal decision — because the red line
// (DESIGN.md §5) is that a human in THIS VS Code approves every write
// before anything touches disk. There is no auto-approve path and the
// relay/agent cannot reach around this file: dispatch only happens
// through the host's confirm().
//
// File contents are never logged here; the audit log in extension.ts
// records tool names and argument summaries only, as for read tools.

import * as vscode from 'vscode';
import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isPathInside } from './pathGuard';
import { CONFIRM_TIMEOUT_MS } from './writePlan';
import type { WriteConfirmationRequest, WriteHost } from './writeOps';

const DIFF_SCHEME = 'muse-bridge-diff';
const APPROVE_WRITE = '批准写入';
const APPROVE_DELETE = '批准删除';
const REJECT = '拒绝';

/** Serves the original/proposed sides of a confirmation diff from
 *  memory. Entries are dropped as soon as the decision lands (or
 *  shortly after the confirmation timeout, if it never does). */
class DiffContentProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();

  set(uri: vscode.Uri, text: string): void {
    this.contents.set(uri.toString(), text);
  }

  delete(uri: vscode.Uri): void {
    this.contents.delete(uri.toString());
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }
}

const diffProvider = new DiffContentProvider();

export function registerWriteDiffProvider(): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, diffProvider);
}

function diffUri(relativePath: string, side: 'original' | 'proposed', nonce: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: DIFF_SCHEME,
    path: `/${relativePath}`,
    query: `side=${side}&nonce=${nonce}`,
  });
}

/** Best effort: close a leftover confirmation diff tab. */
function closeDiffTab(original: vscode.Uri, proposed: vscode.Uri): void {
  try {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input;
        if (
          input instanceof vscode.TabInputTextDiff &&
          (input.original.toString() === original.toString() ||
            input.modified.toString() === proposed.toString())
        ) {
          void vscode.window.tabGroups.close(tab);
        }
      }
    }
  } catch {
    // Tab APIs are best effort; a leftover read-only diff tab is
    // harmless and the user can close it.
  }
}

async function confirmWrite(request: Extract<WriteConfirmationRequest, { kind: 'write' }>): Promise<'approved' | 'rejected'> {
  const nonce = randomBytes(6).toString('hex');
  const originalUri = diffUri(request.path, 'original', nonce);
  const proposedUri = diffUri(request.path, 'proposed', nonce);
  diffProvider.set(originalUri, request.original ?? '');
  diffProvider.set(proposedUri, request.proposed);
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    diffProvider.delete(originalUri);
    diffProvider.delete(proposedUri);
    closeDiffTab(originalUri, proposedUri);
  };
  // If the decision never comes, writeOps stops waiting at
  // CONFIRM_TIMEOUT_MS; sweep the diff up shortly after so an
  // abandoned confirmation does not linger in the editor area.
  const sweep = setTimeout(cleanup, CONFIRM_TIMEOUT_MS + 30_000);
  sweep.unref?.();
  try {
    try {
      await vscode.commands.executeCommand(
        'vscode.diff',
        originalUri,
        proposedUri,
        `${request.path} (Muse 提议的修改)`,
      );
    } catch {
      // The modal below is the actual gate; a diff that failed to open
      // must not silently approve or block the decision.
    }
    const verb = request.original === null ? '创建文件' : '写入文件';
    const answer = await vscode.window.showWarningMessage(
      `Muse 提议${verb} ${request.path}。请先查看 diff，再决定是否批准。`,
      { modal: true },
      APPROVE_WRITE,
      REJECT,
    );
    return answer === APPROVE_WRITE ? 'approved' : 'rejected';
  } finally {
    clearTimeout(sweep);
    cleanup();
  }
}

async function confirmDelete(request: Extract<WriteConfirmationRequest, { kind: 'delete' }>): Promise<'approved' | 'rejected'> {
  const answer = await vscode.window.showWarningMessage(
    `Muse 提议删除 ${request.path}（${request.sizeBytes} 字节）。删除后无法通过桥恢复。`,
    { modal: true },
    APPROVE_DELETE,
    REJECT,
  );
  return answer === APPROVE_DELETE ? 'approved' : 'rejected';
}

function fileUri(absolutePath: string): vscode.Uri {
  return vscode.Uri.file(absolutePath);
}

/** Refuse to clobber a buffer the user has not saved yet: the diff was
 *  planned against the on-disk content, so diverging editor state
 *  would make the approved change different from the applied one. */
function assertNotDirty(absolutePath: string): void {
  const uri = fileUri(absolutePath).toString();
  const dirty = vscode.workspace.textDocuments.some((d) => d.uri.toString() === uri && d.isDirty);
  if (dirty) {
    throw new Error(`file has unsaved changes in the editor: ${absolutePath} — save or close it first`);
  }
}

/**
 * Best-effort symlink check, layered on top of writeOps' lexical
 * confinement: resolve the target (or its nearest existing ancestor)
 * through symlinks and require the real location to stay inside a
 * workspace root. Failures to resolve are ignored — the lexical check
 * has already passed and this layer only refuses what it can prove.
 */
async function assertRealPathInside(absolutePath: string): Promise<void> {
  const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  let candidate = absolutePath;
  for (;;) {
    try {
      const real = await realpath(candidate);
      const realRoots = await Promise.all(
        roots.map(async (r) => {
          try {
            return await realpath(r);
          } catch {
            return r;
          }
        }),
      );
      // When the candidate is an ancestor of the target (the target
      // itself does not exist yet), what matters is that the resolved
      // ancestor is inside a root; the remaining segments were already
      // confined lexically and contain no further symlinks.
      if (!realRoots.some((r) => isPathInside(r, real))) {
        throw new Error(`path escapes the workspace through a symlink: ${absolutePath}`);
      }
      return;
    } catch (err) {
      if (err instanceof Error && err.message.includes('escapes the workspace')) throw err;
      const parent = path.dirname(candidate);
      if (parent === candidate) return;
      candidate = parent;
    }
  }
}

export function createWriteHost(): WriteHost {
  return {
    workspaceRoots: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    writesEnabled: () =>
      // Mirrors the declared setting default (true since v0.6.2):
      // writes are open unless the user explicitly turned them off.
      vscode.workspace.getConfiguration('museBridge').get<boolean>('allowWrites') ?? true,
    readFileBytes: async (absolutePath) => {
      try {
        return await vscode.workspace.fs.readFile(fileUri(absolutePath));
      } catch (err) {
        if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') return undefined;
        throw err;
      }
    },
    writeFileBytes: async (absolutePath, bytes) => {
      assertNotDirty(absolutePath);
      await assertRealPathInside(absolutePath);
      await vscode.workspace.fs.createDirectory(fileUri(path.dirname(absolutePath)));
      await vscode.workspace.fs.writeFile(fileUri(absolutePath), bytes);
    },
    deleteFile: async (absolutePath) => {
      assertNotDirty(absolutePath);
      await assertRealPathInside(absolutePath);
      try {
        await vscode.workspace.fs.delete(fileUri(absolutePath), { useTrash: true });
      } catch {
        await vscode.workspace.fs.delete(fileUri(absolutePath), { useTrash: false });
      }
    },
    confirm: (request) => (request.kind === 'delete' ? confirmDelete(request) : confirmWrite(request)),
  };
}
