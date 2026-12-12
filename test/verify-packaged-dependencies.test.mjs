import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { normalizeArchivePath } from '../scripts/verify-packaged-dependencies.mjs';

const require = createRequire(import.meta.url);
const { Targets } = require('@tufjs/models');
const { FileMatcher } = require('app-builder-lib/out/fileMatcher.js');
const { createPackage } = await import('@electron/asar');
const verifierPath = fileURLToPath(new URL('../scripts/verify-packaged-dependencies.mjs', import.meta.url));

test('ASAR paths accept one archive root and reject traversal before normalization', () => {
  assert.equal(normalizeArchivePath('/node_modules/tar/package.json'), 'node_modules/tar/package.json');
  assert.equal(normalizeArchivePath('node_modules\\tar\\package.json'), 'node_modules/tar/package.json');
  assert.throws(() => normalizeArchivePath('/node_modules/../outside.json'), /Unsafe ASAR entry path/);
  assert.throws(() => normalizeArchivePath('/node_modules\\..\\outside.json'), /Unsafe ASAR entry path/);
});

test('the locked TUF model matches, misses, and rejects a delegated path at the wrong depth', () => {
  const targets = Targets.fromJSON({
    _type: 'targets',
    spec_version: '1.0.31',
    version: 1,
    expires: '2030-01-01T00:00:00Z',
    targets: {},
    delegations: {
      keys: {},
      roles: [{
        name: 'metadata',
        keyids: ['key'],
        threshold: 1,
        terminating: false,
        paths: ['metadata/*.json'],
      }],
    },
  });

  const role = targets.delegations.roles.metadata;
  assert.equal(role.isDelegatedPath('metadata/root.json'), true);
  assert.equal(role.isDelegatedPath('metadata/root.txt'), false);
  assert.equal(role.isDelegatedPath('metadata/nested/root.json'), false);
});

test('the locked electron-builder FileMatcher applies included and excluded patterns', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tus-file-matcher-'));
  try {
    const included = path.join(directory, 'included.json');
    const excluded = path.join(directory, 'private.private.json');
    const other = path.join(directory, 'ignored.txt');
    await Promise.all([
      writeFile(included, '{}'),
      writeFile(excluded, '{}'),
      writeFile(other, 'ignored'),
    ]);

    const matcher = new FileMatcher(directory, directory, (pattern) => pattern, [
      '**/*.json',
      '!**/*.private.json',
    ]);
    const filter = matcher.createFilter();
    assert.equal(filter(included, await stat(included)), true);
    assert.equal(filter(excluded, await stat(excluded)), false);
    assert.equal(filter(other, await stat(other)), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function runAsarFixture({
  nestedTarVersion = '8.1.7',
  nestedMinimatchVersion = '11.0.12',
  nestedMinimatchLockVersion = '11.0.12',
  omitRootMinimatch = false,
  omitRootTar = false,
  omitRootTarEsmEntry = false,
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tus-asar-dependencies-'));
  const appDirectory = path.join(directory, 'app');
  const archive = path.join(directory, 'app.asar');
  try {
    await mkdir(appDirectory, { recursive: true });
    await writeFile(path.join(appDirectory, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
    const packages = { '': { name: 'fixture', version: '1.0.0' } };

    const addPackage = async (name, packagePath, version, lockVersion = version) => {
      const packageDirectory = path.join(appDirectory, ...packagePath.split('/'));
      await mkdir(packageDirectory, { recursive: true });
      const manifest = { name, version };
      if (name === 'tar' && packagePath === 'node_modules/tar') {
        manifest.exports = { '.': { import: { default: './index.js' } } };
        if (!omitRootTarEsmEntry) await writeFile(path.join(packageDirectory, 'index.js'), 'export {};');
      }
      await writeFile(path.join(packageDirectory, 'package.json'), JSON.stringify(manifest));
      packages[packagePath] = { version: lockVersion };
    };

    if (!omitRootTar) await addPackage('tar', 'node_modules/tar', '8.1.7');
    if (!omitRootMinimatch) {
      await addPackage('minimatch', 'node_modules/minimatch', '11.0.12');
    }
    await addPackage('tar', 'node_modules/fixture/node_modules/tar', nestedTarVersion);
    await addPackage(
      'minimatch',
      'node_modules/fixture/node_modules/minimatch',
      nestedMinimatchVersion,
      nestedMinimatchLockVersion,
    );

    await writeFile(path.join(directory, 'package-lock.json'), JSON.stringify({ packages }));
    await createPackage(appDirectory, archive);
    const result = spawnSync(process.execPath, [verifierPath, archive], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 1024 * 1024,
    });
    if (result.error) throw result.error;
    return { directory, result };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

test('the ASAR verifier accepts locked packages and fails closed on dependency drift or missing files', async () => {
  const cases = [
    { options: {}, exit: 0, output: 'tar=match minimatch=match tar7=zero esm=present' },
    {
      options: { nestedMinimatchVersion: '10.2.5' },
      exit: 1,
      output: 'minimatch=mismatch',
    },
    {
      options: { nestedMinimatchLockVersion: '10.2.5' },
      exit: 1,
      output: 'minimatch=mismatch',
    },
    {
      options: { nestedTarVersion: '7.5.22' },
      exit: 1,
      output: 'tar7=nonzero',
    },
    {
      options: { omitRootMinimatch: true },
      exit: 1,
      output: 'minimatch=missing',
    },
    {
      options: { omitRootTar: true },
      exit: 1,
      output: 'tar=missing minimatch=match tar7=unknown esm=missing',
    },
    {
      options: { omitRootTarEsmEntry: true },
      exit: 1,
      output: 'tar=match minimatch=match tar7=zero esm=missing',
    },
  ];

  for (const item of cases) {
    const fixture = await runAsarFixture(item.options);
    try {
      assert.equal(fixture.result.status, item.exit, fixture.result.stdout + fixture.result.stderr);
      assert.ok(fixture.result.stdout.includes(item.output), fixture.result.stdout + fixture.result.stderr);
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  }
});
