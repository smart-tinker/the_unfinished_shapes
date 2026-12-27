import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { fileDigest, requireDraft, validateManifest } from './release-candidate.mjs';

const repository = 'smart-tinker/the_unfinished_shapes';
const api = 'https://api.github.com/repos/' + repository;
const draft = 499661834;
const version = '0.1.0-rc.44';
const asset = (id, name, size, sha256) => ({ id, name, size, digest: 'sha256:' + sha256 });
export const rc = {
  repository, version, tag: 'v0.1.0-rc44', sourceSha: '202932eccf5a74053d260aa8dcc9b90f4b2bfb44',
  runId: '52125437024', runAttempt: '1', attestation: '87482598',
  files: [
    asset(952851501, 'TheUnfinishedShapes-0.1.0-rc.44-win32-x64.zip', 170451387, '50b20f85c55b525e49778ed0de1ddd80577eb1b52e147353e933761a1be89766'),
    asset(952851500, 'TheUnfinishedShapes-0.1.0-rc.44-Setup-x64.exe', 126358187, 'f3ff1d0541887c05ed771ec49d12926e286b088386d1e305f57dde2ad6e1d98e'),
    asset(952851499, 'candidate-windows.json', 640, 'b5b44d29fd24b581c29478d3c06c598169d3cc8963f61aa26234734d13a42c03')
  ]
};
const hash = file => file.digest.slice(7);
const cached = (dir, file) => path.join(dir, hash(file) + '-' + file.name);
const byName = (a, b) => a.name.localeCompare(b.name);

export function checkDraft(release) {
  requireDraft(release, rc, String(draft));
  assert.deepEqual(release.assets.map(({ id, name, size, digest, state }) => {
    assert.equal(state, 'uploaded');
    return { id, name, size, digest };
  }).sort(byName), [...rc.files].sort(byName));
}

export async function checkFile(location, file) {
  const stat = await lstat(location);
  assert.ok(stat.isFile() && stat.size === file.size && stat.size > 0 && stat.size <= 500_000_000);
  assert.equal(await fileDigest(location), hash(file));
}

async function acquire(dir) {
  assert.ok(process.env.GH_TOKEN);
  await mkdir(dir);
  const get = async (suffix, accept = 'application/vnd.github+json') => {
    const response = await fetch(api + suffix, { redirect: 'manual',
      headers: { accept, authorization: 'Bearer ' + process.env.GH_TOKEN } });
    if (accept === 'application/octet-stream') return response;
    assert.equal(response.status, 200);
    return response.json();
  };
  const tag = await get('/git/ref/tags/' + rc.tag);
  assert.equal(tag.object.type, 'commit');
  assert.equal(tag.object.sha, rc.sourceSha);
  checkDraft(await get('/releases/' + draft));
  for (const file of rc.files) {
    let response = await get('/releases/assets/' + file.id, 'application/octet-stream');
    if (response.status === 302) {
      const url = new URL(response.headers.get('location'));
      assert.ok(url.origin === 'https://release-assets.githubusercontent.com' && !url.username && !url.password);
      response = await fetch(url, { redirect: 'error' });
    }
    assert.equal(response.status, 200);
    let received = 0;
    const location = cached(dir, file);
    await pipeline(response.body, async function* (body) {
      for await (const chunk of body) {
        received += chunk.length;
        assert.ok(received <= file.size);
        yield chunk;
      }
    }, createWriteStream(location, { flags: 'wx' }));
    await checkFile(location, file);
  }
  checkDraft(await get('/releases/' + draft));
}

export function checkManifest(candidate, manifest) {
  validateManifest(manifest, candidate, 'windows');
  assert.equal(manifest.runAttempt, candidate.runAttempt);
  assert.deepEqual([...manifest.files].sort(byName), candidate.files.slice(0, 2).map(file =>
    ({ name: file.name, size: file.size, sha256: hash(file) })).sort(byName));
}

// Only interpret the statement whose exact bundle the packaged verifier accepted.
export function checkEvidence(candidate, file, directory, evidence, bundle) {
  assert.deepEqual(evidence.result, { filePath: cached(directory, file), sha256: hash(file),
    assetName: file.name, size: file.size, sourceSha: candidate.sourceSha });
  assert.equal(evidence.bundleSha256, createHash('sha256').update(JSON.stringify(bundle)).digest('hex'));
  const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64'));
  const invocation = 'https://github.com/' + candidate.repository + '/actions/runs/' + candidate.runId + '/attempts/' + candidate.runAttempt;
  assert.equal(statement.predicate.runDetails.metadata.invocationId, invocation);
  assert.deepEqual(statement.subject.sort(byName), candidate.files.map(f => ({ name: f.name, digest: { sha256: hash(f) } })).sort(byName));
}

async function verifyCandidate(instance, dir, candidate) {
  const response = await fetch(api + '/attestations/' + candidate.files[2].digest, {
    headers: { 'x-github-api-version': '2022-11-28' }, redirect: 'error'
  });
  assert.equal(response.status, 200);
  const matches = (await response.json()).attestations.filter(a =>
    new URL(a.bundle_url).pathname.endsWith('/' + candidate.attestation + '.json.sn'));
  assert.equal(matches.length, 1);
  for (const file of candidate.files.slice(0, 2)) {
    const evidence = await instance.evaluate(async ({ app }, { directory, asset, tag }) => {
      const path = process.getBuiltinModule('path');
      const entry = path.join(app.getAppPath(), 'src', 'update-package.mjs');
      const load = process.getBuiltinModule('module').createRequire(entry);
      const { downloadVerifiedAsset } = load(entry);
      let bundleSha256;
      const result = await downloadVerifiedAsset({ asset, tag, directory,
        onProvenanceDiagnostic(d) {
          if (d.stage === 'verify-result' && d.status === 'verified') bundleSha256 = d.bundleSha256;
        }
      });
      return { result, bundleSha256 };
    }, { directory: dir, asset: file, tag: candidate.tag });
    checkEvidence(candidate, file, dir, evidence, matches[0].bundle);
    console.log('Verified', file.name, file.digest, evidence.result.sourceSha, evidence.bundleSha256);
  }
  console.log('Signed set verified', candidate.files[2].digest, candidate.runId, candidate.runAttempt);
}

async function verify(dir) {
  assert.ok(!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN);
  for (const file of rc.files) await checkFile(cached(dir, file), file);
  const [portable, , manifest] = rc.files;
  checkManifest(rc, JSON.parse(await readFile(cached(dir, manifest), 'utf8')));
  const output = path.join(dir, 'extracted');
  await mkdir(output);
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Expand-Archive -LiteralPath $env:ZIP -DestinationPath $env:DEST -ErrorAction Stop'],
  { env: { ...process.env, ZIP: cached(dir, portable), DEST: output } });
  const root = path.join(output, 'TheUnfinishedShapes-win32-x64');
  const archive = path.join(root, 'resources', 'app.asar');
  const { extractFile } = await import('@electron/asar');
  const json = name => JSON.parse(extractFile(archive, name).toString('utf8'));
  assert.equal(json('package.json').version, rc.version);
  assert.deepEqual(json('build-info.json'), { version: rc.version, sourceSha: rc.sourceSha });
  const { _electron } = await import('playwright-core');
  const profile = path.join(dir, 'profile');
  await mkdir(profile);
  const env = { TUS_DATA_DIR: profile, APPDATA: profile, LOCALAPPDATA: profile, USERPROFILE: profile,
    TEMP: profile, TMP: profile, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH };
  const instance = await _electron.launch({ executablePath: path.join(root, 'TheUnfinishedShapes.exe'),
    env, args: ['--tus-smoke-confirm-quit'], timeout: 45000 });
  try {
    await instance.firstWindow({ timeout: 30000 });
    assert.deepEqual(await instance.evaluate(({ app }) => [app.getAppPath(), app.getVersion(), app.getPath('userData')]),
      [archive, rc.version, profile]);
    console.log('Portable ASAR verified', rc.version, rc.sourceSha);
    await verifyCandidate(instance, dir, rc);
  } finally { await instance.close(); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  assert.equal(process.env.GITHUB_REF, 'refs/heads/release/0.1.0-rc44');
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.equal(process.platform, 'win32');
  const dir = path.join(process.env.RUNNER_TEMP, 'tus-check-rc44');
  if (process.argv[2] === 'acquire') await acquire(dir);
  else {
    assert.equal(process.argv[2], 'verify');
    await verify(dir);
  }
}
