// Tests for the self-registration identity helpers (src/identity.ts).
// Run: npm test (compiles with tsconfig.test.json, then node --test).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRegisterBody,
  defaultDeviceLabel,
  generateDeviceId,
  generateDeviceKey,
  generateIdentity,
  hashDeviceKey,
  isValidDeviceId,
} from '../src/identity';

test('generateDeviceId matches the relay registration format', () => {
  for (let i = 0; i < 50; i++) {
    const id = generateDeviceId();
    assert.match(id, /^dev_[A-Za-z0-9_-]{12,}$/);
    assert.equal(isValidDeviceId(id), true);
  }
});

test('generateDeviceKey uses the mvb_ key format and stays unique', () => {
  const keys = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const key = generateDeviceKey();
    assert.match(key, /^mvb_[A-Za-z0-9_-]{32}$/);
    keys.add(key);
  }
  assert.equal(keys.size, 50);
});

test('generateIdentity returns a matched, unique id/key pair', () => {
  const a = generateIdentity();
  const b = generateIdentity();
  assert.notEqual(a.deviceId, b.deviceId);
  assert.notEqual(a.deviceKey, b.deviceKey);
  assert.equal(isValidDeviceId(a.deviceId), true);
  assert.match(a.deviceKey, /^mvb_/);
});

test('isValidDeviceId mirrors the relay validation exactly', () => {
  assert.equal(isValidDeviceId('dev_abcdefghijkl'), true); // exactly 12 suffix chars
  assert.equal(isValidDeviceId('dev_abc-def_ghij'), true); // - and _ allowed
  assert.equal(isValidDeviceId('dev_short'), false);
  assert.equal(isValidDeviceId('abcdefghijklmno'), false); // missing prefix
  assert.equal(isValidDeviceId('dev_has space!!'), false);
  assert.equal(isValidDeviceId(''), false);
});

test('hashDeviceKey is hex SHA-256 (known vectors)', () => {
  assert.equal(
    hashDeviceKey(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    hashDeviceKey('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  const key = generateDeviceKey();
  assert.match(hashDeviceKey(key), /^[0-9a-f]{64}$/);
  assert.equal(hashDeviceKey(key), hashDeviceKey(key)); // deterministic
});

test('defaultDeviceLabel names the host machine', () => {
  assert.equal(defaultDeviceLabel('my-laptop'), 'VS Code on my-laptop');
  assert.equal(defaultDeviceLabel('  padded  '), 'VS Code on padded');
  assert.equal(defaultDeviceLabel(''), 'VS Code');
});

test('buildRegisterBody carries id, label and hash — never the raw key', () => {
  const identity = generateIdentity();
  const body = buildRegisterBody(identity.deviceId, 'VS Code on box', hashDeviceKey(identity.deviceKey));
  assert.deepEqual(Object.keys(body).sort(), ['device_id', 'key_hash', 'label']);
  assert.equal(body.device_id, identity.deviceId);
  assert.equal(body.label, 'VS Code on box');
  assert.equal(body.key_hash, hashDeviceKey(identity.deviceKey));
  assert.equal(JSON.stringify(body).includes(identity.deviceKey), false);
});
