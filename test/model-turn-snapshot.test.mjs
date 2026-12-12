import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotModelTurn } from '../tools/model-turn-snapshot.mjs';

test('turn snapshots identify no-preview interruption without serializing raw events', () => {
  const marker = 'synthetic-private-value';
  const events = [
    { name: 'world_state', arguments: { opaque: marker }, success: true, value: { opaque: marker } },
    { name: 'untracked_tool', arguments: { opaque: marker }, success: true, value: { opaque: marker } },
  ];
  const beforePause = snapshotModelTurn({ events, turnStatus: 'completed', turnStartedCount: 1 });
  const afterPause = snapshotModelTurn({
    events,
    turnStatus: 'interrupted',
    turnStartedCount: 2,
    followupTurnInterrupted: true,
  });
  const trace = { beforePause, afterPause, followupTurnInterrupted: afterPause.followupTurnInterrupted };

  assert.equal(beforePause.toolCalls.world_state.succeeded, 1);
  assert.equal(beforePause.toolCalls.world_preview.calls, 0);
  assert.equal(beforePause.toolCalls.world_apply.calls, 0);
  assert.equal(afterPause.turnStatus, 'interrupted');
  assert.equal(afterPause.followupTurnInterrupted, true);
  assert.deepEqual(afterPause.toolCalls, beforePause.toolCalls);
  assert.doesNotMatch(JSON.stringify(trace), /synthetic-private-value|arguments|opaque|value/);
});
