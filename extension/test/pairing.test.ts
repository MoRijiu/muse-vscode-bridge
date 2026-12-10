// Tests for the pairing flows (src/pairing.ts) against a recording
// PairingHost. The headline property: the DEFAULT flow (ensurePairing)
// generates the device identity itself and never reaches the prompt
// methods — the device code is created on this machine, never filled
// in. The prompts exist only for the Advanced command's legacy flow
// (pairWithExistingKey).
//   npm test   (compiles src + tests, then node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ensurePairing, pairWithExistingKey } from '../src/pairing';
import type { PairingHost } from '../src/pairing';
import { hashDeviceKey, isValidDeviceId } from '../src/identity';
import type { RegisterOutcome } from '../src/relayClient';

const RELAY = 'https://relay.example.test';

interface Recorded {
  registerCalls: Array<{ relayUrl: string; deviceId: string; label: string; keyHash: string }>;
  savedGenerated: Array<{ deviceId: string; deviceKey: string }>;
  savedSettingIds: string[];
  savedKeys: string[];
  registeredNotices: string[];
  failureDetails: string[];
  promptIdCalls: number;
  promptKeyCalls: number;
}

function makeHost(
  opts: {
    storedId?: string;
    storedKey?: string;
    settingId?: string;
    registerOutcome?: RegisterOutcome;
    promptId?: string;
    promptKey?: string;
  } = {},
): { host: PairingHost; rec: Recorded } {
  const rec: Recorded = {
    registerCalls: [],
    savedGenerated: [],
    savedSettingIds: [],
    savedKeys: [],
    registeredNotices: [],
    failureDetails: [],
    promptIdCalls: 0,
    promptKeyCalls: 0,
  };
  const host: PairingHost = {
    storedDeviceId: async () => opts.storedId ?? '',
    storedDeviceKey: async () => opts.storedKey,
    settingDeviceId: () => opts.settingId ?? '',
    saveGeneratedIdentity: async (deviceId, deviceKey) => {
      rec.savedGenerated.push({ deviceId, deviceKey });
    },
    saveSettingDeviceId: async (deviceId) => {
      rec.savedSettingIds.push(deviceId);
    },
    saveStoredDeviceKey: async (deviceKey) => {
      rec.savedKeys.push(deviceKey);
    },
    register: async (relayUrl, deviceId, label, keyHash) => {
      rec.registerCalls.push({ relayUrl, deviceId, label, keyHash });
      return opts.registerOutcome ?? { ok: true };
    },
    defaultLabel: () => 'VS Code on testbox',
    promptDeviceId: async () => {
      rec.promptIdCalls++;
      return opts.promptId;
    },
    promptDeviceKey: async () => {
      rec.promptKeyCalls++;
      return opts.promptKey;
    },
    onRegistered: (deviceId) => {
      rec.registeredNotices.push(deviceId);
    },
    onRegistrationFailed: (detail) => {
      rec.failureDetails.push(detail);
    },
  };
  return { host, rec };
}

function assertNoPrompts(rec: Recorded): void {
  assert.equal(rec.promptIdCalls, 0, 'default flow must not prompt for a device id');
  assert.equal(rec.promptKeyCalls, 0, 'default flow must not prompt for a device key');
}

test('no identity + autoGenerate: generates, registers the hash only, lands pending — zero prompts', async () => {
  const { host, rec } = makeHost();
  const result = await ensurePairing(host, RELAY, { autoGenerate: true });

  assert.equal(result.kind, 'pending');
  assertNoPrompts(rec);
  assert.equal(rec.registerCalls.length, 1, 'exactly one registration');
  const call = rec.registerCalls[0];
  assert.equal(call.relayUrl, RELAY);
  assert.equal(call.label, 'VS Code on testbox');
  assert.equal(isValidDeviceId(call.deviceId), true, 'generated id has the relay format');
  // Only the SHA-256 hash leaves the machine, and it matches the key
  // that was stored locally with the same generated id.
  assert.equal(rec.savedGenerated.length, 1);
  assert.equal(rec.savedGenerated[0].deviceId, call.deviceId);
  assert.equal(call.keyHash, hashDeviceKey(rec.savedGenerated[0].deviceKey));
  assert.match(call.keyHash, /^[0-9a-f]{64}$/);
  assert.notEqual(call.keyHash, rec.savedGenerated[0].deviceKey);
  assert.deepEqual(rec.registeredNotices, [call.deviceId]);
  assert.deepEqual(rec.failureDetails, []);
  if (result.kind === 'pending') assert.equal(result.deviceId, call.deviceId);
});

test('no identity + background call: unconfigured, no registration, no prompts', async () => {
  const { host, rec } = makeHost();
  const result = await ensurePairing(host, RELAY, { autoGenerate: false });

  assert.equal(result.kind, 'unconfigured');
  assertNoPrompts(rec);
  assert.equal(rec.registerCalls.length, 0, 'background callers never register as a side effect');
  assert.equal(rec.savedGenerated.length, 0);
});

test('existing SecretStorage identity: ready unchanged — no generation, no registration, no prompts', async () => {
  const { host, rec } = makeHost({ storedId: 'dev_storedidentity', storedKey: 'mvb_storedkey' });
  const result = await ensurePairing(host, RELAY, { autoGenerate: true });

  assert.deepEqual(result, { kind: 'ready', deviceId: 'dev_storedidentity', deviceKey: 'mvb_storedkey' });
  assertNoPrompts(rec);
  assert.equal(rec.registerCalls.length, 0);
  assert.equal(rec.savedGenerated.length, 0);
});

test('legacy setting id + stored key: ready with the setting id (back-compat precedence)', async () => {
  const { host, rec } = makeHost({
    settingId: 'dev_adminprovisioned',
    storedId: 'dev_storedidentity',
    storedKey: 'mvb_storedkey',
  });
  const result = await ensurePairing(host, RELAY, { autoGenerate: false });

  assert.deepEqual(result, { kind: 'ready', deviceId: 'dev_adminprovisioned', deviceKey: 'mvb_storedkey' });
  assertNoPrompts(rec);
  assert.equal(rec.registerCalls.length, 0);
});

test('partial identity (id without key): unconfigured, still no prompts and no registration', async () => {
  const { host, rec } = makeHost({ settingId: 'dev_adminprovisioned' });
  const result = await ensurePairing(host, RELAY, { autoGenerate: true });

  assert.equal(result.kind, 'unconfigured');
  assertNoPrompts(rec);
  assert.equal(rec.registerCalls.length, 0);
});

test('partial identity (key without id): unconfigured, still no prompts and no registration', async () => {
  const { host, rec } = makeHost({ storedKey: 'mvb_orphankey' });
  const result = await ensurePairing(host, RELAY, { autoGenerate: true });

  assert.equal(result.kind, 'unconfigured');
  assertNoPrompts(rec);
  assert.equal(rec.registerCalls.length, 0);
});

test('registration failure: unconfigured, failure surfaced, identity NOT stored', async () => {
  const { host, rec } = makeHost({
    registerOutcome: { ok: false, httpStatus: 500, error: 'relay exploded' },
  });
  const result = await ensurePairing(host, RELAY, { autoGenerate: true });

  assert.equal(result.kind, 'unconfigured');
  assertNoPrompts(rec);
  assert.deepEqual(rec.failureDetails, [' (500: relay exploded)']);
  assert.equal(rec.savedGenerated.length, 0, 'a failed registration stores nothing');
  assert.equal(rec.registeredNotices.length, 0);
});

test('advanced flow with nothing stored: prompts for id then key, saves both, ready', async () => {
  const { host, rec } = makeHost({ promptId: 'dev_adminprovisioned', promptKey: 'mvb_pastedkey' });
  const result = await pairWithExistingKey(host);

  assert.deepEqual(result, { kind: 'ready', deviceId: 'dev_adminprovisioned', deviceKey: 'mvb_pastedkey' });
  assert.equal(rec.promptIdCalls, 1);
  assert.equal(rec.promptKeyCalls, 1);
  assert.deepEqual(rec.savedSettingIds, ['dev_adminprovisioned'], 'pasted id goes to the setting (legacy behaviour)');
  assert.deepEqual(rec.savedKeys, ['mvb_pastedkey'], 'pasted key goes to SecretStorage');
  assert.equal(rec.registerCalls.length, 0, 'the legacy flow never self-registers');
});

test('advanced flow with the id already known: only the key prompt runs', async () => {
  const { host, rec } = makeHost({ settingId: 'dev_adminprovisioned', promptKey: 'mvb_pastedkey' });
  const result = await pairWithExistingKey(host);

  assert.deepEqual(result, { kind: 'ready', deviceId: 'dev_adminprovisioned', deviceKey: 'mvb_pastedkey' });
  assert.equal(rec.promptIdCalls, 0);
  assert.equal(rec.promptKeyCalls, 1);
});

test('advanced flow with a complete identity already stored: ready with no prompts at all', async () => {
  const { host, rec } = makeHost({ storedId: 'dev_storedidentity', storedKey: 'mvb_storedkey' });
  const result = await pairWithExistingKey(host);

  assert.deepEqual(result, { kind: 'ready', deviceId: 'dev_storedidentity', deviceKey: 'mvb_storedkey' });
  assertNoPrompts(rec);
});

test('advanced flow cancelled at the id prompt: unconfigured, nothing saved', async () => {
  const { host, rec } = makeHost({ promptId: undefined });
  const result = await pairWithExistingKey(host);

  assert.equal(result.kind, 'unconfigured');
  assert.equal(rec.promptIdCalls, 1);
  assert.equal(rec.promptKeyCalls, 0, 'no key prompt after cancelling the id prompt');
  assert.deepEqual(rec.savedSettingIds, []);
  assert.deepEqual(rec.savedKeys, []);
});
