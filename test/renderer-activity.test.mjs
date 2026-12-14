import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rendererHarness } from './support/renderer-harness.mjs';
function activityHarness() {
  const h = rendererHarness(); h.context.busy = true; h.context.settingsGeneration = 0; h.context.calls = []; h.context.pollCount = 0;
  h.context.request = async (...args) => { h.context.calls.push(args); if (h.context.applyFailure) throw new Error('request outcome unknown'); return h.context.applyResponse || { revision: 10, object: { id: 'port-1', type: 'port', position: { x: 12, y: 0.5, z: -8 } } }; };
  h.context.poll = async () => { h.context.pollCount++; };
  h.load('const toolRows =', 'let streamMessage ='); h.run("activityThread('thread-1');startActivity()");
  h.tool = event => { h.context.event = {id:'tool-1',threadId:'thread-1',turnId:'turn-1',...event}; h.run('toolActivity(event)'); };
  h.notify = (method, params) => { Object.assign(h.context, { method, params }); h.run('notificationActivity(method,params)'); };
  return h;
}
test('activity shows requested command intent and only structured result evidence', () => {
  const h = activityHarness();
  h.tool({ type: 'tool-start', name: 'world_command', arguments: { command: { type: 'update', secret: 'SECRET' } } });
  assert.equal(h.element('agent-intent').textContent, 'Edit shape requested.');
  assert.equal(h.element('agent-actions').children[0].dataset.status, 'running');
  h.tool({ type: 'tool-result', name: 'world_command', arguments: { command: { type: 'update' } }, result: { success: true, contentItems: [{ type: 'inputText', text: '{"revision":7,"token":"SECRET"}' }] } });
  assert.equal(h.element('agent-actions').children[0].textContent, 'Edit shape · completed · revision 7');
  assert.equal(h.text().includes('SECRET'), false);
});
test('failed and malformed tool outcomes do not expose raw output or claim success', () => {
  const h = activityHarness();
  h.tool({ type: 'tool-result', name: 'world_command', arguments: 'SECRET INVALID JSON', result: { success: false, contentItems: [{ type: 'inputText', text: 'SECRET raw output' }] } });
  assert.equal(h.element('agent-actions').children[0].dataset.status, 'failed');
  assert.equal(h.text().includes('SECRET'), false);
  assert.match(h.element('agent-stop-reason').textContent, /turn may continue/);
});
test('explicit public plan is visible, private reasoning and summaries are ignored', () => {
  const h = activityHarness();
  for (const method of ['item/reasoning/textDelta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded']) h.notify(method, { delta: 'PRIVATE REASONING', text: 'PRIVATE REASONING' });
  h.notify('item/completed', { item: { id: 'reasoning-1', type: 'reasoning', text: 'PRIVATE REASONING', summary: ['PRIVATE REASONING'] } });
  assert.equal(h.text().includes('PRIVATE REASONING'), false);
  assert.equal(h.element('agent-actions').children.length, 0);
  h.notify('turn/plan/updated', { plan: [{ step: 'Move the selected block', status: 'pending' }] });
  assert.equal(h.element('agent-plan').children[0].textContent, 'Move the selected block (pending)');
  assert.equal(h.element('agent-plan').hidden, false);
});
test('command results expose category and exit code, not command text or file content', () => {
  const h = activityHarness();
  h.notify('item/started', { item: { id: 'cmd-1', type: 'commandExecution', command: 'SECRET' } });
  h.notify('item/completed', { item: { id: 'cmd-1', type: 'commandExecution', status: 'completed', exitCode: 3, aggregatedOutput: 'SECRET' } });
  assert.equal(h.element('agent-actions').children[0].dataset.status, 'failed');
  assert.match(h.element('agent-actions').children[0].textContent, /exit 3/);
  assert.equal(h.text().includes('SECRET'), false);
});
test('turn stop reason distinguishes interruption, error, completion and unknown outcome', () => {
  const h = activityHarness();
  h.run('stopRequested=true'); h.notify('turn/completed', { turn: { status: 'interrupted' } });
  assert.match(h.element('agent-stop-reason').textContent, /at your request/);
  h.notify('turn/completed', { turn: { status: 'failed', error: { message: 'internal detail' } } });
  assert.equal(h.element('activity-state').textContent, 'Failed');
  h.notify('turn/completed', { turn: { status: 'completed' } });
  assert.match(h.element('agent-stop-reason').textContent, /does not mean code changes were deployed/);
  h.notify('turn/completed', { turn: {} });
  assert.match(h.element('agent-stop-reason').textContent, /did not provide a recognized/);
});
test('new request clears previous action list and caps event history', () => {
  const h = activityHarness(); for (let i = 0; i < 45; i++) h.tool({ type: 'tool-start', name: 'world_state', id: `tool-${i}` });
  assert.equal(h.element('agent-actions').children.length, 40);
  h.run('startActivity()'); assert.equal(h.element('agent-actions').children.length, 0);
  assert.equal(h.element('activity-state').textContent, 'Requested');
});

test('same-label tools correlate by request id even when results finish out of order', () => {
  const h = activityHarness();
  for (const id of ['first','second']) h.tool({ type: 'tool-start', id, name: 'world_state' });
  h.tool({ type: 'tool-result', id:'second', name:'world_state', result:{success:false} });
  h.tool({ type: 'tool-result', id:'first', name:'world_state', result:{success:true} });
  assert.equal(h.element('agent-actions').children.length,2);
  assert.equal(h.element('agent-actions').children[0].dataset.status,'completed');
  assert.equal(h.element('agent-actions').children[1].dataset.status,'failed');
});
test('late prior-turn and foreign-thread results cannot enter a new request activity', () => {
  const h = activityHarness(); h.tool({ type:'tool-start',name:'world_state' });
  h.run('startActivity()');
  h.tool({ type:'tool-result',name:'world_state',result:{success:true} });
  h.tool({ type:'tool-start',name:'world_state',threadId:'foreign',turnId:'turn-2' });
  assert.equal(h.element('agent-actions').children.length,0);
  h.tool({ type:'tool-start',name:'world_state',turnId:'turn-2' });
  h.tool({ type:'tool-result',name:'world_state',turnId:'turn-1',result:{success:true} });
  assert.equal(h.element('agent-actions').children.length,1);
  assert.equal(h.element('agent-actions').children[0].dataset.status,'running');
});

test('flat world_build shows a non-mutating preview and offers a separate Apply button', () => {
  const h = activityHarness(), design = { objectType: 'port', position: { x: 12, y: 0.5, z: -8 }, size: { x: 12, y: 1, z: 8 }, color: '#c8a570' };
  h.tool({ type: 'tool-start', name: 'world_build', arguments: design });
  assert.equal(h.element('agent-intent').textContent, 'Build port at (12, 0.5, -8) requested.');
  assert.equal(h.element('agent-actions').children[0].dataset.status, 'running');
  assert.doesNotMatch(h.element('agent-actions').children[0].textContent, /confirmed|Built/);
  const apply = { worldId: 'world-1', catalogVersion: 1, capabilityId: 'port', action: 'build', input: { position: design.position, size: design.size, color: design.color } };
  const preview = { preview: { objectType: 'port', position: design.position, size: design.size, color: design.color }, apply };
  h.tool({ type: 'tool-result', name: 'world_build', arguments: design, result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(preview) }] } });
  const row = h.element('agent-actions').children[0];
  assert.equal(row.textContent, 'Preview port at (12, 0.5, -8) · ready to apply'); assert.equal(row.dataset.status, 'preview');
  assert.deepEqual(row.children.map(button => button.textContent), ['Apply build', 'Cancel preview']); assert.equal(h.context.calls.length, 0);
});
test('world_build preview uses returned design coordinates, not requested text', () => {
  const h = activityHarness();
  const input = { position: { x: 4, y: 5, z: 6 }, size: { x: 2, y: 2, z: 2 }, color: '#123456' }, apply = { worldId: 'w', catalogVersion: 1, capabilityId: 'block', action: 'build', input };
  h.tool({ type: 'tool-result', name: 'world_build', arguments: { objectType: 'block', position: { x: 1, y: 2, z: 3 } }, result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ preview: { objectType: 'block', ...input }, apply }) }] } });
  assert.match(h.element('agent-actions').children[0].textContent, /Preview block at \(4, 5, 6\)/);
});
test('world_build rejects a preview that differs from its Apply input', () => {
  const h = activityHarness();
  const input = { position: { x: 4, y: 5, z: 6 }, size: { x: 2, y: 2, z: 2 }, color: '#123456' };
  const apply = { worldId: 'w', catalogVersion: 1, capabilityId: 'block', action: 'build', input };
  const preview = { objectType: 'block', ...input, position: { ...input.position, x: 4.5 } };
  h.tool({ type: 'tool-result', name: 'world_build', arguments: { objectType: 'block', ...input }, result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ preview, apply }) }] } });
  const row = h.element('agent-actions').children[0];
  assert.equal(row.dataset.status, 'unconfirmed');
  assert.equal(row.children.some(button => button.textContent === 'Apply build'), false);
  assert.deepEqual(h.context.calls, []);
  assert.equal(h.context.pollCount, 0);
});

test('world_build never confirms a move-like success, malformed output, or failed build', () => {
  for (const result of [
    { success: true, contentItems: [{ type: 'inputText', text: '{"revision":11}' }] },
    { success: true, contentItems: [{ type: 'inputText', text: 'not JSON' }] },
    { success: false, contentItems: [{ type: 'inputText', text: '{"revision":11,"object":{"id":"x","type":"port","position":{"x":0,"y":1,"z":2}}}' }] },
  ]) {
    const h = activityHarness(); h.tool({ type: 'tool-result', name: 'world_build', arguments: { objectType: 'port', position: { x: 0, y: 1, z: 2 } }, result });
    assert.notEqual(h.element('agent-actions').children[0].dataset.status, 'completed');
    assert.doesNotMatch(h.element('agent-actions').children[0].textContent, /server confirmed|Built port/);
  }
});

test('only an explicit Apply click sends the bound action and confirmed response', async () => {
  const h = activityHarness(), design = { objectType: 'port', position: { x: 12, y: 0.5, z: -8 }, size: { x: 12, y: 1, z: 8 }, color: '#c8a570' };
  const apply = { worldId: 'world-1', catalogVersion: 4, capabilityId: 'port', action: 'build', input: { position: design.position, size: design.size, color: design.color } };
  h.tool({ type: 'tool-result', name: 'world_action', arguments: {}, result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ preview: { objectType: 'port', position: design.position, size: design.size, color: design.color }, apply }) }] } });
  const row = h.element('agent-actions').children[0], button = row.children[0];
  assert.equal(h.context.calls.length, 0); await button.listeners.click();
  assert.deepEqual(JSON.parse(JSON.stringify(h.context.calls)), [['/action', 'POST', apply]]);
  assert.equal(row.dataset.status, 'completed'); assert.match(row.textContent, /server confirmed · revision 10/); assert.equal(h.context.pollCount, 1); assert.equal(button.disabled, true);
});
test('cancel and unknown Apply results never issue an automatic retry', async () => {
  const make = () => {
    const h = activityHarness(), input = { position: { x: 0, y: 1, z: 0 }, size: { x: 2, y: 2, z: 2 }, color: '#123456' }, apply = { worldId: 'world-1', catalogVersion: 1, capabilityId: 'block', action: 'build', input };
    h.tool({ type: 'tool-result', name: 'world_build', arguments: { objectType: 'block', ...input }, result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ preview: { objectType: 'block', ...input }, apply }) }] } });
    return h;
  };
  const cancelled = make(), cancelRow = cancelled.element('agent-actions').children[0]; cancelRow.children[1].listeners.click();
  assert.equal(cancelRow.dataset.status, 'cancelled'); assert.equal(cancelled.context.calls.length, 0);
  const unknown = make(); unknown.context.applyFailure = true; const row = unknown.element('agent-actions').children[0], button = row.children[0];
  await button.listeners.click(); assert.equal(row.dataset.status, 'unknown'); assert.equal(button.disabled, true);
  await button.listeners.click(); assert.equal(unknown.context.calls.length, 1);
  const stale = make(), staleButton = stale.element('agent-actions').children[0].children[0]; stale.context.settingsGeneration = 1; await staleButton.listeners.click(); assert.equal(stale.context.calls.length, 0); assert.equal(stale.element('agent-actions').children[0].dataset.status, 'expired');
});
test('legacy world_command build is also preview-only in the UI', () => {
 const h=activityHarness(), input={position:{x:1,y:1,z:2},size:{x:2,y:2,z:2},color:'#abcdef'},apply={worldId:'w',catalogVersion:1,capabilityId:'block',action:'build',input};
 h.tool({type:'tool-result',name:'world_command',arguments:{command:{type:'build',objectType:'block',position:input.position}},result:{success:true,contentItems:[{type:'inputText',text:JSON.stringify({preview:{objectType:'block',...input},apply})}]}});
 assert.equal(h.element('agent-actions').children[0].dataset.status,'preview');assert.equal(h.context.calls.length,0);
});

test('world_build formats allowlisted type and finite position without exposing arbitrary arguments', () => {
  const h = activityHarness(); h.tool({ type: 'tool-start', name: 'world_build', arguments: { objectType: 'SECRET', position: { x: 'SECRET', y: 0, z: 0 }, color: 'SECRET' } });
  assert.equal(h.element('agent-intent').textContent, 'Build shape (invalid design) requested.');
  assert.equal(h.text().includes('SECRET'), false);
});

test('game guide supports legacy resumed tools without automatic conversation replacement', async () => {
  const { readFileSync } = await import('node:fs');
  const main = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
  assert.match(main, /If a resumed conversation lacks those tools, use its existing world_build or build variant of world_command/);
  assert.match(main, /Never invoke an unavailable tool or write around the Apply button/);
  assert.match(main, /Never create a new conversation automatically/);
  assert.match(main, /the player clicks Apply in the client/);
});
