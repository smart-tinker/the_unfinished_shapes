import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { PLAYER_BOUNDARY, SHAPE_DEFAULT_SIZES } from '../../src/movement.mjs';
import assert from 'node:assert/strict';

// Execute renderer state/event logic without pretending this is a WebGL or Electron test.
const source = readFileSync(new URL('../../src/renderer.mjs', import.meta.url), 'utf8');
export function rendererHarness() {
  const elements = new Map();
  const jumpTrace = { spaceKeydown: false, jumpRequested: null, firstMoveJump: null, firstMoveSkip: null, firstMoveResult: null, jumpPostResponse: null };
  const windowListeners = new Map();
  const window = {
    addEventListener(name, listener) {
      if (!windowListeners.has(name)) windowListeners.set(name, []);
      windowListeners.get(name).push(listener);
    },
    __TUS_SMOKE_JUMP_TRACE(event, value) {
      if (event === 'jumpRequested' && typeof value === 'boolean') jumpTrace.jumpRequested = value;
      if (event === 'move.jump' && jumpTrace.spaceKeydown && jumpTrace.firstMoveJump === null && typeof value === 'boolean') jumpTrace.firstMoveJump = value;
      if (event === 'move.skip' && jumpTrace.spaceKeydown && jumpTrace.firstMoveSkip === null && typeof value === 'string') jumpTrace.firstMoveSkip = value;
      if (event === 'move.result' && jumpTrace.spaceKeydown && jumpTrace.firstMoveResult === null && typeof value === 'string') jumpTrace.firstMoveResult = value;
      if (event === 'move.jump-response' && jumpTrace.spaceKeydown && jumpTrace.jumpPostResponse === null && value?.postAttempted === true) {
        const position = value.serverPosition;
        jumpTrace.jumpPostResponse = {
          postAttempted: true, responseReceived: value.responseReceived === true, outcome: value.outcome,
          serverPosition: position && { x: position.x, y: position.y, z: position.z },
          serverVelocityY: value.serverVelocityY, serverRevision: value.serverRevision,
          clientApplied: value.clientApplied,
        };
      }
    },
  };
  let sequence = 0;
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, value: '', hidden: false, disabled: false, _textContent: '', dataset: {}, style: {}, children: [], listeners: {},
      get textContent() { return this._textContent + this.children.map(child => child.textContent ?? '').join(''); },
      set textContent(value) { this._textContent = String(value); this.children = []; },
      addEventListener(name, listener) { this.listeners[name] = listener; },
      scrollIntoView() {},
      setAttribute(name, value) { this[name] = value; },
      replaceChildren(...children) { this.children = []; this._textContent = ''; children.forEach(child => this.append(child)); },
      append(...children) { children.forEach(child => { child.parent = this; this.children.push(child); }); },
      remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
      get firstElementChild() { return this.children[0]; },
    });
    return elements.get(id);
  }
  const context = vm.createContext({ console, structuredClone, JSON, Number, Object, Map, String, Boolean, PLAYER_BOUNDARY, SHAPE_DEFAULT_SIZES,
    selectedId: null, selectedIds: new Set(), selectionBoxes: new Map(), MAX_GROUP_SELECTION: 32,
    settingsGeneration: 0, worldConnectionGeneration: 0, worldStateRequestSequence: 0, buttonRulePreview: null,
    pendingRemovals: new Map(), activeWorldPoll: null, bridge: null, agentControlState: null, agentControlBusy: false, localMovementVersion: 0, latestStateRevision: -1, syncPersonalProjectContext:()=>{}, clearPersonalProjectState:()=>{},
    boxSelectMode: false, boxCandidate: null, movePreview: null, dragCandidate: null,
    worldLightingPreview: null, lampLights: new Map(), previewLampLights: new Map(), updateWorldLighting: () => {}, updateLightingControls: () => {}, updateRemoveButton: () => {}, confirmPendingRemovals: () => {},
    agentBuildPreview: null, clearAgentBuildPreview: () => {}, updateAgentBuildPreviewControls: () => {}, clearButtonLampRulePreview: () => {}, poll: async () => {},
    window,
    document: { createElement: tag => { const node = element(`generated-${++sequence}`); node.tagName = String(tag).toUpperCase(); if (tag === 'details') node.open = false; return node; }, activeElement: null, querySelector: () => null }, $: element,
  });
  function run(code) { return vm.runInContext(code, context); }
  function load(start, end) {
    const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `Renderer test boundaries missing: ${start} … ${end}`);
    run(source.slice(from, to));
  }
  function dispatchWindowEvent(name, event) {
    if (name === 'keydown' && event.code === 'Space') jumpTrace.spaceKeydown = true;
    for (const listener of windowListeners.get(name) ?? []) listener(event);
  }
  function text() { return [...elements.values()].map(node => node.textContent).join('\n'); }
  load('function refreshAgentStatus()', 'function populateAgentEfforts(');
  return { context, element, run, load, text, has: start => source.includes(start), dispatchWindowEvent, jumpTrace: () => ({ ...jumpTrace }) };
}
