// Tool dispatch (DESIGN.md §4). Every handler takes the raw `args`
// object from a tool_call, validates it, and returns a
// JSON-serialisable result. Handlers throw Error with a human-readable
// message for tool-level failures; the caller turns that into
// tool_result {ok:false, error}.
//
// The five read tools live in this file. The write tools
// (write_file, edit_file, delete_file) are dispatched to
// writeOps.ts, which runs them through the museBridge.allowWrites
// opt-out and the owner's write-approval mode (writeTools.ts /
// writeUi.ts: a panel confirmation card in ask mode, immediate
// application in auto mode) before anything touches disk — they
// never execute without the WriteHost the entry point supplies.
// The execution tool (run_command, Phase 3) is dispatched to
// commandOps.ts, which runs it through the museBridge.allowCommands
// opt-out and the owner's command-approval mode (commandTools.ts /
// commandUi.ts: a panel confirmation card, or immediate execution
// for allowlisted commands in auto mode) before anything spawns —
// it never executes without the CommandHost the entry point
// supplies.
//
// All file access is confined to the open workspace folders via
// pathGuard.

import * as vscode from 'vscode';
import { isPathInside, resolveWorkspacePath, toWorkspaceRelative } from './pathGuard';
import { dispatchWriteTool, isWriteTool, type WriteHost } from './writeOps';
import { writeError, ERR_WRITES_DISABLED } from './writePlan';
import {
  dispatchCommandTool,
  isCommandTool,
  ERR_COMMANDS_DISABLED,
  type CommandHost,
} from './commandOps';

export const TOOL_NAMES = ['list_files', 'read_file', 'get_open_editors', 'get_diagnostics', 'search_text'] as const;

const MAX_LISTED_FILES = 500;
const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_LINES = 2000;
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_MATCHES = 100;
const SEARCH_EXCLUDE = '**/{node_modules,.git,dist,out}/**';

type Args = Record<string, unknown>;

function workspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

function asOptionalString(args: Args, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new Error(`argument "${key}" must be a string`);
  return v;
}

function asOptionalInt(args: Args, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new Error(`argument "${key}" must be a non-negative number`);
  }
  return Math.floor(v);
}

/** Relative (forward-slash) path for display, per workspace root. */
function displayPath(fsPath: string): string {
  for (const root of workspaceRoots()) {
    if (isPathInside(root, fsPath)) return toWorkspaceRelative(root, fsPath);
  }
  return fsPath;
}

async function listFiles(args: Args): Promise<unknown> {
  const roots = workspaceRoots();
  if (roots.length === 0) throw new Error('no workspace folder is open');
  const subPath = asOptionalString(args, 'path');
  const globArg = asOptionalString(args, 'glob');
  let pattern: string;
  if (globArg) {
    pattern = globArg;
  } else if (subPath) {
    // Validate confinement of the requested sub-path before globbing.
    const resolved = resolveWorkspacePath(roots, subPath);
    pattern = resolved.relativePath === '' ? '**/*' : `${resolved.relativePath}/**/*`;
  } else {
    pattern = '**/*';
  }
  const uris = await vscode.workspace.findFiles(pattern, SEARCH_EXCLUDE, MAX_LISTED_FILES);
  const files = uris
    .filter((u) => u.scheme === 'file')
    .map((u) => displayPath(u.fsPath))
    .sort();
  return { files, count: files.length, truncated: uris.length >= MAX_LISTED_FILES };
}

async function readFile(args: Args): Promise<unknown> {
  const roots = workspaceRoots();
  const requested = asOptionalString(args, 'path');
  if (!requested) throw new Error('argument "path" is required');
  const resolved = resolveWorkspacePath(roots, requested);
  const offset = asOptionalInt(args, 'offset') ?? 0; // 0-based start line
  const limit = asOptionalInt(args, 'limit') ?? MAX_READ_LINES; // max lines
  const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(resolved.absolutePath));
  const text = Buffer.from(bytes).toString('utf8');
  const lines = text.split('\n');
  const slice = lines.slice(offset, offset + Math.min(limit, MAX_READ_LINES));
  let content = slice.join('\n');
  let truncated = offset + slice.length < lines.length;
  const encoded = Buffer.from(content, 'utf8');
  if (encoded.length > MAX_READ_BYTES) {
    content = encoded.subarray(0, MAX_READ_BYTES).toString('utf8');
    truncated = true;
  }
  return {
    path: resolved.relativePath,
    content,
    truncated,
    total_lines: lines.length,
    offset,
    returned_lines: slice.length,
  };
}

function selectionInfo(editor: vscode.TextEditor): Record<string, unknown> | null {
  const sel = editor.selection;
  if (sel.isEmpty) return null;
  return {
    text: editor.document.getText(sel),
    start_line: sel.start.line,
    start_character: sel.start.character,
    end_line: sel.end.line,
    end_character: sel.end.character,
  };
}

async function getOpenEditors(): Promise<unknown> {
  const active = vscode.window.activeTextEditor;
  const editors = vscode.window.visibleTextEditors.map((editor) => ({
    path: editor.document.uri.scheme === 'file' ? displayPath(editor.document.uri.fsPath) : editor.document.uri.toString(),
    language_id: editor.document.languageId,
    dirty: editor.document.isDirty,
    active: active !== undefined && editor === active,
    selection: selectionInfo(editor),
  }));
  return {
    editors,
    active_file:
      active && active.document.uri.scheme === 'file' ? displayPath(active.document.uri.fsPath) : null,
  };
}

const SEVERITY_NAMES = ['error', 'warning', 'information', 'hint'];

async function getDiagnostics(args: Args): Promise<unknown> {
  const roots = workspaceRoots();
  const requested = asOptionalString(args, 'path');
  let filterPath: string | null = null;
  if (requested) {
    filterPath = resolveWorkspacePath(roots, requested).absolutePath;
  }
  const diagnostics: Record<string, unknown>[] = [];
  for (const [uri, diags] of vscode.languages.getDiagnostics()) {
    if (uri.scheme !== 'file') continue;
    if (filterPath !== null && uri.fsPath !== filterPath) continue;
    const file = displayPath(uri.fsPath);
    for (const d of diags) {
      diagnostics.push({
        file,
        severity: SEVERITY_NAMES[d.severity] ?? 'error',
        message: d.message,
        source: d.source ?? null,
        line: d.range.start.line,
        character: d.range.start.character,
        end_line: d.range.end.line,
        end_character: d.range.end.character,
      });
    }
  }
  return { diagnostics, count: diagnostics.length };
}

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf', '.zip', '.gz', '.tar',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.woff', '.woff2', '.ttf', '.mp3', '.mp4', '.mov',
]);

async function searchText(args: Args): Promise<unknown> {
  const query = asOptionalString(args, 'query');
  if (!query) throw new Error('argument "query" is required and must be a non-empty string');
  const glob = asOptionalString(args, 'glob') ?? '**/*';
  const uris = await vscode.workspace.findFiles(glob, SEARCH_EXCLUDE, MAX_SEARCH_FILES);
  const matches: Record<string, unknown>[] = [];
  let scanned = 0;
  for (const uri of uris) {
    if (matches.length >= MAX_SEARCH_MATCHES) break;
    if (uri.scheme !== 'file') continue;
    const lower = uri.fsPath.toLowerCase();
    const dot = lower.lastIndexOf('.');
    if (dot >= 0 && BINARY_EXTENSIONS.has(lower.slice(dot))) continue;
    let bytes: Uint8Array;
    try {
      bytes = await vscode.workspace.fs.readFile(uri);
    } catch {
      continue;
    }
    if (bytes.length > MAX_SEARCH_FILE_BYTES) continue;
    if (bytes.includes(0)) continue; // NUL byte: treat as binary
    scanned += 1;
    const lines = Buffer.from(bytes).toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(query)) {
        matches.push({ file: displayPath(uri.fsPath), line: i, text: lines[i].trim().slice(0, 300) });
        if (matches.length >= MAX_SEARCH_MATCHES) break;
      }
    }
  }
  return {
    matches,
    count: matches.length,
    scanned_files: scanned,
    truncated: matches.length >= MAX_SEARCH_MATCHES,
  };
}

/**
 * Dispatch one tool call. Throws on unknown tool or tool-level error.
 * Write tools route to writeOps and require the entry point's
 * WriteHost; without one they fail closed with writes_disabled.
 */
export async function dispatchTool(
  name: string,
  args: Args,
  writeHost?: WriteHost,
  commandHost?: CommandHost,
): Promise<unknown> {
  if (isWriteTool(name)) {
    if (!writeHost) {
      throw writeError(ERR_WRITES_DISABLED, 'write support is not initialised in this extension host');
    }
    return dispatchWriteTool(writeHost, name, args);
  }
  if (isCommandTool(name)) {
    if (!commandHost) {
      throw writeError(ERR_COMMANDS_DISABLED, 'command support is not initialised in this extension host');
    }
    return dispatchCommandTool(name, args, commandHost);
  }
  switch (name) {
    case 'list_files':
      return listFiles(args);
    case 'read_file':
      return readFile(args);
    case 'get_open_editors':
      return getOpenEditors();
    case 'get_diagnostics':
      return getDiagnostics(args);
    case 'search_text':
      return searchText(args);
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}
