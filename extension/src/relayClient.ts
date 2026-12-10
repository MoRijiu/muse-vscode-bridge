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

export interface BridgeTask {
  id: string;
  device_id: string;
  instruction: string;
  status: string;
  created_at: string;
  claimed_at?: string | null;
  /** Progress text accumulated by Muse while the task is claimed. */
  progress?: string;
  result?: BridgeTaskResult | null;
  updated_at?: string;
}

export type SubmitOutcome =
  | { ok: true; taskId: string }
  | { ok: false; httpStatus?: number; error: string };

function authHeaders(deviceKey: string): Record<string, string> {
  return { Authorization: `Bearer ${deviceKey}`, 'content-type': 'application/json' };
}

/** POST /v1/tasks — same call the command has always made. */
export async function submitTask(
  relayUrl: string,
  deviceKey: string,
  instruction: string,
  context: Record<string, unknown>,
): Promise<SubmitOutcome> {
  let res: Response;
  let body: Record<string, unknown>;
  try {
    res = await fetch(`${relayUrl}/v1/tasks`, {
      method: 'POST',
      headers: authHeaders(deviceKey),
      body: JSON.stringify({ instruction, context }),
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
