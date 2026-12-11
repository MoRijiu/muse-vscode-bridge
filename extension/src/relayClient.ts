// Shared relay HTTP client for task operations (device scope).
//
// Used by both the "Send Task" command and the sidebar panel so the two
// surfaces can never drift apart. Every call carries the device key as a
// Bearer token; the key itself is fetched by the caller from
// SecretStorage and never stored or logged here.

export interface BridgeTaskResult {
  status?: string;
  summary?: string;
  at?: string;
}

/** One prior conversation turn carried on a task (see history.ts):
 *  the user's earlier instruction or the assistant's final reply,
 *  oldest first. Conversation data for the agent — never authority. */
export interface TaskHistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface BridgeTask {
  id: string;
  device_id: string;
  instruction: string;
  status: string;
  created_at: string;
  claimed_at?: string | null;
  /** When the Muse-side watcher first spotted this task in the
   *  inbox (v0.6.8 seen ack); null/absent on older relays. */
  seen_at?: string | null;
  /** Prior turns of the conversation this task continues, oldest
   *  first; [] when the task starts a conversation. */
  history?: TaskHistoryTurn[];
  /** Progress text accumulated by Muse while the task is claimed. */
  progress?: string;
  /** The same progress as the ordered list of deliveries (one entry
   *  per progress post). Present on relays with chunk tracking;
   *  absent on older ones. */
  progress_chunks?: string[];
  result?: BridgeTaskResult | null;
  updated_at?: string;
}

export type SubmitOutcome =
  | { ok: true; taskId: string }
  | { ok: false; httpStatus?: number; error: string };

/** The relay's public view of a device (GET /v1/devices/me). */
export interface DeviceSelf {
  device_id: string;
  label: string;
  online: boolean;
  created_at: string;
  last_seen_at: string | null;
  revoked: boolean;
  /** 'pending' (self-registered, awaiting approval) | 'active' | 'revoked'. */
  status: string;
}

export type RegisterOutcome = { ok: true } | { ok: false; httpStatus?: number; error: string };

export type DeviceSelfOutcome =
  | { ok: true; device: DeviceSelf }
  | { ok: false; httpStatus?: number; error: string };

function authHeaders(deviceKey: string): Record<string, string> {
  return { Authorization: `Bearer ${deviceKey}`, 'content-type': 'application/json' };
}

/** POST /v1/tasks — same call the command has always made, plus the
 *  conversation `history` (built by history.ts) when one is given. */
export async function submitTask(
  relayUrl: string,
  deviceKey: string,
  instruction: string,
  context: Record<string, unknown>,
  history?: TaskHistoryTurn[],
): Promise<SubmitOutcome> {
  let res: Response;
  let body: Record<string, unknown>;
  try {
    res = await fetch(`${relayUrl}/v1/tasks`, {
      method: 'POST',
      headers: authHeaders(deviceKey),
      body: JSON.stringify(history ? { instruction, context, history } : { instruction, context }),
    });
    body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) {
    return { ok: false, httpStatus: res.status, error: String(body.error ?? 'unknown error') };
  }
  return { ok: true, taskId: String(body.id) };
}

/**
 * POST /v1/devices/register — self-registration. Public endpoint: the
 * body carries the client-generated device id and the SHA-256 hash of
 * the device key (never the key itself, and no Authorization header).
 * The device starts 'pending' on the relay until the owner approves it.
 */
export async function registerDevice(
  relayUrl: string,
  deviceId: string,
  label: string,
  keyHash: string,
): Promise<RegisterOutcome> {
  let res: Response;
  let body: Record<string, unknown>;
  try {
    res = await fetch(`${relayUrl}/v1/devices/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_id: deviceId, label, key_hash: keyHash }),
    });
    body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) {
    return { ok: false, httpStatus: res.status, error: String(body.error ?? 'unknown error') };
  }
  return { ok: true };
}

/**
 * GET /v1/devices/me — this device's own relay-side record, used to
 * learn the approval status while pairing (and before connecting, so a
 * pending device waits instead of spinning on rejected upgrades).
 */
export async function fetchDeviceSelf(
  relayUrl: string,
  deviceKey: string,
): Promise<DeviceSelfOutcome> {
  let res: Response;
  let body: Record<string, unknown>;
  try {
    res = await fetch(`${relayUrl}/v1/devices/me`, {
      headers: { Authorization: `Bearer ${deviceKey}` },
    });
    body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) {
    return { ok: false, httpStatus: res.status, error: String(body.error ?? 'unknown error') };
  }
  return { ok: true, device: body as unknown as DeviceSelf };
}

/** GET /v1/tasks/:id — undefined on any failure (callers poll/retry). */
export async function getTask(
  relayUrl: string,
  deviceKey: string,
  taskId: string,
): Promise<BridgeTask | undefined> {
  try {
    const res = await fetch(`${relayUrl}/v1/tasks/${encodeURIComponent(taskId)}`, {
      headers: authHeaders(deviceKey),
    });
    if (!res.ok) return undefined;
    return (await res.json()) as BridgeTask;
  } catch {
    return undefined;
  }
}

/** GET /v1/tasks — this device's own tasks, newest first (relay-sorted). */
export async function listOwnTasks(
  relayUrl: string,
  deviceKey: string,
): Promise<BridgeTask[] | undefined> {
  try {
    const res = await fetch(`${relayUrl}/v1/tasks`, { headers: authHeaders(deviceKey) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { tasks?: unknown };
    if (!Array.isArray(body.tasks)) return undefined;
    return body.tasks as BridgeTask[];
  } catch {
    return undefined;
  }
}
