// CommandUiCenter tests: the panel-side registry behind the
// command confirmation cards. Plain node, no vscode.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommandUiCenter } from '../src/commandUi';
import type { CommandConfirmationRequest } from '../src/commandOps';

const req: CommandConfirmationRequest = {
  kind: 'command',
  tool: 'run_command',
  command: 'npm test',
  cwd: 'src',
  timeoutMs: 120_000,
};

test('a registered confirmation is listed as pending with the command verbatim', () => {
  const center = new CommandUiCenter();
  void center.requestConfirmation(req);
  const list = center.listConfirmations();
  assert.equal(list.length, 1);
  assert.equal(list[0].state, 'pending');
  assert.equal(list[0].command, 'npm test');
  assert.equal(list[0].cwd, 'src');
  assert.equal(list[0].timeoutMs, 120_000);
});

test('decide resolves the promise and settles the card', async () => {
  const center = new CommandUiCenter();
  const decision = center.requestConfirmation(req);
  const [view] = center.listConfirmations();
  assert.equal(center.decide(view.id, 'approved'), true);
  assert.equal(await decision, 'approved');
  assert.equal(center.listConfirmations()[0].state, 'approved');
  // A second decision is inert.
  assert.equal(center.decide(view.id, 'rejected'), false);
});

test('decide on an unknown id returns false', () => {
  const center = new CommandUiCenter();
  assert.equal(center.decide('cc_nope', 'approved'), false);
});

test('an undecided card flips to timeout after its window plus grace', async () => {
  const center = new CommandUiCenter();
  const decision = center.requestConfirmation(req, 10);
  // The center's expiry timer is unref'd by design (a card must not
  // keep the host process alive), so this test holds a ref'd
  // keep-alive while it waits out the window + grace — without it a
  // fast runner can drain the event loop and cancel the test (the
  // v0.7.0 CI failure).
  const keepAlive = setInterval(() => {}, 50);
  try {
    // The center resolves 'rejected' when it gives up waiting; the
    // tool call itself has already failed with confirmation_timeout.
    assert.equal(await decision, 'rejected');
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(center.listConfirmations()[0].state, 'timeout');
  const [view] = center.listConfirmations();
  assert.equal(center.decide(view.id, 'approved'), false, 'a late approval is inert');
});
