import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const full = () => ({ full: true, windows: true, linux: true, model: true });
const empty = () => ({ full: false, windows: false, linux: false, model: false });

const checkOnlyTests = new Set([
  'test/agent-control-settings.test.mjs',
  'test/agent-control.test.mjs',
  'test/builder-toolset-integrity.test.mjs',
  'test/cpu-evidence.test.mjs',
  'test/gpu-smoke.test.mjs',
  'test/landmarks.test.mjs',
  'test/settings-layout.test.mjs',
  'test/settings.test.mjs'
]);

const pathScopes = new Map([
  ['src/codex-discovery.mjs', ['windows', 'model']],
  ['src/codex.mjs', ['windows', 'model']],
  ['src/game-tools.mjs', ['windows', 'model']],
  ['src/index.html', ['windows', 'linux']],
  ['src/main.mjs', ['windows', 'linux', 'model']],
  ['src/movement.mjs', ['windows', 'linux', 'model']],
  ['src/placement.mjs', ['windows', 'linux', 'model']],
  ['src/preload.cjs', ['windows', 'linux', 'model']],
  ['src/quit-guard.mjs', ['windows']],
  ['src/renderer.mjs', ['windows', 'linux']],
  ['src/server.mjs', ['windows', 'linux', 'model']],
  ['src/settings.mjs', ['windows']],
  ['src/style.css', ['windows', 'linux']],
  ['src/update-package.mjs', ['windows']],
  ['src/update-release.mjs', ['windows']],
  ['src/world.mjs', ['windows', 'linux', 'model']],
  ['scripts/shared-world-smoke.mjs', ['linux']],
  ['scripts/shared-world-trace.mjs', ['linux']],
  ['scripts/performance-benchmark.mjs', ['linux']],
  ['scripts/verify-packaged-dependencies.mjs', ['windows', 'linux']],
  ['scripts/windows-installer-smoke.mjs', ['windows']],
  ['scripts/windows-nsis-wizard.ps1', ['windows']],
  ['scripts/windows-quit-prompt.ps1', ['windows']],
  ['scripts/windows-uia-child-reader.ps1', ['windows']],
  ['scripts/windows-uia-type-assembly.ps1', ['windows']],
  ['scripts/windows-uninstall.mjs', ['windows']],
  ['scripts/windows-updater-scenarios.mjs', ['windows']],
  ['scripts/updater-cleanup.mjs', ['windows']],
  ['scripts/updater-release-smoke.mjs', ['windows']],
  ['scripts/updater-smoke-diagnostics.mjs', ['windows']],
  ['tools/local-model-e2e.mjs', ['model']],
  ['test/windows-uia-bounded-reader.ps1', ['windows']],
  ['test/windows-uia-phase-receipts.ps1', ['windows']],
  ['test/windows-uia-production-payload.ps1', ['windows']],
  ['test/windows-uia-prompt-probe.ps1', ['windows']],
  ['test/windows-uia-wait-control.ps1', ['windows']],
  ['test/update-fetch.test.mjs', ['windows']],
  ['test/update-package.test.mjs', ['windows']],
  ['test/update-release.test.mjs', ['windows']],
  ['test/update-settings.test.mjs', ['windows']],
  ['test/update-startup-handler.test.mjs', ['windows']],
  ['test/update-startup.test.mjs', ['windows']],
  ['test/updater-cleanup.test.mjs', ['windows']],
  ['test/updater-smoke-diagnostics.test.mjs', ['windows']],
  ['test/updater-source-launch.test.mjs', ['windows']],
  ['test/verify-packaged-dependencies.test.mjs', ['windows', 'linux']],
  ['test/windows-installer-smoke.test.mjs', ['windows']],
  ['test/windows-quit-smoke.test.mjs', ['windows']],
  ['test/windows-updater-scenarios.test.mjs', ['windows']],
  ['test/windows-uninstall.test.mjs', ['windows']],
  ['test/windows-zip-write-batcher.test.mjs', ['windows']],
  ['test/multiplayer-acceptance.test.mjs', ['linux', 'model']],
  ['test/performance-benchmark.test.mjs', ['linux']],
  ['test/placement.test.mjs', ['windows', 'linux', 'model']],
  ['test/renderer-construction.test.mjs', ['windows', 'linux']],
  ['test/renderer-position-sync.test.mjs', ['windows', 'linux']],
  ['test/server-smoke-process.test.mjs', ['linux']],
  ['test/server.test.mjs', ['windows', 'linux', 'model']],
  ['test/shared-world-hud-gate.test.mjs', ['linux']],
  ['test/shared-world-trace.test.mjs', ['linux']],
  ['test/world-request-handler.test.mjs', ['linux', 'model']],
  ['test/world.test.mjs', ['windows', 'linux', 'model']],
  ['test/build-acceptance.test.mjs', ['model']],
  ['test/codex-discovery.test.mjs', ['model']],
  ['test/codex-reconnect-guard.test.mjs', ['model']],
  ['test/codex.test.mjs', ['model']],
  ['test/game-tools.test.mjs', ['model']],
  ['test/model-diagnostics.test.mjs', ['model']],
  ['test/model-turn-snapshot.test.mjs', ['model']]
]);

function isFullPath(path) {
  return path === 'package.json' ||
    path === 'package-lock.json' ||
    path === 'docs/CI.md' ||
    path === 'scripts/ci-change-scope.mjs' ||
    path === 'scripts/write-build-info.mjs' ||
    path === 'scripts/verify-release-tag.mjs' ||
    path === 'test/ci-change-scope.test.mjs' ||
    path === 'test/release-trigger.test.mjs' ||
    path === 'test/release-candidate.test.mjs' ||
    path === 'test/build-info.test.mjs' ||
    path === 'test/github-safeguards.test.mjs' ||
    path === 'test/windows-updater-workflow.test.mjs' ||
    path.startsWith('.github/workflows/') ||
    path.startsWith('build/') ||
    path.startsWith('release/') ||
    path.startsWith('scripts/package-') ||
    path.startsWith('scripts/release-');
}

function routePath(path) {
  if (checkOnlyTests.has(path)) return empty();
  const jobs = pathScopes.get(path);
  if (!jobs) return null;
  const scope = empty();
  for (const job of jobs) scope[job] = true;
  return scope;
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
  if (!baseRef || !headRef || baseRef === 'main' ||
      headRef.startsWith('integration/') || headRef.startsWith('release/')) return full();
  if (!baseRef.startsWith('release/')) return full();
  if (!complete || !Array.isArray(entries) || entries.length === 0) return full();

  const result = empty();
  for (const entry of entries) {
    if (!entry || entry.status !== 'M' ||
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
    if (!context.baseRef || !context.headRef || context.baseRef === 'main' ||
        context.headRef.startsWith('integration/') || context.headRef.startsWith('release/')) return full();
    if (!context.baseRef.startsWith('release/')) return full();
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
