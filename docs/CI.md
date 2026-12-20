# CI acceptance contract

CI tests the current commit and its own build. It never imports a PASS from another run or compares gameplay with historical releases.

## Validate: PRs and manual dispatch

Validate has no `push` trigger. Only ordinary pull requests into `release/**` with a complete, known diff can use scoped platform checks. Pull requests into `main` or any other base, pull requests from `integration/**` or `release/**`, and workflow dispatch run the full set. Every pull request also runs the Linux syntax/unit/protocol/server check.

| Event or PR scope | Validate jobs |
| --- | --- |
| PR into `main` or any non-release base, or PR from `integration/**` / `release/**` | Full set: Linux check, Linux model, Linux packaged two-client/shared-world and performance, Windows Setup/portable and native acceptance |
| Ordinary PR into `release/**` with a complete, known diff | Linux check plus affected Windows, Linux internal, and/or model job |
| PR changing package/version/build/release/workflow policy | Full set |
| Empty/incomplete diff, deletion/rename, or any unknown path | Full set |
| `workflow_dispatch` | Full set |

The path classifier runs inside the Linux `test` job and adds no runner, action, token permission, cache, or artifact. Only explicit known file paths enter a subset: shared client files select Windows and Linux internal checks; selected agent/model files select the CPU model; listed UIA/updater files select Windows; listed shared-world/performance files select Linux. Package, version, workflow, release and classifier changes select all jobs. New or unlisted test/source files, deletions and renames, empty or incomplete diffs, malformed status data, and any other unknown path select all jobs rather than silently skipping checks.

```mermaid
flowchart TD
  PR[Pull request / manual Validate] --> Fast[Linux: syntax, unit, protocol, server tests + scope classification]
  Fast -->|full or Windows affected| Win[Windows: Setup + portable + native acceptance]
  Fast -->|full or world/perf affected| Linux[Linux: packaged ASAR + two clients / separate server + performance]
  Fast -->|full or model affected| Model[Linux CPU: real model + Codex app-server + world server]
```

Linux packaging remains a fixture for the two-client/shared-world and performance checks. Its ASAR dependency verification stays in place. The standalone Linux packaged-client lifecycle and Linux updater are removed from Validate. The macOS-native Validate job is removed; macOS application code remains in the repository.

The Windows job continues to build the x64 portable package and Setup installer, verify their packaged dependencies, run installer/portable persistence checks, and exercise the Windows updater. The separate Security workflow remains unchanged for pull requests, pushes to `main` and `release/**`, and its scheduled scan. Security is not invoked by Validate's manual dispatch.

A runner is temporary. The complete Validate path uses four allocations: Linux `test`, Linux two-client/performance, Linux CPU model, and Windows. The latter three wait for the baseline test. No job uses larger runners, Actions artifact storage or cache. See the separate release-staging note below before treating Validate as the release asset matrix.

## Release staging: separate workflow, unchanged here

```mermaid
flowchart TD
  Pre[Linux: fast checks + exact tag/source preflight] --> Draft[Linux: create empty draft]
  Draft --> L[Linux: build archive, extract, test, upload]
  Draft --> W[Windows: build installer + archive, test, upload]
  Draft --> M[macOS: build archive, extract, test, upload]
  Draft --> AI[Linux CPU: genuine model acceptance]
  L --> Ready[Whole staging run succeeds]
  W --> Ready
  M --> Ready
  AI --> Ready
  Ready --> Publish[Separate manual Linux job: verify and publish same files]
```

Stage and publication are separate from Validate and are unchanged by the Windows-only Validate matrix. At this SHA Stage still builds Windows, macOS and Linux archives plus CPU-model acceptance; the candidate asset set must be narrowed by its owner before a Windows-only RC can be staged. Three package jobs and the model job may run concurrently: four runners at peak, seven allocations including publication. Model failure blocks publication even if packages have already reached the draft. Package jobs freeze the final archives before testing, then upload only after their checks pass. Publication verifies this candidate's manifests, hashes, source, tag and successful staging attempt and does not rebuild.

Ordinary PR jobs are read-only. Draft creation, the entire trusted platform build/test/upload jobs and publication have repository contents write permission. No release operation runs on a PR. See [CONTRIBUTING](../CONTRIBUTING.md) for partial-draft handling.

## Test-first changes and failure classification

1. Describe an observable player/server outcome and add its test.
2. For missing or broken behavior, observe that test fail for that behavior in GitHub Actions before changing production code.
3. Fix the smallest production cause, then require the complete suite to pass.
4. Existing supported behavior can pass a newly added regression test immediately. Do not invent a failure or claim a red-green cycle that did not happen.
5. Download failures, syntax errors in tests and incorrect test selectors are not evidence of a product defect. Fix the setup/test or resolve infrastructure before claiming acceptance.

All checks run on GitHub. Current unit tests and a source two-client scenario have passed during development of this contract. Final packaged and model acceptance must be established by the final candidate's own run; those development results do not accept RC3.

## Cost and limits

Only standard ubuntu-24.04, windows-latest and macos-15 runners in this public repository are used. No larger runners, Actions artifact uploads, Actions cache or paid model API calls. The model runs locally on the Linux runner. Job timeouts bound execution; newer PR commits cancel obsolete validation runs. Official model/runtime downloads have bounded retries and SHA-256 checks; persistent failures stop the job.

GitHub documents standard hosted runners for public repositories as free: https://docs.github.com/en/billing/concepts/product-billing/github-actions . Reassess billing before changing repository visibility, runner labels, storage or model providers.

Linux and Windows smoke select SwiftShader explicitly for CI; this does not validate native hardware drivers or fix automatic renderer selection. Normal application startup is unchanged. Windows is unsigned and macOS is ad-hoc signed, Apple Silicon only, without notarization. Real desktop interaction, hardware GPU compatibility and large player counts remain outside automated acceptance.
