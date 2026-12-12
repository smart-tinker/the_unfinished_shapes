const TOOL_NAMES = ['world_state', 'world_preview', 'world_apply'];
const TURN_STATUSES = new Set(['completed', 'interrupted', 'failed', 'running', 'unknown']);

export function snapshotModelTurn({ events, turnStatus, turnStartedCount, followupTurnInterrupted = false }) {
  const toolCalls = Object.fromEntries(TOOL_NAMES.map(name => [name, { calls: 0, succeeded: 0, failed: 0, pending: 0 }]));
  for (const event of Array.isArray(events) ? events : []) {
    const counts = toolCalls[event?.name];
    if (!counts) continue;
    counts.calls++;
    if (event.success === true) counts.succeeded++;
    else if (event.success === false) counts.failed++;
    else counts.pending++;
  }
  return {
    turnStatus: TURN_STATUSES.has(turnStatus) ? turnStatus : 'unknown',
    turnStartedCount: Number.isSafeInteger(turnStartedCount) && turnStartedCount >= 0 ? turnStartedCount : 0,
    followupTurnInterrupted: followupTurnInterrupted === true,
    toolCalls,
  };
}
