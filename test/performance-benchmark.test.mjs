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
test('empty update-frame windows pair one bounded midpoint pulse per event loop and still reject missing RAF samples', async () => {
  const source = await readFile(new URL('../scripts/performance-benchmark.mjs', import.meta.url), 'utf8');
  const measure = source.split('async function measureFrames(')[1]?.split('\nasync function waitForRevision')[0] ?? '';
  assert.ok(measure.length > 0, 'measureFrames source must be present');
  assert.match(measure, /context\.objects===100&&context\.clients===2&&context\.measuredClient==='alice'&&context\.phase==='update'&&durationMs===1200/);
  assert.match(measure, /JSON\.stringify\(\{\.\.\.context,durationMs,\.\.\.result\.diagnostic/);
  assert.match(source, /phase:'update',iteration:i\+1/);
  assert.match(measure, /nodePulseTimer=capturePulse\?setTimeout\([\s\S]*?durationMs\/2\):null/);
  assert.match(measure, /pulseTimer=setTimeout\([\s\S]*?durationMs\/2\)/);
  assert.match(measure, /pagePulseOffsetMs/);
  assert.match(measure, /nodePulseOffsetMs/);
  assert.equal((measure.match(/setInterval\(/g) ?? []).length, 0, 'the diagnostic must not add a recurring interval');
  assert.equal((measure.match(/Math\.min\(120000,Math\.max\(0,/g) ?? []).length, 2, 'both offsets must stay bounded');
  assert.match(measure, /if \(!result\.samples\.length\)\s*\{[\s\S]*?assert\.fail\('the packaged renderer produced no animation-frame samples/);
  assert.match(measure, /finally\s*\{\s*if\(nodePulseTimer\)clearTimeout\(nodePulseTimer\);/);
});
