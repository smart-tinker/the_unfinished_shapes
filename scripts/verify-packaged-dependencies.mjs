import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractFile, listPackage } from '@electron/asar';

export const normalizeArchivePath = (entry) => {
  const raw = String(entry).replace(/\\/g, '/');
  const relative = raw.startsWith('/') ? raw.slice(1) : raw;
  const parts = relative.split('/');
  if (!relative || relative.startsWith('/') || /^[a-z]:/i.test(relative)
      || parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('Unsafe ASAR entry path');
  }
  const normalized = path.posix.normalize(relative);
  if (normalized === '.' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    throw new Error('Unsafe ASAR entry path');
  }
  return normalized;
};
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const pinned = { tar: '8.1.7', minimatch: '11.0.12' };
const status = {
  container: 'missing',
  lock: 'unknown',
  scan: 'unknown',
  tar: 'unknown',
  minimatch: 'unknown',
  tar7: 'unknown',
  esm: 'unknown',
};
const supplementalPackages = ['glob', 'cross-spawn'].map((name) => ({
  name,
  manifests: 'unknown',
  lock: 'unknown',
}));
const archivePath = process.argv[2] ? path.resolve(process.argv[2]) : '';
const rootTarPath = 'node_modules/tar/package.json';
let rootTarManifest;
let tarRootSeen = false;
let tar7Count = 0;

const readManifest = (archive, entry) => JSON.parse(
  extractFile(archive, path.join(...entry.split('/'))).toString('utf8'),
);

if (isMain && archivePath && existsSync(archivePath)) {
  status.container = 'present';
  try {
    const packageLock = JSON.parse(readFileSync(path.resolve('package-lock.json'), 'utf8'));
    const lockedPackages = packageLock?.packages;
    if (!lockedPackages || typeof lockedPackages !== 'object' || Array.isArray(lockedPackages)) {
      status.lock = 'invalid';
      throw new Error();
    }
    status.lock = 'valid';

    const listed = listPackage(archivePath, { isPack: false });
    if (!Array.isArray(listed) || listed.some((entry) => typeof entry !== 'string')) {
      throw new Error();
    }
    const archiveFiles = new Set(listed.map(normalizeArchivePath));
    status.scan = 'complete';

    for (const name of ['tar', 'minimatch']) {
      const rootPath = 'node_modules/' + name + '/package.json';
      const manifestPaths = [...archiveFiles].filter((entry) =>
        entry === rootPath || entry.endsWith('/node_modules/' + name + '/package.json'),
      );
      const rootSeen = manifestPaths.includes(rootPath);
      status[name] = rootSeen ? 'match' : 'missing';

      for (const entry of manifestPaths) {
        const packagePath = entry.slice(0, -'/package.json'.length);
        const lockedVersion = lockedPackages[packagePath]?.version;
        const manifest = readManifest(archivePath, entry);
        const actualVersion = manifest?.version;
        const matchesLock = typeof lockedVersion === 'string' && actualVersion === lockedVersion;
        const matchesPin = name === 'minimatch'
          ? actualVersion === pinned.minimatch
          : entry !== rootPath || actualVersion === pinned.tar;

        if (manifest?.name !== name || typeof actualVersion !== 'string' || !matchesLock || !matchesPin) {
          status[name] = 'mismatch';
        }
        if (name === 'tar') {
          if (entry === rootTarPath) {
            rootTarManifest = manifest;
            tarRootSeen = true;
          }
          if (typeof actualVersion === 'string' && actualVersion.startsWith('7.')) tar7Count++;
        }
      }
    }

    status.tar7 = tarRootSeen ? (tar7Count === 0 ? 'zero' : 'nonzero') : 'unknown';

    const esmEntry = rootTarManifest?.exports?.['.']?.import?.default;
    if (typeof esmEntry === 'string' && esmEntry.startsWith('./') && !esmEntry.includes('\\')) {
      const relativeEntry = path.posix.normalize(esmEntry.slice(2));
      if (relativeEntry !== '.' && relativeEntry !== '..'
          && !relativeEntry.startsWith('../') && !path.posix.isAbsolute(relativeEntry)) {
        try {
          extractFile(archivePath, path.join(...('node_modules/tar/' + relativeEntry).split('/')));
          status.esm = 'present';
        } catch {
          status.esm = 'missing';
        }
      } else {
        status.esm = 'missing';
      }
    } else {
      status.esm = 'missing';
    }

    for (const item of supplementalPackages) {
      try {
        const rootPath = 'node_modules/' + item.name + '/package.json';
        const manifestPaths = [...archiveFiles].filter((entry) =>
          entry === rootPath || entry.endsWith('/node_modules/' + item.name + '/package.json'),
        );
        item.manifests = manifestPaths.length === 0 ? 'absent' : String(manifestPaths.length);
        if (manifestPaths.length === 0) {
          item.lock = 'not-applicable';
          continue;
        }

        let mismatch = false;
        let unreadable = false;
        for (const entry of manifestPaths) {
          try {
            const packagePath = entry.slice(0, -'/package.json'.length);
            const lockedVersion = lockedPackages[packagePath]?.version;
            const manifest = readManifest(archivePath, entry);
            if (manifest?.name !== item.name || typeof lockedVersion !== 'string'
                || typeof manifest.version !== 'string' || manifest.version !== lockedVersion) {
              mismatch = true;
            }
          } catch {
            unreadable = true;
          }
        }
        item.lock = mismatch ? 'mismatch' : unreadable ? 'unknown' : 'match';
      } catch {
        item.manifests = 'unknown';
        item.lock = 'unknown';
      }
    }
  } catch {
    if (status.lock === 'unknown') status.lock = 'invalid';
    status.scan = 'unknown';
  }
}

const passed = status.container === 'present'
  && status.lock === 'valid'
  && status.scan === 'complete'
  && status.tar === 'match'
  && status.minimatch === 'match'
  && status.tar7 === 'zero'
  && status.esm === 'present';
if (isMain) {
  console.log([
    'TUS_PACKAGED_DEPENDENCIES',
    'container=' + status.container,
    'lock=' + status.lock,
    'scan=' + status.scan,
    'tar=' + status.tar,
    'minimatch=' + status.minimatch,
    'tar7=' + status.tar7,
    'esm=' + status.esm,
  ].join(' '));
  for (const item of supplementalPackages) {
    console.log('TUS_PACKAGED_DEPENDENCY_OBSERVATION package=' + item.name
      + ' manifests=' + item.manifests + ' lock=' + item.lock);
  }
  if (!passed) process.exitCode = 1;
}
