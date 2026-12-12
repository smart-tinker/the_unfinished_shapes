import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

function worldRequestHandlerSource(main) {
  const start = main.indexOf("  handle('world:request', async(");
  const end = main.indexOf("\n  handle('codex:disconnect'", start);
  assert.ok(start >= 0 && end > start, 'the registered world request handler is present');
  return main.slice(start, end);
}

function registerWorldRequest(source, fetchImpl) {
  let requestHandler;
  const timeouts = [];
  runInNewContext(source, {
    handle: (name, callback) => {
      assert.equal(name, 'world:request');
      requestHandler = callback;
    },
    serverUrl: value => new URL(value).origin,
    fetch: fetchImpl,
    AbortSignal: { timeout: milliseconds => { timeouts.push(milliseconds); return 'test-timeout'; } },
    URL,
  });
  return { requestHandler, timeouts };
}

const request = (path, method = 'GET', body) => ({
  serverUrl: 'https://world.example/', token: 'ipc-test-token', path, method, body,
});

test('main IPC returns an explicit structured command refusal without changing the HTTP request', async () => {
  const main = await readFile(new URL('../src/main.mjs', import.meta.url), 'utf8');
  const calls = [];
  const { requestHandler, timeouts } = registerWorldRequest(worldRequestHandlerSource(main), async (url, init) => {
    calls.push({ url, init });
    return { ok: false, status: 409, json: async () => ({ error: 'version_conflict', message: 'The shape changed.' }) };
  });
  const body = { type: 'remove', id: 'shape-1' };
  const result = await requestHandler(request('/command', 'POST', body));
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    commandRefused: true, error: 'version_conflict', message: 'The shape changed.',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://world.example/command');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ipc-test-token');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), body);
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.signal, 'test-timeout');
  assert.deepEqual(timeouts, [5000]);
});

test('main IPC keeps state HTTP errors, malformed refusals, and transport errors rejected', async () => {
  const main = await readFile(new URL('../src/main.mjs', import.meta.url), 'utf8');
  const source = worldRequestHandlerSource(main);
  const state = registerWorldRequest(source, async () => ({
    ok: false, status: 503, json: async () => ({ error: 'unavailable', message: 'World is offline.' }),
  }));
  await assert.rejects(state.requestHandler(request('/state')), error => error.message === 'World is offline.');

  const malformed = registerWorldRequest(source, async () => ({
    ok: false, status: 409, json: async () => ({ message: 'Refusal code missing.' }),
  }));
  await assert.rejects(malformed.requestHandler(request('/command', 'POST', { type: 'remove' })),
    error => error.message === 'Refusal code missing.');

  const transport = registerWorldRequest(source, async () => { throw new Error('connection reset'); });
  await assert.rejects(transport.requestHandler(request('/command', 'POST', { type: 'remove' })),
    error => error.message === 'connection reset');
});
