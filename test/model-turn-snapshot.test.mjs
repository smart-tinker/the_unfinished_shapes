import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFailureEvidence, snapshotModelTurn, createToolBoundaryCounts } from '../tools/model-turn-snapshot.mjs';

test('boundary counts are bounded, isolated by snapshot and redact unrecognized values', () => {
  const counts=createToolBoundaryCounts();
  for(let i=0;i<300;i++) counts.observe({name:'world_preview',outcome:'accepted',args:'private'});
  counts.observe({name:'private',outcome:'accepted'});
  counts.observe({name:'world_preview',outcome:'private'});
  const first=counts.take();
  counts.observe({name:'other',outcome:'name'});
  assert.equal(first.world_preview.accepted,255);
  assert.equal(first.other.name,0);
  assert.equal(counts.snapshot().other.name,1);
  assert.equal(counts.snapshot().world_preview.accepted,0);
  assert.doesNotMatch(JSON.stringify([first,counts.snapshot()]),/private|args/);
});

test('turn snapshots identify no-preview interruption without serializing raw events', () => {
  const marker = 'synthetic-private-value';
  const events = [
    { name: 'world_state', arguments: { opaque: marker }, success: true, value: { opaque: marker } },
    { name: 'untracked_tool', arguments: { opaque: marker }, success: true, value: { opaque: marker } },
    { name: 'toString', success: true },
    { name: 'constructor', success: true },
    { name: '__proto__', success: true },
  ];
  const beforePause = snapshotModelTurn({ events, turnStatus: 'completed', turnStartedCount: 1 });
  const afterPause = snapshotModelTurn({
    events,
    turnStatus: 'interrupted',
    turnStartedCount: 2,
    followupTurnInterrupted: true,
  });
  const unconfirmedPause = snapshotModelTurn({
    events,
    turnStatus: 'completed',
    turnStartedCount: 2,
    followupTurnInterrupted: true,
  });
  const trace = { beforePause, afterPause, followupTurnInterrupted: afterPause.followupTurnInterrupted };

  assert.equal(beforePause.toolCalls.world_state.succeeded, 1);
  assert.equal(beforePause.toolCalls.world_preview.calls, 0);
  assert.equal(beforePause.toolCalls.world_apply.calls, 0);
  assert.equal(afterPause.turnStatus, 'interrupted');
  assert.equal(afterPause.followupTurnInterrupted, true);
  assert.equal(unconfirmedPause.followupTurnInterrupted, false);
  assert.deepEqual(Object.keys(beforePause.toolCalls), ['world_state', 'world_preview', 'world_apply']);
  assert.deepEqual(afterPause.toolCalls, beforePause.toolCalls);
  assert.doesNotMatch(JSON.stringify(trace), /synthetic-private-value|arguments|opaque|value/);
});

test('failure evidence is assembled from safe aggregates without launching a model', () => {
  const marker = 'synthetic-private-value';
  const events = [{ name: 'world_preview', arguments: { opaque: marker }, success: true, value: { opaque: marker } }];
  const beforePause = snapshotModelTurn({ events, turnStatus: 'completed', turnStartedCount: 1 });
  const afterPause = snapshotModelTurn({ events, turnStatus: 'interrupted', turnStartedCount: 2, followupTurnInterrupted: true });
  let cpuResultCalls = 0;
  let diagnosticsResultCalls = 0;
  const evidence = buildFailureEvidence({
    error: Object.assign(new Error(marker), { name: 'AssertionError' }),
    model: 'fixture-model',
    modelDigest: 'fixture-digest',
    cpuEvidence: { result: () => { cpuResultCalls++; return { cpuOnly: true, allocations: [marker] }; } },
    requestedGpuLayers: 0,
    elapsedMs: 12,
    turnStatus: 'interrupted',
    stage: 'followup',
    goalTurnTrace: { beforePause, afterPause, followupTurnInterrupted: afterPause.followupTurnInterrupted },
    diagnostics: { result: () => { diagnosticsResultCalls++; return { requestCount: 2 }; } },
  });

  assert.equal(cpuResultCalls, 1);
  assert.equal(diagnosticsResultCalls, 1);
  assert.equal(evidence.status, 'failed');
  assert.equal(evidence.errorType, 'assertion');
  assert.equal(evidence.cpuOnly, true);
  assert.equal(evidence.requestedGpuLayers, 0);
  assert.equal(evidence.goalTurnTrace.followupTurnInterrupted, true);
  assert.doesNotMatch(JSON.stringify(evidence), /synthetic-private-value|arguments|opaque|value|message/);
});
