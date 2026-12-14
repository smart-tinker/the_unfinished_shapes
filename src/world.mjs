import { randomUUID } from 'node:crypto';

export const mechanics = ['block', 'bridge', 'port'];
const defaultSizes = { block: { x: 2, y: 2, z: 2 }, bridge: { x: 10, y: 1, z: 3 }, port: { x: 12, y: 1, z: 8 } };
const defaultColor = '#c8a570';
const positionSchema = { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } }, required: ['x', 'y', 'z'], additionalProperties: false };
export const buildInputSchema = {
  type: 'object',
  properties: {
    position: positionSchema,
    size: { ...structuredClone(positionSchema), description: 'Object dimensions; each component is 0.25–50.' },
    color: { type: 'string', pattern: '^#[a-fA-F0-9]{6}$', description: 'Hex object color.' },
  },
  required: ['position', 'size', 'color'],
  additionalProperties: false,
};

export class WorldError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
function fail(code, message, status) { throw new WorldError(code, message, status); }
function defaultCatalog() { return mechanics.map(id => ({ id, actions: ['build'] })); }
export function legacyBuildInput(command) { return { position: command.position, size: command.size ?? defaultSizes[command.objectType], color: command.color ?? defaultColor }; }
function validCatalog(catalog) {
  if (!Array.isArray(catalog) || catalog.length > 100) return false;
  const ids = new Set();
  return catalog.every(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      Object.keys(entry).some(key => !['id', 'actions'].includes(key)) ||
      typeof entry.id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(entry.id) || ids.has(entry.id) ||
      !Array.isArray(entry.actions) || entry.actions.some(action => action !== 'build') ||
      new Set(entry.actions).size !== entry.actions.length) return false;
    ids.add(entry.id);
    return true;
  });
}
export function validateCatalog(catalog) {
  if (!validCatalog(catalog)) fail('catalog_unavailable', 'World catalog is unavailable.', 503);
  return structuredClone(catalog);
}
export function vector(value, size = false) {
  if (!value || typeof value !== 'object' || !['x','y','z'].every(k => typeof value[k] === 'number' && Number.isFinite(value[k]) && (size ? value[k] >= 0.25 && value[k] <= 50 : Math.abs(value[k]) <= 1000))) fail('invalid_coordinates', size ? 'Size components must be 0.25–50.' : 'Coordinates must be finite and within ±1000.');
  return { x:value.x, y:value.y, z:value.z };
}
export function emptyWorld() {
  return { version: 2, worldId: randomUUID(), catalogVersion: 1, catalog: defaultCatalog(), revision: 0, objects: [], players: [] };
}
export function migrateWorld(state) {
  if (state?.version === 1) return validateWorld({ ...state, version: 2, worldId: randomUUID(), catalogVersion: 1, catalog: defaultCatalog() });
  return validateWorld(state);
}
export function validateWorld(state) {
  if (!state || state.version !== 2 || typeof state.worldId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(state.worldId) || !Number.isSafeInteger(state.catalogVersion) || state.catalogVersion < 1 || !validCatalog(state.catalog) || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Array.isArray(state.objects) || state.objects.length > 5000 || !Array.isArray(state.players) || state.players.length > 1000) fail('invalid_state', 'Invalid saved world. Refusing to overwrite it.', 500);
  const ids = new Set();
  for (const o of state.objects) {
    if (!o || typeof o.id !== 'string' || ids.has(o.id) || !mechanics.includes(o.type) || typeof o.ownerId !== 'string' || !/^#[a-f0-9]{6}$/i.test(o.color)) fail('invalid_state', 'Invalid saved object.', 500);
    ids.add(o.id); vector(o.position); vector(o.size, true);
  }
  const players = new Set();
  for (const p of state.players) {
    if (!p || typeof p.id !== 'string' || players.has(p.id)) fail('invalid_state', 'Invalid saved player.', 500);
    players.add(p.id); vector(p.position);
  }
  return state;
}
function actionError(message) { fail('schema_mismatch', message); }
function boundAction(state, payload, catalog) {
  const keys = ['worldId', 'catalogVersion', 'capabilityId', 'action', 'input'];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== keys.length || keys.some(key => !Object.hasOwn(payload, key))) actionError('Action must match the current world action schema.');
  if (typeof payload.worldId !== 'string') actionError('Action worldId is required.');
  if (payload.worldId !== state.worldId) fail('wrong_world', 'Action targets a different world.', 409);
  if (!Number.isSafeInteger(payload.catalogVersion) || payload.catalogVersion < 1) actionError('Action catalogVersion must be a positive integer.');
  if (payload.catalogVersion !== state.catalogVersion) fail('stale_version', 'The world catalog changed. Read it again before applying.', 409);
  if (typeof payload.capabilityId !== 'string' || typeof payload.action !== 'string') actionError('Action capability and name are required.');
  const capability = catalog.find(entry => entry.id === payload.capabilityId);
  if (!capability || !capability.actions.includes(payload.action) || payload.action !== 'build' || !mechanics.includes(payload.capabilityId)) fail('unsupported_capability', 'This world action is not implemented.', 409);
  const input = payload.input;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 3 ||
      !['position', 'size', 'color'].every(key => Object.hasOwn(input, key)) ||
      !['position', 'size'].every(key => input[key] && typeof input[key] === 'object' && !Array.isArray(input[key]) && Object.keys(input[key]).length === 3 && ['x', 'y', 'z'].every(axis => Object.hasOwn(input[key], axis)))) actionError('Build input must include exactly position, size and color with complete x, y and z vectors.');
  if (typeof input.color !== 'string') actionError('Build color must be a string.');
  return { type: 'build', objectType: payload.capabilityId, position: vector(input.position), size: vector(input.size, true), color: input.color };
}
export function worldCatalog(state, catalog = state.catalog) {
  return { worldId: state.worldId, catalogVersion: state.catalogVersion, capabilities: structuredClone(catalog) };
}
export function worldSchema(state, request, catalog = state.catalog) {
  if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).length !== 4 ||
      !['worldId', 'catalogVersion', 'capabilityId', 'action'].every(key => Object.hasOwn(request, key))) actionError('Schema request must include worldId, catalogVersion, capabilityId and action.');
  if (typeof request.worldId !== 'string') actionError('Schema worldId is required.');
  if (request.worldId !== state.worldId) fail('wrong_world', 'Schema request targets a different world.', 409);
  if (!Number.isSafeInteger(request.catalogVersion) || request.catalogVersion < 1) actionError('Schema catalogVersion must be a positive integer.');
  if (request.catalogVersion !== state.catalogVersion) fail('stale_version', 'The world catalog changed. Read it again before requesting a schema.', 409);
  if (typeof request.capabilityId !== 'string' || request.action !== 'build') actionError('Schema capability and action are required.');
  const capability = catalog.find(entry => entry.id === request.capabilityId);
  if (!capability || !capability.actions.includes(request.action)) fail('unsupported_capability', 'This world action is not available.', 409);
  return { worldId: state.worldId, catalogVersion: state.catalogVersion, capabilityId: request.capabilityId, action: request.action, inputSchema: structuredClone(buildInputSchema) };
}
export function previewWorldAction(state, actor, payload, catalog = state.catalog) {
  const command = boundAction(state, payload, catalog);
  const { result } = applyCommand(state, actor, command);
  const preview = { objectType: result.object.type, position: result.object.position, size: result.object.size, color: result.object.color };
  return {
    preview,
    apply: { worldId: state.worldId, catalogVersion: state.catalogVersion, capabilityId: payload.capabilityId, action: payload.action, input: { position: command.position, size: command.size, color: command.color } },
  };
}
export function applyWorldAction(state, actor, payload, catalog = state.catalog) {
  return applyCommand(state, actor, boundAction(state, payload, catalog));
}
export function applyCommand(state, actor, command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) fail('invalid_command','Command must be an object.');
  if (!actor || !['viewer','builder','admin'].includes(actor.role)) fail('forbidden','Unknown role.',403);
  const next = structuredClone(state);
  let result = {};
  switch (command.type) {
    case 'move': {
      const position = vector(command.position);
      const player = next.players.find(p => p.id === actor.id);
      if (player) player.position = position;
      else { if (next.players.length >= 1000) fail('world_full','Player capacity reached.',409); next.players.push({id:actor.id,position}); }
      break;
    }
    case 'build': {
      if (actor.role === 'viewer') fail('forbidden','Viewers cannot build.',403);
      if (!mechanics.includes(command.objectType)) fail('new_mechanic_required','This mechanic is not implemented. Develop it in the repository and pass CI before deployment.',409);
      if (next.objects.length >= 5000) fail('world_full','Object capacity reached.',409);
      const defaults = defaultSizes;
      const position = vector(command.position), size = vector(command.size ?? defaults[command.objectType], true);
      const color = command.color ?? defaultColor;
      if (typeof color !== 'string' || !/^#[a-f0-9]{6}$/i.test(color)) fail('invalid_color','Use a hex color such as #c8a570.');
      const object = {id:randomUUID(),type:command.objectType,position,size,color,ownerId:actor.id};
      next.objects.push(object); result = {object}; break;
    }
    case 'update': {
      const object = next.objects.find(o => o.id === command.id);
      if (!object) fail('not_found','Object not found.',404);
      if (actor.role !== 'admin' && (actor.role !== 'builder' || object.ownerId !== actor.id)) fail('forbidden','Only the owner or an admin may edit this object.',403);
      const editable = ['position','size','color'];
      if (Object.keys(command).some(key => !['type','id','expected',...editable].includes(key)) || !editable.some(key => Object.hasOwn(command,key))) fail('invalid_command','Update requires position, size or color; identity and mechanic cannot be changed.');
      if (Object.hasOwn(command,'expected')) {
        const expected = command.expected;
        const changed = editable.filter(key => Object.hasOwn(command,key));
        if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).length !== changed.length || changed.some(key => !Object.hasOwn(expected,key))) fail('invalid_command','Expected values must cover exactly the edited fields.');
        for (const key of changed) {
          let matches;
          if (key === 'color') {
            if (typeof expected.color !== 'string' || !/^#[a-f0-9]{6}$/i.test(expected.color)) fail('invalid_color','Expected color must be a hex color.');
            matches = expected.color.toLowerCase() === object.color.toLowerCase();
          } else {
            const previous = vector(expected[key],key === 'size');
            matches = ['x','y','z'].every(axis => previous[axis] === object[key][axis]);
          }
          if (!matches) fail('conflict','The object changed since it was read. Refresh it before editing.',409);
        }
      }
      if (Object.hasOwn(command,'position')) object.position = vector(command.position);
      if (Object.hasOwn(command,'size')) object.size = vector(command.size,true);
      if (Object.hasOwn(command,'color')) {
        if (typeof command.color !== 'string' || !/^#[a-f0-9]{6}$/i.test(command.color)) fail('invalid_color','Use a hex color such as #c8a570.');
        object.color = command.color;
      }
      result = {object}; break;
    }
    case 'remove': {
      const index = next.objects.findIndex(o => o.id === command.id);
      if (index < 0) fail('not_found','Object not found.',404);
      if (actor.role !== 'admin' && (actor.role !== 'builder' || next.objects[index].ownerId !== actor.id)) fail('forbidden','Only the owner or an admin may remove this object.',403);
      next.objects.splice(index,1); break;
    }
    default: fail('invalid_command','Supported commands: move, build, update, remove.');
  }
  if (state.revision >= Number.MAX_SAFE_INTEGER) fail('revision_exhausted','World revision limit reached.',409);
  next.revision++;
  return {state:next,result:{revision:next.revision,...result}};
}
