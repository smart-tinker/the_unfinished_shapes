import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { checkDraft, checkFile, checkManifest, checkEvidence, rc } from '../scripts/verify-rc44.mjs';

test('manual verification cannot enter staging, including on failure', async () => {
  const stage = (await readFile(new URL('../.github/workflows/stage-release.yml', import.meta.url), 'utf8')).replaceAll('\r', '');
  const verifier = stage.split('  verify-portable:\n')[1].split(/^  [\w-]+:\n/m)[0];
  assert.match(verifier, /^    permissions:\n      contents: read\n    steps:$/m);
  assert.doesNotMatch(verifier, /\bwrite\b/);
  const gate = job => stage.split('  ' + job + ':\n')[1].match(/^    if: (.+)$/m)[1];
  const github = { repository: rc.repository, event_name: 'workflow_dispatch',
    ref: 'refs/heads/release/0.1.0-rc44', event: { repository: { private: false }, inputs: {} } };
  const allowed = job => runInNewContext(gate(job), { github, startsWith: (s, prefix) => s.startsWith(prefix) });
  for (const [operation, normal, verify] of [[undefined,true,false], ['stage',true,false],
    ['verify-rc44',false,true], ['unknown',false,false]]) {
    github.event.inputs.operation = operation;
    assert.equal(allowed('preflight'), normal);
    assert.equal(allowed('verify-portable'), verify);
  }
  github.event.inputs.operation = 'verify-rc44';
  github.ref = 'refs/heads/main';
  assert.equal(allowed('verify-portable'), false);
  assert.match(stage, /create-draft:\n    needs: preflight\n    runs-on:/);
  assert.match(stage, /windows:\n    needs: \[preflight, create-draft\]\n    runs-on:/);
  assert.match(stage, /model:\n    needs: create-draft/);
  assert.doesNotMatch(stage, /always\(|failure\(/);
});

test('refuse a replaced, partial or published draft and changed manifest', () => {
  const draft = { id: 499661834, draft: true, prerelease: true, tag_name: rc.tag, target_commitish: rc.sourceSha,
    assets: rc.files.map(file => ({ ...file, state: 'uploaded' })) };
  checkDraft(draft);
  for (const change of [{ id: 1 }, { draft: false }, { tag_name: 'v0.1.0' }, { target_commitish: 'a'.repeat(40) },
    { assets: draft.assets.slice(0, 2) }]) assert.throws(() => checkDraft({ ...draft, ...change }));
  for (const change of [{ id: 1 }, { digest: 'sha256:' + 'a'.repeat(64) }, { size: 500000001 }, { state: 'new' }]) {
    const altered = structuredClone(draft);
    Object.assign(altered.assets[0], change);
    assert.throws(() => checkDraft(altered));
  }
  const manifest = { ...rc, schema: 1, platform: 'windows',
    files: rc.files.slice(0, 2).map(f => ({ name: f.name, size: f.size, sha256: f.digest.slice(7) })) };
  checkManifest(rc, manifest);
  assert.throws(() => checkManifest(rc, { ...manifest, runAttempt: '2' }));
  manifest.files[0].sha256 = 'a'.repeat(64);
  assert.throws(() => checkManifest(rc, manifest));
});

const sha = value => createHash('sha256').update(value).digest('hex');
test('same-size changes and truncated cache entries fail before launch', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tus-verify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const name = path.join(dir, 'entry'), file = { size: 3, digest: 'sha256:' + sha('abc') };
  await writeFile(name, 'abc');
  await checkFile(name, file);
  for (const value of ['abd', 'a']) {
    await writeFile(name, value);
    await assert.rejects(checkFile(name, file));
  }
});

test('require the packaged result for this exact bundle, SHA, invocation and three subjects', () => {
  const invocationId = 'https://github.com/' + rc.repository + '/actions/runs/52125437024/attempts/1';
  const subject = rc.files.map(f => ({ name: f.name, digest: { sha256: f.digest.slice(7) } }));
  const file = rc.files[0], digest = file.digest.slice(7);
  const result = { filePath: path.join('cache', digest + '-' + file.name), assetName: file.name,
    size: file.size, sha256: digest, sourceSha: rc.sourceSha };
  const verify = (subjects, invocation, change = {}) => {
    const statement = { subject: subjects, predicate: { runDetails: { metadata: { invocationId: invocation } } } };
    const bundle = { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString('base64') } };
    checkEvidence(rc, file, 'cache', { result, bundleSha256: sha(JSON.stringify(bundle)), ...change }, bundle);
  };
  verify(subject, invocationId);
  assert.throws(() => verify(subject, invocationId, { result: { ...result, sourceSha: 'a'.repeat(40) } }));
  assert.throws(() => verify(subject, invocationId, { bundleSha256: 'a'.repeat(64) }));
  assert.throws(() => verify(subject, invocationId.slice(0, -1) + '2'));
  assert.throws(() => verify(subject.slice(0, 2), invocationId));
  assert.throws(() => verify([...subject, subject[0]], invocationId));
  subject[2].digest.sha256 = 'a'.repeat(64);
  assert.throws(() => verify(subject, invocationId));
});
