// commandOps orchestration tests: fake CommandHost, no processes.
// Covers the gate, the ask/auto approval flows, the allowlist, cwd
// confinement, the timeout clamp and the output caps.
// Run under plain node: npm test (compiles first).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import {
  allowlistMatches,
  dispatchCommandTool,
  MAX_COMMAND_TIMEOUT_MS,
  MAX_OUTPUT_CHARS,
  type CommandHost,
  type CommandRunOutcome,
} from '../src/commandOps';
import type { CommandConfirmationRequest } from '../src/commandOps';

const ROOT = path.resolve('/workspace/project');

interface FakeHost extends CommandHost {
  confirmCalls: CommandConfirmationRequest[];
  runCalls: Array<{ command: string; cwdAbsolute: string; timeoutMs: number }>;
}

function fakeHost(
  decision: 'approved' | 'rejected' | 'never',
  opts: {
    enabled?: boolean;
    mode?: 'ask' | 'auto';
    allowlist?: string[];
    outcome?: Partial<CommandRunOutcome>;
  } = {},
): FakeHost {
  const host: FakeHost = {
    confirmCalls: [],
    runCalls: [],
    workspaceRoots: () => [ROOT],
    commandsEnabled: () => opts.enabled ?? true,
    approvalMode: () => opts.mode ?? 'ask',
    allowlist: () => opts.allowlist ?? [],
    confirm: (request) => {
      host.confirmCalls.push(request);
      if (decision === 'never') return new Promise<'approved' | 'rejected'>(() => {});
      return Promise.resolve(decision);
    },
    run: (spec) => {
      host.runCalls.push(spec);
      return Promise.resolve({
        exitCode: 0,
        stdout: 'hello\n',
        stderr: '',
        timedOut: false,
        ...opts.outcome,
      });
    },
  };
  return host;
}

test('allowlistMatches: prefix on a word boundary, case-insensitive', () => {
  assert.equal(allowlistMatches(['npm test'], 'npm test'), true);
  assert.equal(allowlistMatches(['npm test'], 'npm test -- --watch'), true);
  assert.equal(allowlistMatches(['npm'], 'npm run build'), true);
  assert.equal(allowlistMatches(['npm'], 'npmx run'), false);
  assert.equal(allowlistMatches(['NPM TEST'], 'npm test'), true);
  assert.equal(allowlistMatches(['  git status '], 'git status --short'), true);
  assert.equal(allowlistMatches([''], 'npm test'), false);
  assert.equal(allowlistMatches([], 'npm test'), false);
  assert.equal(allowlistMatches(['npm test'], ' npm test '), true);
});

test('commands disabled fails closed with commands_disabled and never confirms or runs', async () => {
  const host = fakeHost('approved', { enabled: false });
  await assert.rejects(dispatchCommandTool('run_command', { command: 'npm test' }, host), /commands_disabled/);
  assert.equal(host.confirmCalls.length, 0);
  assert.equal(host.runCalls.length, 0);
});

test('ask mode: approval runs the command and shapes the result', async () => {
  const host = fakeHost('approved');
  const result = (await dispatchCommandTool('run_command', { command: 'npm test' }, host)) as {
    exit_code: number;
    stdout: string;
    cwd: string;
    timed_out: boolean;
  };
  assert.equal(host.confirmCalls.length, 1);
  assert.equal(host.confirmCalls[0].command, 'npm test');
  assert.equal(host.runCalls.length, 1);
  assert.equal(host.runCalls[0].cwdAbsolute, ROOT);
  assert.equal(result.exit_code, 0);
  assert.equal(result.stdout, 'hello\n');
  assert.equal(result.cwd, '');
  assert.equal(result.timed_out, false);
});

test('ask mode: rejection fails with user_rejected and runs nothing', async () => {
  const host = fakeHost('rejected');
  await assert.rejects(dispatchCommandTool('run_command', { command: 'rm -rf /' }, host), /user_rejected/);
  assert.equal(host.runCalls.length, 0);
});

test('ask mode: an undecided confirmation times out and runs nothing', async () => {
  const host = fakeHost('never');
  await assert.rejects(
    dispatchCommandTool('run_command', { command: 'npm test' }, host, 30),
    /confirmation_timeout/,
  );
  assert.equal(host.runCalls.length, 0);
});

test('auto mode: an allowlisted command runs with no confirmation', async () => {
  const host = fakeHost('approved', { mode: 'auto', allowlist: ['npm test'] });
  const result = (await dispatchCommandTool('run_command', { command: 'npm test -- --watch' }, host)) as {
    exit_code: number;
  };
  assert.equal(host.confirmCalls.length, 0);
  assert.equal(host.runCalls.length, 1);
  assert.equal(result.exit_code, 0);
});

test('auto mode: a non-allowlisted command still asks', async () => {
  const host = fakeHost('rejected', { mode: 'auto', allowlist: ['npm test'] });
  await assert.rejects(dispatchCommandTool('run_command', { command: 'git push' }, host), /user_rejected/);
  assert.equal(host.confirmCalls.length, 1);
  assert.equal(host.runCalls.length, 0);
});

test('cwd is confined to the workspace and passed through resolved', async () => {
  const host = fakeHost('approved');
  await dispatchCommandTool('run_command', { command: 'ls', cwd: 'src' }, host);
  assert.equal(host.runCalls[0].cwdAbsolute, path.join(ROOT, 'src'));
  await assert.rejects(
    dispatchCommandTool('run_command', { command: 'ls', cwd: '../outside' }, host),
    /outside|escapes|workspace/i,
  );
});

test('timeout_ms is clamped to the ceiling; a missing one defaults', async () => {
  const host = fakeHost('approved');
  await dispatchCommandTool('run_command', { command: 'ls', timeout_ms: 999_999 }, host);
  assert.equal(host.runCalls[0].timeoutMs, MAX_COMMAND_TIMEOUT_MS);
  const host2 = fakeHost('approved');
  await dispatchCommandTool('run_command', { command: 'ls' }, host2);
  assert.ok(host2.runCalls[0].timeoutMs > 0);
});

test('oversized output is capped with truncation flags; exit code and timeout pass through', async () => {
  const big = 'x'.repeat(MAX_OUTPUT_CHARS + 5000);
  const host = fakeHost('approved', { outcome: { stdout: big, exitCode: null, timedOut: true } });
  const result = (await dispatchCommandTool('run_command', { command: 'noisy' }, host)) as {
    stdout: string;
    truncated_stdout: boolean;
    exit_code: number | null;
    timed_out: boolean;
  };
  assert.equal(result.stdout.length, MAX_OUTPUT_CHARS);
  assert.equal(result.truncated_stdout, true);
  assert.equal(result.exit_code, null);
  assert.equal(result.timed_out, true);
});

test('a missing or empty command is refused before any gate work', async () => {
  const host = fakeHost('approved');
  await assert.rejects(dispatchCommandTool('run_command', {}, host), /"command" is required/);
  await assert.rejects(dispatchCommandTool('run_command', { command: '   ' }, host), /"command" is required/);
  assert.equal(host.runCalls.length, 0);
});
