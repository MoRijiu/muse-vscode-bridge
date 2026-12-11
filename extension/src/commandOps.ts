// Orchestration for the Phase 3 execution tool (run_command) — pure
// logic over an injected CommandHost, no vscode import, unit-tested
// under plain node (see test/commandOps.test.ts). commandTools.ts
// builds the real host (child_process + panel confirmation);
// tests build an in-memory one.
//
// Flow for every call, in order:
//   1. the museBridge.allowCommands gate (commands_disabled when off);
//   2. argument validation + working-directory confinement to the
//      open workspace folders (pathGuard);
//   3. the owner's command-approval mode (museBridge.commandApproval),
//      read fresh through the host for every call:
//      - 'ask' (default): LOCAL confirmation through the host — the
//        panel shows a confirmation card with the exact command line
//        and the call resolves only when the user clicks 批准/拒绝
//        there, or fails with confirmation_timeout after
//        COMMAND_CONFIRM_TIMEOUT_MS; a rejection fails with
//        user_rejected;
//      - 'auto': a command whose text matches the owner's allowlist
//        (museBridge.commandAllowlist, case-insensitive prefix match)
//        runs immediately; anything else STILL goes through the
//        confirmation card — auto widens the allowlist, it never
//        disables confirmation wholesale. Both settings are the
//        owner's own, chosen in Settings — never something a tool
//        call or a task message can switch on.
//   4. only then does the host spawn the process; output is capped
//      per stream and reported with its exit code / timeout flag.

import { resolveWorkspacePath } from './pathGuard';
import { awaitConfirmation, writeError } from './writePlan';

export const COMMAND_TOOL_NAMES = ['run_command'] as const;
export type CommandToolName = (typeof COMMAND_TOOL_NAMES)[number];

export function isCommandTool(name: string): boolean {
  return (COMMAND_TOOL_NAMES as readonly string[]).includes(name);
}

export const ERR_COMMANDS_DISABLED = 'commands_disabled';
export const ERR_USER_REJECTED = 'user_rejected';
export const ERR_CONFIRMATION_TIMEOUT = 'confirmation_timeout';

/** How long the command confirmation card may stay undecided. The
 *  write window (300s) would leave almost nothing for execution
 *  under the relay's 330s tool-call cap, so commands decide in
 *  120s; worst case 120s deciding + 180s running = 300s < 330s. */
export const COMMAND_CONFIRM_TIMEOUT_MS = 120_000;

/** Default kill window for a command that does not say otherwise. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
/** Hard ceiling for a command's own timeout argument. */
export const MAX_COMMAND_TIMEOUT_MS = 180_000;

/** Per-stream output cap in the tool result (chars, post-decode). */
export const MAX_OUTPUT_CHARS = 32_768;

/** Longest command line a single call may carry. */
export const MAX_COMMAND_CHARS = 4_096;

/** How a command lands, chosen by the owner
 *  (museBridge.commandApproval): 'ask' = every command is confirmed
 *  in the panel first (default); 'auto' = allowlisted commands run
 *  immediately, everything else still asks. */
export type CommandApprovalMode = 'ask' | 'auto';

/** What the host is asked to put in front of the user: the exact
 *  command line, its working directory (workspace-relative for
 *  display) and its kill window. Travels only between the extension
 *  and the user's own panel — the host must never log it. */
export interface CommandConfirmationRequest {
  kind: 'command';
  tool: CommandToolName;
  command: string;
  /** Workspace-relative working directory ('' = a workspace root). */
  cwd: string;
  timeoutMs: number;
}

/** Raw outcome from the host's process runner. */
export interface CommandRunOutcome {
  /** Exit code, or null when the process was killed / never exited. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface CommandHost {
  workspaceRoots(): string[];
  /** The museBridge.allowCommands setting, read fresh per call. */
  commandsEnabled(): boolean;
  /** The museBridge.commandApproval setting, read fresh per call. */
  approvalMode(): CommandApprovalMode;
  /** The museBridge.commandAllowlist setting, read fresh per call. */
  allowlist(): string[];
  /** Show the local (in-panel) confirmation and resolve with the
   *  user's decision. May legitimately never resolve (the card was
   *  abandoned) — the caller races it against the confirmation
   *  timeout. Only called when the call is not pre-approved. */
  confirm(request: CommandConfirmationRequest): Promise<'approved' | 'rejected'>;
  /** Spawn the command and collect its output. The runner enforces
   *  the kill window itself and reports timedOut. */
  run(spec: { command: string; cwdAbsolute: string; timeoutMs: number }): Promise<CommandRunOutcome>;
}

type Args = Record<string, unknown>;

function asRequiredCommand(args: Args): string {
  const v = args['command'];
  if (typeof v !== 'string' || v.trim() === '') {
    throw new Error('argument "command" is required and must be a non-empty string');
  }
  if (v.length > MAX_COMMAND_CHARS) {
    throw new Error(`argument "command" exceeds ${MAX_COMMAND_CHARS} characters`);
  }
  if (v.includes('\0')) throw new Error('argument "command" must not contain NUL bytes');
  return v;
}

function asTimeoutMs(args: Args): number {
  const v = args['timeout_ms'];
  if (v === undefined || v === null) return DEFAULT_COMMAND_TIMEOUT_MS;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    throw new Error('argument "timeout_ms" must be a positive number');
  }
  return Math.min(Math.floor(v), MAX_COMMAND_TIMEOUT_MS);
}

/**
 * Allowlist match: the command, trimmed, starts with the allowlist
 * entry (trimmed, case-insensitive) and the entry ends at a word
 * boundary — so "npm" matches "npm test" but not "npmx run". An
 * empty entry never matches.
 */
export function allowlistMatches(allowlist: readonly string[], command: string): boolean {
  const cmd = command.trim().toLowerCase();
  if (!cmd) return false;
  for (const raw of allowlist) {
    const entry = (typeof raw === 'string' ? raw : '').trim().toLowerCase();
    if (!entry) continue;
    if (cmd === entry) return true;
    if (cmd.startsWith(entry)) {
      const next = cmd.charAt(entry.length);
      if (!/[a-z0-9_-]/.test(next)) return true;
    }
  }
  return false;
}

function capOutput(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) return { text, truncated: false };
  return { text: text.slice(0, MAX_OUTPUT_CHARS), truncated: true };
}

export async function dispatchCommandTool(
  name: string,
  args: Args,
  host: CommandHost,
  confirmTimeoutMs: number = COMMAND_CONFIRM_TIMEOUT_MS,
): Promise<unknown> {
  if (name !== 'run_command') throw new Error(`unknown command tool: ${name}`);
  if (!host.commandsEnabled()) {
    throw writeError(
      ERR_COMMANDS_DISABLED,
      'command execution is switched off in the extension settings (museBridge.allowCommands)',
    );
  }
  const command = asRequiredCommand(args);
  const timeoutMs = asTimeoutMs(args);
  const roots = host.workspaceRoots();
  if (roots.length === 0) throw new Error('no workspace folder is open');

  // Working directory: a workspace-relative path confined by
  // pathGuard, defaulting to the first workspace root.
  const cwdArg = args['cwd'];
  if (cwdArg !== undefined && cwdArg !== null && typeof cwdArg !== 'string') {
    throw new Error('argument "cwd" must be a string');
  }
  const resolved = resolveWorkspacePath(roots, typeof cwdArg === 'string' && cwdArg ? cwdArg : '.');
  const cwdAbsolute = resolved.absolutePath;
  const cwdDisplay = resolved.relativePath;

  // Approval: auto mode + allowlist match runs at once; everything
  // else goes through the local confirmation card.
  const preApproved = host.approvalMode() === 'auto' && allowlistMatches(host.allowlist(), command);
  if (!preApproved) {
    const outcome = await awaitConfirmation(
      host.confirm({ kind: 'command', tool: 'run_command', command, cwd: cwdDisplay, timeoutMs }),
      confirmTimeoutMs,
    );
    if (outcome === 'timeout') {
      throw writeError(
        ERR_CONFIRMATION_TIMEOUT,
        `no decision in the panel within ${confirmTimeoutMs / 1000}s; the command was not run`,
      );
    }
    if (outcome === 'rejected') {
      throw writeError(ERR_USER_REJECTED, 'the user rejected this command in the panel; it was not run');
    }
  }

  const started = Date.now();
  const outcome = await host.run({ command, cwdAbsolute, timeoutMs });
  const stdout = capOutput(outcome.stdout);
  const stderr = capOutput(outcome.stderr);
  return {
    command,
    cwd: cwdDisplay,
    exit_code: outcome.exitCode,
    timed_out: outcome.timedOut,
    duration_ms: Date.now() - started,
    stdout: stdout.text,
    stderr: stderr.text,
    truncated_stdout: stdout.truncated,
    truncated_stderr: stderr.truncated,
  };
}
