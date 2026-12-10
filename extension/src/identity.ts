// Device identity for self-registration pairing.
//
// The extension generates its own device id and device key on this
// machine (the design docs' model: the client owns its identity, the
// relay only ever sees the key's SHA-256 hash). Both values live in VS
// Code SecretStorage — see extension.ts. This module is pure and
// vscode-free so it can be unit-tested under plain node.

import { createHash, randomBytes } from 'node:crypto';

/** Client-generated device ids: 'dev_' + at least 12 URL-safe chars.
 *  Mirrors the relay's registration validation exactly. */
export const DEVICE_ID_PATTERN = /^dev_[A-Za-z0-9_-]{12,}$/;

export function isValidDeviceId(id: string): boolean {
  return DEVICE_ID_PATTERN.test(id);
}

/** 'dev_' + 16 base64url chars from 12 random bytes (same shape the
 *  relay itself uses for admin-created devices). */
export function generateDeviceId(): string {
  return `dev_${randomBytes(12).toString('base64url')}`;
}

/** Device keys share the relay's format: 'mvb_' + 32 base64url chars. */
export function generateDeviceKey(): string {
  return `mvb_${randomBytes(24).toString('base64url')}`;
}

export interface DeviceIdentity {
  deviceId: string;
  deviceKey: string;
}

export function generateIdentity(): DeviceIdentity {
  return { deviceId: generateDeviceId(), deviceKey: generateDeviceKey() };
}

/** Hex SHA-256 of the device key — the only key material that ever
 *  leaves this machine (sent to the relay at registration). */
export function hashDeviceKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** Default label offered at registration: 'VS Code on <hostname>'. */
export function defaultDeviceLabel(hostname: string): string {
  const host = (hostname ?? '').trim();
  return host ? `VS Code on ${host}` : 'VS Code';
}

/** The JSON body for POST /v1/devices/register. */
export function buildRegisterBody(
  deviceId: string,
  label: string,
  keyHash: string,
): { device_id: string; label: string; key_hash: string } {
  return { device_id: deviceId, label, key_hash: keyHash };
}
