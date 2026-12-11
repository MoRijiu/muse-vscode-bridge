// VS Code adapter for the Phase 3 execution tool: builds the
// CommandHost that commandOps.ts orchestrates against. The
// confirmation is a card drawn by the panel webview (the exact
// command line + 批准/拒绝 buttons), never a native modal: the
// CommandUiCenter (commandUi.ts) owns the pending state, this file
// only hands the request over, reads the settings, and spawns the
// process once approval lands.
//
// Command lines are never logged here; the audit log in extension.ts
// records tool names and argument summaries only, as for other tools.

import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import type { CommandHost, CommandRunOutcome } from './commandOps';
import type { CommandUiCenter } from './commandUi';

/** How much raw output the runner buffers per stream before it
 *  stops appending (it keeps draining so the child never blocks on
 *  a full pipe). Deliberately above commandOps' result cap: the
 *  shaping there makes the final cut. */
const RUN_BUFFER_CHARS = 256 * 1024;

function runProcess(command: string, cwdAbsolute: string, timeoutMs: number): Promise<CommandRunOutcome> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(command, {
      cwd: cwdAbsolute,
      shell: true,
      env: process.env,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // Kill the whole tree: on Windows the shell's children are the
      // actual command, on POSIX the detached process group is.
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
        });
        killer.on('error', () => child.kill());
      } else if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      } else {
        child.kill('SIGKILL');
      }
      // If 'close' never arrives after the kill, settle anyway.
      setTimeout(() => finish(null), 3_000).unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < RUN_BUFFER_CHARS) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < RUN_BUFFER_CHARS) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      stderr += `${err.message}\n`;
      finish(null);
    });
    child.on('close', (code) => finish(timedOut ? null : code));
  });
}

export function createCommandHost(center: CommandUiCenter): CommandHost {
  const config = () => vscode.workspace.getConfiguration('museBridge');
  return {
    workspaceRoots: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    commandsEnabled: () =>
      // Mirrors the declared setting default (true): commands are
      // open unless the user explicitly turned them off. The gate
      // that actually protects the machine is the confirmation /
      // allowlist flow in commandOps, same as writes.
      config().get<boolean>('allowCommands') ?? true,
    approvalMode: () =>
      // The owner's command-approval mode, read fresh for every
      // call: 'auto' only when the setting says so exactly; anything
      // else (including the declared default) is 'ask'.
      config().get<string>('commandApproval') === 'auto' ? 'auto' : 'ask',
    allowlist: () => {
      const raw = config().get<unknown>('commandAllowlist');
      return Array.isArray(raw) ? raw.filter((e): e is string => typeof e === 'string') : [];
    },
    // The in-panel confirmation: the center registers the card and
    // resolves when the user clicks in the panel (or marks the card
    // timed out just after commandOps' own window closes).
    confirm: (request) => center.requestConfirmation(request),
    run: (spec) => runProcess(spec.command, spec.cwdAbsolute, spec.timeoutMs),
  };
}
