// Conversation history for continuous panel conversations — pure
// logic, no vscode import, unit-tested under plain node (see
// test/history.test.ts).
//
// Until v0.6.3 every panel message was an isolated task: the agent
// saw one instruction and nothing of what came before, so references
// like "这个文件" or "改成刚才那样" had nothing to resolve against.
// Now each submission carries the prior turns of the CURRENT
// conversation, built here from the device's completed tasks:
//
// - only finished tasks (done / failed) contribute — a queued or
//   claimed task has no final reply to quote yet;
// - a turn is one pair: the user's instruction and the assistant's
//   final visible reply (the streamed progress when there is any —
//   that is the body the user actually read — else the result
//   summary), exactly what the panel showed for that task;
// - the 「新对话」 boundary: tasks at or before `afterTaskId` (the
//   newest task when the user reset the conversation) are excluded;
//   when the boundary id is not in the list it is ignored (the relay
//   never deletes tasks, so this only happens across devices);
// - bounds: at most HISTORY_MAX_TURNS pairs, each text capped at
//   HISTORY_TEXT_CAP characters, the whole history capped at
//   HISTORY_TOTAL_CAP characters (oldest pairs dropped first). The
//   relay enforces the same bounds again on its side, so a buggy or
//   foreign client cannot smuggle an unbounded history either.

import type { BridgeTask, TaskHistoryTurn } from './relayClient';

/** Prior conversation turns (user+assistant pairs) sent along. */
export const HISTORY_MAX_TURNS = 10;
/** Per-text character cap (instruction and reply alike). */
export const HISTORY_TEXT_CAP = 4_000;
/** Whole-history character cap across all turns. */
export const HISTORY_TOTAL_CAP = 32_000;

function capHistoryText(text: string): string {
  return text.length > HISTORY_TEXT_CAP ? `${text.slice(0, HISTORY_TEXT_CAP)}…` : text;
}

/** The assistant's final visible reply for a finished task: the
 *  streamed body when one exists (it is what the user read), else
 *  the result summary. '' when the task produced neither. */
export function finalReplyText(task: BridgeTask): string {
  if (task.progress && task.progress.trim()) return task.progress;
  return task.result?.summary ?? '';
}

/**
 * Build the `history` payload for the next submission from the
 * device's task list (any order — it is sorted here), honouring the
 * new-conversation boundary and the bounds above. Oldest turn first,
 * ready to store on the new task.
 */
export function buildHistory(tasks: BridgeTask[], afterTaskId: string | null): TaskHistoryTurn[] {
  const ordered = [...tasks].sort((x, y) => x.created_at.localeCompare(y.created_at));
  let start = 0;
  if (afterTaskId) {
    const idx = ordered.findIndex((t) => t.id === afterTaskId);
    if (idx >= 0) start = idx + 1;
  }
  const pairs: TaskHistoryTurn[][] = [];
  for (const task of ordered.slice(start)) {
    if (task.status !== 'done' && task.status !== 'failed') continue;
    const reply = finalReplyText(task);
    if (!reply.trim()) continue; // a turn with no visible reply adds only noise
    pairs.push([
      { role: 'user', text: capHistoryText(task.instruction) },
      { role: 'assistant', text: capHistoryText(reply) },
    ]);
  }
  const kept = pairs.slice(-HISTORY_MAX_TURNS);
  let total = kept.reduce((n, pair) => n + pair[0].text.length + pair[1].text.length, 0);
  while (kept.length > 1 && total > HISTORY_TOTAL_CAP) {
    const dropped = kept.shift();
    if (dropped) total -= dropped[0].text.length + dropped[1].text.length;
  }
  return kept.flat();
}
