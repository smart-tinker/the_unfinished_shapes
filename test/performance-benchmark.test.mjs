import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('the packaged Linux CI runs the bounded benchmark without artifact or cache storage', async () => {
  const workflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const linux = workflow.split('  linux-client:')[1]?.split('  model:')[0] ?? '';
  assert.match(linux, /runs-on: ubuntu-24\.04/);
  assert.match(linux, /npm run package:linux[\s\S]*Two packaged clients and a shared server[\s\S]*scripts\/performance-benchmark\.mjs/);
  assert.match(linux, /xvfb-run --auto-servernum node scripts\/performance-benchmark\.mjs/);
  assert.doesNotMatch(workflow, /upload-artifact|actions\/cache/);
});


test('update heartbeat receipts are one-shot, cleaned up and reported only on empty frames', async () => {
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('../scripts/performance-benchmark.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function measureFrames(');
  const end = source.indexOf('async function waitForRevision(', start);
  assert.ok(start >= 0 && end > start);

  for (const fired of [false, true]) for (const empty of [false, true]) {
    let now = 0;
    const timers = [], frames = [], logs = [];
    const timerApi = () => {
      const pending = new Map();
      timers.push(pending);
      return {
        setTimeout(fn, ms) { const id = {}; pending.set(id, { fn, ms }); return id; },
        clearTimeout(id) { pending.delete(id); },
      };
    };
    const clock = { now: () => now };
    const pageTimers = timerApi(), nodeTimers = timerApi();
    const page = {
      evaluate(fn, arg) {
        return runInNewContext('(' + fn.toString() + ')(arg)', {
          arg, performance: clock, ...pageTimers,
          document: { hidden: false, visibilityState: 'visible', readyState: 'complete',
            hasFocus: () => true, querySelector: () => true },
          window: {}, requestAnimationFrame: callback => frames.push(callback),
        });
      },
    };
    const measure = runInNewContext(source.slice(start, end) + '\nmeasureFrames', {
      performance: clock, ...nodeTimers, assert, console: { log: line => logs.push(line) },
    });
    const result = measure(page, 1200, { phase: 'update' });
    for (const pending of timers) {
      assert.equal([...pending.values()].filter(timer => timer.ms === 250).length, 1);
      if (fired) {
        now = 250;
        for (const [id, timer] of pending) if (timer.ms === 250) { pending.delete(id); timer.fn(); }
      }
    }
    if (!empty) frames.shift()(600);
    frames.shift()(1200);
    if (empty) {
      await assert.rejects(result, /no animation-frame samples/);
      const receipt = JSON.parse(logs[0].slice('TUS_BENCHMARK_EMPTY_FRAME_WINDOW '.length));
      assert.equal(receipt.pageHeartbeatOffsetMs, fired ? 250 : null);
      assert.equal(receipt.nodeHeartbeatOffsetMs, fired ? 250 : null);
    } else {
      await result;
      assert.equal(logs.length, 0);
    }
    assert.ok(timers.every(pending => pending.size === 0), 'all timers are cancelled');
  }
});
