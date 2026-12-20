import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const full = () => ({ full: true, windows: true, linux: true, model: true });
const empty = () => ({ full: false, windows: false, linux: false, model: false });

function isFullPath(path) {
  return path === 'package.json' ||
    path === 'package-lock.json' ||
    path === 'docs/CI.md' ||
    path === 'scripts/ci-change-scope.mjs' ||
    path.startsWith('.github/workflows/') ||
    path.startsWith('build/') ||
    path.startsWith('release/') ||
    path.startsWith('scripts/package-') ||
    path.startsWith('scripts/release-') ||
    path === 'scripts/verify-release-tag.mjs' ||
    path === 'test/release-trigger.test.mjs' ||
    path === 'test/release-candidate.test.mjs' ||
    path === 'test/github-safeguards.test.mjs' ||
    path === 'test/windows-updater-workflow.test.mjs' ||
    path === 'test/ci-change-scope.test.mjs';
}

function routePath(path) {
  const result = empty();
  if (path.startsWith('src/')) {
    result.windows = true;
    result.linux = true;
    result.model = /^(src\/(codex-discovery|codex|game-tools|main|movement|placement|preload|server|world)\.(mjs|cjs))$/.test(path);
    return result;
  }
  if (path.startsWith('tools/')) {
    result.model = true;
    return result;
  }
  if (path === 'scripts/shared-world-smoke.mjs' ||
      path === 'scripts/shared-world-trace.mjs' ||
      path === 'scripts/performance-benchmark.mjs') {
    result.linux = true;
    return result;
  }
  if (path === 'scripts/verify-packaged-dependencies.mjs') {
    result.windows = true;
    result.linux = true;
    return result;
  }
  if (/^scripts\/(windows-|windows-installer-smoke\.mjs$|updater-release-smoke\.mjs$|updater-cleanup\.mjs$|updater-smoke-diagnostics\.mjs$)/.test(path)) {
    result.windows = true;
    return result;
  }
  if (path.startsWith('test/') && path.endsWith('.test.mjs')) {
    if (/^test\/(windows-|update-|updater-)/.test(path)) result.windows = true;
    if (path === 'test/verify-packaged-dependencies.test.mjs') {
      result.windows = true;
      result.linux = true;
    }
    if (/^test\/(multiplayer-|shared-world-|performance-benchmark|server\.test|world\.test|world-request-handler|renderer-position-sync)/.test(path)) {
      result.linux = true;
    }
    if (/^test\/(build-acceptance|codex|game-tools|model-|multiplayer-|server\.test|world\.test)/.test(path)) {
      result.model = true;
    }
    if (/^test\/renderer-/.test(path)) {
      result.windows = true;
      result.linux = true;
    }
    return result;
  }
  if (/^test\/(windows-uia-|windows-)/.test(path) || path.startsWith('test/windows-')) {
    result.windows = true;
    return result;
  }
  return null;
}

export function parseNameStatus(raw) {
  if (typeof raw !== 'string') return { complete: false, entries: [] };
  if (raw === '') return { complete: true, entries: [] };
  if (!raw.endsWith('\0')) return { complete: false, entries: [] };
  const fields = raw.slice(0, -1).split('\0');
  const entries = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) return { complete: false, entries: [] };
    if (status[0] === 'R' || status[0] === 'C') {
      const previousPath = fields[index++];
      const path = fields[index++];
      if (!previousPath || !path) return { complete: false, entries: [] };
      entries.push({ status, path, previousPath });
    } else {
      const path = fields[index++];
      if (!path) return { complete: false, entries: [] };
      entries.push({ status, path });
    }
  }
  return { complete: true, entries };
}

export function classifyCiScope({ eventName, baseRef = '', headRef = '', entries, complete = true }) {
  if (eventName === 'workflow_dispatch') return full();
  if (eventName !== 'pull_request') return full();
  if (baseRef === 'main' || baseRef.startsWith('release/') ||
      headRef.startsWith('integration/') || headRef.startsWith('release/')) return full();
  if (!complete || !Array.isArray(entries) || entries.length === 0) return full();

  const result = empty();
  for (const entry of entries) {
    if (!entry || (entry.status !== 'A' && entry.status !== 'M') ||
        typeof entry.path !== 'string' || entry.path.length === 0) return full();
    const path = entry.path;
    if (isFullPath(path)) return full();
    const routed = routePath(path);
    if (!routed) return full();
    result.windows ||= routed.windows;
    result.linux ||= routed.linux;
    result.model ||= routed.model;
  }
  return result;
}

function readPullRequestEvent() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  return {
    eventName: process.env.GITHUB_EVENT_NAME,
    baseRef: event.pull_request?.base?.ref || '',
    headRef: event.pull_request?.head?.ref || '',
    baseSha: event.pull_request?.base?.sha || '',
    headSha: process.env.GITHUB_SHA || ''
  };
}

function readScope() {
  try {
    const context = readPullRequestEvent();
    if (context.eventName !== 'pull_request') return full();
    if (context.baseRef === 'main' || context.baseRef.startsWith('release/') ||
        context.headRef.startsWith('integration/') || context.headRef.startsWith('release/')) return full();
    if (!/^[a-f0-9]{40}$/.test(context.baseSha) ||
        !/^[a-f0-9]{40}$/.test(context.headSha)) return full();
    execFileSync('git', ['fetch', '--no-tags', 'origin', context.baseSha], { stdio: 'ignore' });
    const diff = execFileSync('git', [
      'diff', '--no-ext-diff', '--no-renames', '--name-status', '-z',
      context.baseSha, context.headSha
    ], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
    const parsed = parseNameStatus(diff);
    return classifyCiScope({
      eventName: context.eventName,
      baseRef: context.baseRef,
      headRef: context.headRef,
      entries: parsed.entries,
      complete: parsed.complete
    });
  } catch {
    return full();
  }
}

function writeOutputs(scope) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) throw new Error('GITHUB_OUTPUT is required');
  appendFileSync(outputPath,
    'full=' + String(scope.full) + '\n' +
    'windows=' + String(scope.windows) + '\n' +
    'linux=' + String(scope.linux) + '\n' +
    'model=' + String(scope.model) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) writeOutputs(readScope());
