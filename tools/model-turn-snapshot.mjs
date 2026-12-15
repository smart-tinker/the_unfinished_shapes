const TOOL_NAMES = ['world_state', 'world_preview', 'world_apply'];
const TURN_STATUSES = new Set(['completed', 'interrupted', 'failed', 'running', 'unknown']);

// Keep only fixed buckets; no tool arguments or identities cross this boundary.
export function createToolBoundaryCounts() {
  const outcomes = ['accepted', 'name', 'namespace', 'thread', 'turn'];
  const empty = () => Object.fromEntries([...TOOL_NAMES, 'other'].map(name =>
    [name, Object.fromEntries(outcomes.map(outcome => [outcome, 0]))]));
  let counts = empty();
  return {
    observe({ name, outcome }) {
      if (Object.hasOwn(counts, name) && outcomes.includes(outcome))
        counts[name][outcome] = Math.min(255, counts[name][outcome] + 1);
    },
    snapshot: () => structuredClone(counts),
    take() { const result = counts; counts = empty(); return result; },
  };
}

export function createTurnBoundaryTrace() {
  const initial = createToolBoundaryCounts(), between = createToolBoundaryCounts(), followup = createToolBoundaryCounts();
  let phase = 'initial';
  return {
    observe: observation => ({ initial, between, followup })[phase].observe(observation),
    notification(method) {
      if (method === 'turn/completed' && phase === 'initial') {
        phase = 'between';
        return initial.snapshot();
      }
      if (method === 'turn/started' && phase === 'between') phase = 'followup';
      return null;
    },
    snapshot: () => ({ between: between.snapshot(), followup: followup.snapshot() }),
  };
}

export function buildFailureEvidence({ error, model, modelDigest, cpuEvidence, requestedGpuLayers, elapsedMs, turnStatus, stage, goalTurnTrace, diagnostics }) {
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
