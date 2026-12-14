const TOOL_NAMES = ['world_state', 'world_preview', 'world_apply'];
const PREFILTER_TOOL_NAMES = [...TOOL_NAMES, 'other'];
const PREFILTER_REJECTIONS = ['tool_not_allowlisted', 'namespace_present', 'thread_mismatch', 'turn_not_active', 'turn_mismatch'];
const PREFILTER_REJECTION_SET = new Set(PREFILTER_REJECTIONS);
const MAX_PREFILTER_COUNT = 255;
const TURN_STATUSES = new Set(['completed', 'interrupted', 'failed', 'running', 'unknown']);

export function createPreFilterToolCounts() {
  return {
    tools: Object.fromEntries(PREFILTER_TOOL_NAMES.map(name => [name, { calls: 0, accepted: 0, rejected: 0 }])),
    rejections: Object.fromEntries([...PREFILTER_REJECTIONS, 'unknown'].map(name => [name, 0])),
  };
}

export function recordPreFilterToolCall(counts, { tool, rejection }) {
  const bucket = PREFILTER_TOOL_NAMES.includes(tool) ? tool : 'other';
  const toolCounts = counts.tools[bucket];
  toolCounts.calls = Math.min(MAX_PREFILTER_COUNT, toolCounts.calls + 1);
  const outcome = rejection === null ? 'accepted' : 'rejected';
  toolCounts[outcome] = Math.min(MAX_PREFILTER_COUNT, toolCounts[outcome] + 1);
  if (rejection !== null) {
    const reason = PREFILTER_REJECTION_SET.has(rejection) ? rejection : 'unknown';
    counts.rejections[reason] = Math.min(MAX_PREFILTER_COUNT, counts.rejections[reason] + 1);
  }
}

const boundedPrefilterCount = count => Number.isSafeInteger(count) && count >= 0 ? Math.min(MAX_PREFILTER_COUNT, count) : 0;

export function snapshotPreFilterToolCalls({ beforePause, followup } = {}) {
  const phase = source => ({
    tools: Object.fromEntries(PREFILTER_TOOL_NAMES.map(name => [name, Object.fromEntries(
      ['calls', 'accepted', 'rejected'].map(key => [key, boundedPrefilterCount(source?.tools?.[name]?.[key])]),
    )])),
    rejections: Object.fromEntries([...PREFILTER_REJECTIONS, 'unknown'].map(name => [name, boundedPrefilterCount(source?.rejections?.[name])])),
  });
  return { beforePause: phase(beforePause), followup: phase(followup) };
}

export function buildFailureEvidence({ error, model, modelDigest, cpuEvidence, requestedGpuLayers, elapsedMs, turnStatus, stage, goalTurnTrace, diagnostics, toolGateCounts }) {
  return {
    status: 'failed',
    model,
    modelDigest,
    cpuOnly: cpuEvidence.result().cpuOnly,
    requestedGpuLayers,
    elapsedMs,
    errorType: error?.name === 'AssertionError' ? 'assertion' : error?.name === 'TimeoutError' ? 'timeout' : 'error',
    turnStatus: TURN_STATUSES.has(turnStatus) ? turnStatus : 'unknown',
    stage,
    goalTurnTrace,
    preFilterToolCalls: snapshotPreFilterToolCalls(toolGateCounts),
    diagnostics: diagnostics.result(),
  };
}

export function snapshotModelTurn({ events, turnStatus, turnStartedCount, followupTurnInterrupted = false }) {
  const toolCalls = Object.fromEntries(TOOL_NAMES.map(name => [name, { calls: 0, succeeded: 0, failed: 0, pending: 0 }]));
  for (const event of Array.isArray(events) ? events : []) {
    if (!TOOL_NAMES.includes(event?.name)) continue;
    const counts = toolCalls[event.name];
    counts.calls++;
    if (event.success === true) counts.succeeded++;
    else if (event.success === false) counts.failed++;
    else counts.pending++;
  }
  return {
    turnStatus: TURN_STATUSES.has(turnStatus) ? turnStatus : 'unknown',
    turnStartedCount: Number.isSafeInteger(turnStartedCount) && turnStartedCount >= 0 ? turnStartedCount : 0,
    followupTurnInterrupted: followupTurnInterrupted === true && turnStatus === 'interrupted',
    toolCalls,
  };
}
