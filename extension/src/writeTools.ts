// VS Code adapter for the Phase 2 write tools: builds the WriteHost
// that writeOps.ts orchestrates against. Everything user-facing lives
// in the extension's own panel — since v0.6.3 the confirmation is a
// card drawn by the panel webview (diff + 批准/拒绝 buttons), never a
// native modal dialog and never an editor diff view: the WriteUiCenter
// (writeUi.ts) owns the pending state, this file only hands the
// request over and reads the settings. In the owner's 'auto' approval
// mode there is no confirmation at all; the applied write is reported
// to the same center, whose session change log is the review surface.
//
// File contents are never logged here; the audit log in extension.ts
// records tool names and argument summaries only, as for read tools.

import * as vscode from 'vscode';
import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import { isPathInside } from './pathGuard';
import type { WriteHost } from './writeOps';
import type { WriteUiCenter } from './writeUi';

function fileUri(absolutePath: string): vscode.Uri {
  return vscode.Uri.file(absolutePath);
}

/** Refuse to clobber a buffer the user has not saved yet: the change
 *  was planned against the on-disk content, so diverging editor state
 *  would make the approved change different from the applied one.
 *  Fires in both approval modes — auto-applying over unsaved work
 *  would silently lose it. */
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

export function createWriteHost(center: WriteUiCenter): WriteHost {
  return {
    workspaceRoots: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    writesEnabled: () =>
      // Mirrors the declared setting default (true since v0.6.2):
      // writes are open unless the user explicitly turned them off.
      vscode.workspace.getConfiguration('museBridge').get<boolean>('allowWrites') ?? true,
    approvalMode: () =>
      // The owner's write-approval mode, read fresh for every call:
      // 'auto' only when the setting says so exactly; anything else
      // (including the declared default) is 'ask'.
      vscode.workspace.getConfiguration('museBridge').get<string>('writeApproval') === 'auto'
        ? 'auto'
        : 'ask',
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
    // The in-panel confirmation: the center registers the card and
    // resolves when the user clicks in the panel (or marks the card
    // timed out just after writeOps' own window closes).
    confirm: (request) => center.requestConfirmation(request),
    onWriteApplied: (record) => center.recordApplied(record),
  };
}
