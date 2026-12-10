// Workspace path confinement — pure logic, no vscode import, unit-tested
// under plain node (see test/pathGuard.test.ts).
//
// Every path a tool call asks for must resolve to a location inside one of
// the open workspace folders. Anything else is rejected before the caller
// touches the file system. This is the extension's first line of defence:
// the relay and the agent are never trusted with paths outside the
// workspace (DESIGN.md §5).

import * as path from 'node:path';

export interface ResolvedWorkspacePath {
  /** The workspace root the path was resolved against (absolute). */
  root: string;
  /** Absolute path, guaranteed to be the root itself or inside it. */
  absolutePath: string;
  /** Path relative to the root, using forward slashes ('' for the root). */
  relativePath: string;
}

function comparable(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when `candidate` is `root` itself or lives underneath it. */
export function isPathInside(root: string, candidate: string): boolean {
  const r = comparable(root);
  const c = comparable(candidate);
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(prefix);
}

/** Convert an absolute path inside `root` to a forward-slash relative path. */
export function toWorkspaceRelative(root: string, absolutePath: string): string {
  const rel = path.relative(path.resolve(root), path.resolve(absolutePath));
  return rel.split(path.sep).join('/');
}

/**
 * Resolve a tool-supplied path against the workspace roots.
 *
 * - Empty input resolves to the first root.
 * - Absolute input must be inside one of the roots.
 * - Relative input resolves against the first root and must stay inside it
 *   (so `../secret` and `src/../../secret` are rejected, while
 *   `src/../README.md` is fine).
 *
 * Throws an Error with a human-readable message on any violation.
 */
export function resolveWorkspacePath(roots: string[], input: string | undefined | null): ResolvedWorkspacePath {
  if (!roots || roots.length === 0) {
    throw new Error('no workspace folder is open');
  }
  const raw = (input ?? '').trim();
  const firstRoot = path.resolve(roots[0]);
  if (raw === '') {
    return { root: firstRoot, absolutePath: firstRoot, relativePath: '' };
  }
  if (path.isAbsolute(raw)) {
    const absolutePath = path.resolve(raw);
    for (const root of roots) {
      const r = path.resolve(root);
      if (isPathInside(r, absolutePath)) {
        return { root: r, absolutePath, relativePath: toWorkspaceRelative(r, absolutePath) };
      }
    }
    throw new Error(`path escapes the workspace: ${input}`);
  }
  const absolutePath = path.resolve(firstRoot, raw);
  if (!isPathInside(firstRoot, absolutePath)) {
    throw new Error(`path escapes the workspace: ${input}`);
  }
  return { root: firstRoot, absolutePath, relativePath: toWorkspaceRelative(firstRoot, absolutePath) };
}
