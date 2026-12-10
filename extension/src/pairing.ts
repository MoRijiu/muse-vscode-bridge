// Pairing flows: how this VS Code obtains the device identity it
// authenticates to the relay with.
//
// The default flow NEVER asks the user to type or paste a device id
// or key — the device code is generated on this machine, not filled
// in. With no identity stored, ensurePairing silently generates one,
// registers only the key's SHA-256 hash with the relay, and lands in
// the pending-approval state; the owner's approval (admin console or
// via Muse) is what activates it.
//
// The legacy paste-an-existing-key flow survives ONLY behind the
// explicit "Use Existing Device Key (Advanced)" command
// (pairWithExistingKey) for admin-provisioned devices.
//
// This module is pure and vscode-free — every VS Code / storage /
// network touch goes through PairingHost — so the flows are
// unit-testable under plain node with a recording host (in
// particular: the default flow must never reach the prompt methods).

import { generateIdentity, hashDeviceKey } from './identity';
import type { RegisterOutcome } from './relayClient';

export interface PairingHost {
  /** Device id kept in SecretStorage next to the key ('' when none). */
  storedDeviceId(): Promise<string>;
  /** Device key from SecretStorage (undefined when none). */
  storedDeviceKey(): Promise<string | undefined>;
  /** The museBridge.deviceId setting — the legacy admin-provisioned
   *  flow's id. Read for back-compat; never prompted for. */
  settingDeviceId(): string;
  /** Persist a self-generated identity (id + key) in SecretStorage. */
  saveGeneratedIdentity(deviceId: string, deviceKey: string): Promise<void>;
  /** Persist a pasted device id the legacy way (the setting). */
  saveSettingDeviceId(deviceId: string): Promise<void>;
  /** Persist a pasted device key in SecretStorage. */
  saveStoredDeviceKey(deviceKey: string): Promise<void>;
  /** POST /v1/devices/register — only the key hash leaves the machine. */
  register(
    relayUrl: string,
    deviceId: string,
    label: string,
    keyHash: string,
  ): Promise<RegisterOutcome>;
  /** Label for a self-generated device, derived locally (host name). */
  defaultLabel(): string;
  /** Legacy prompts. ONLY pairWithExistingKey may call these. */
  promptDeviceId(): Promise<string | undefined>;
  promptDeviceKey(): Promise<string | undefined>;
  /** A fresh identity was registered and is pending approval. */
  onRegistered(deviceId: string): void;
  /** Registration failed; detail is a short parenthesised suffix. */
  onRegistrationFailed(detail: string): void;
}

export type PairingResult =
  /** A complete identity is on this machine and usable now. */
  | { kind: 'ready'; deviceId: string; deviceKey: string }
  /** A fresh identity was just registered; it connects once approved. */
  | { kind: 'pending'; deviceId: string }
  /** Nothing usable and (on the default flow) nothing was asked. */
  | { kind: 'unconfigured' };

/**
 * The default pairing flow. Never prompts.
 *
 * - Complete identity (id from the setting or SecretStorage, plus the
 *   stored key) → ready, exactly as before.
 * - No identity at all → when `autoGenerate` is set (user-initiated
 *   connect attempts), generate + register silently and land in
 *   pending. When it is not set (background callers), report
 *   unconfigured instead of registering as a side effect.
 * - A partial identity (id without key, or key without id) →
 *   unconfigured. Repair paths are the Advanced command (paste the
 *   missing half) or Reset Device Identity — never a surprise prompt.
 */
export async function ensurePairing(
  host: PairingHost,
  relayUrl: string,
  options: { autoGenerate: boolean },
): Promise<PairingResult> {
  const storedId = await host.storedDeviceId();
  const deviceKey = await host.storedDeviceKey();
  const deviceId = host.settingDeviceId() || storedId;
  if (deviceId && deviceKey) return { kind: 'ready', deviceId, deviceKey };
  if (deviceId || deviceKey) return { kind: 'unconfigured' }; // partial
  if (!options.autoGenerate) return { kind: 'unconfigured' };

  const identity = generateIdentity();
  const outcome = await host.register(
    relayUrl,
    identity.deviceId,
    host.defaultLabel(),
    hashDeviceKey(identity.deviceKey),
  );
  if (!outcome.ok) {
    const detail =
      outcome.httpStatus !== undefined
        ? ` (${outcome.httpStatus}: ${outcome.error})`
        : ` (${outcome.error})`;
    host.onRegistrationFailed(detail);
    return { kind: 'unconfigured' };
  }
  await host.saveGeneratedIdentity(identity.deviceId, identity.deviceKey);
  host.onRegistered(identity.deviceId);
  return { kind: 'pending', deviceId: identity.deviceId };
}

/**
 * The legacy flow, reachable ONLY from the explicit
 * "Muse Bridge: Use Existing Device Key (Advanced)" command: pair
 * with an admin-provisioned device id + key the owner was handed
 * out-of-band. Prompts only for the pieces that are missing; the id
 * is kept in the museBridge.deviceId setting and the key in
 * SecretStorage, exactly as the pre-self-registration flow did.
 */
export async function pairWithExistingKey(host: PairingHost): Promise<PairingResult> {
  let deviceId = host.settingDeviceId() || (await host.storedDeviceId());
  let deviceKey = await host.storedDeviceKey();
  if (!deviceId) {
    const id = await host.promptDeviceId();
    if (!id) return { kind: 'unconfigured' };
    await host.saveSettingDeviceId(id);
    deviceId = id;
  }
  if (!deviceKey) {
    const key = await host.promptDeviceKey();
    if (!key) return { kind: 'unconfigured' };
    await host.saveStoredDeviceKey(key);
    deviceKey = key;
  }
  return { kind: 'ready', deviceId, deviceKey };
}
