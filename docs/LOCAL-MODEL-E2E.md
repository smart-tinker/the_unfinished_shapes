# Real local CPU-model acceptance

## Historical result and current evidence boundary

[Run 42403913082](https://github.com/smart-tinker/the_unfinished_shapes/actions/runs/42403913082), commit `198063e5f085622fbe81aa165ce1bb6a0d015a4d`, passed the earlier acceptance contract in 236,495 ms: the real model called `world_build` once and the server persisted the requested block. That run predates the preview-only construction contract and the current native Goal/restart flow. It is historical evidence and does not establish acceptance for the current RC implementation.

Reported Actions billable Ubuntu time was 0 ms and wall time was 277,000 ms for that run. These are one-run measurements, not a promise about later runs. The hosted test uses a standard public runner, no paid model API, Actions cache or artifact-upload storage.

## What the current check proves

The current `tools/local-model-e2e.mjs` uses the production `CodexBridge`, real Codex app-server and a local Responses API model server in an isolated temporary fixture. No existing user conversation, profile or world is opened or copied.

1. A real first turn calls `world_state` and makes one complete `world_preview` proposal for the supplied block. The model is instructed to present the complete preview and stop. The harness verifies the successful preview call and that the saved world still has zero objects and revision zero; preview alone does not apply anything.
2. The test verifies the native Goal lifecycle: it pauses the Goal, leaves no active turn, restarts the app-server on the same thread, and checks that the paused Goal and conversation history resume without starting a hidden turn.
3. Only after the harness records an explicit synthetic player approval for that exact pending preview does it send a follow-up request. The model is instructed to call `world_apply` once with only the returned `previewId`; that Apply must succeed. The server must persist the exact requested object with the test builder as owner, and an independent synthetic player must observe the same object.
4. Positive model-buffer allocations must be CPU-only. Missing allocation evidence or contradictory positive GPU allocation fails.

This is real model/tool-call coverage of the atomic preview flow and its explicit Apply boundary. It is not a live UI click test or proof of unrestricted model planning. The separate catalog-bound single-action path is covered by server/client tests, including two clients and world restart; it is not substituted for the model run.

Temporary workspace, world and Codex configuration are isolated and removed after child shutdown. The test records bounded safe diagnostics: allocation/timing data, HTTP byte/status counts, SSE categories and token usage, not headers, full conversations or private reasoning. Tool results come from the real test server. The harness supplies only the explicit synthetic player approval between turns; no approval is automatic.

## Reproduce

Requirements: Node.js 24, working Codex app-server sandbox support, official CPU llama-server with `/v1/responses` tool support, loopback networking, and at least 4 GiB available RAM plus runtime overhead. Port `127.0.0.1:11445` must be free.

Set these variables and run `node tools/local-model-e2e.mjs`:

- `TUS_TEST_CODEX`: absolute Codex executable path.
- `TUS_TEST_LLAMA`: absolute llama-server path.
- `TUS_TEST_GGUF`: absolute model path.
- `TUS_TEST_REPORT`: optional JSON result path.
- `TUS_TEST_TIMEOUT_MS`: optional turn budget, default 300000, maximum 600000; hosted workflow uses 450000.

`.github/workflows/local-cpu-model.yml` uses standard `ubuntu-24.04`, a 15-minute job limit, verified downloads, and no artifacts or cache. It runs when the RC validation scope selects model coverage. Inspect the exact Actions run result before claiming acceptance.

### Pinned hosted inputs

- [Codex 0.167.0](https://github.com/openai/codex/releases/tag/rust-v0.167.0), archive SHA-256 `9d64836106d5b374e90ee4454c7ebcde7ca7106558bd7e41a34b9f26ebda251a`.
- [llama.cpp b12189](https://github.com/ggml-org/llama.cpp/releases/tag/b12189), Ubuntu x64 archive, 23,058,620 bytes; SHA-256 `c446a7ba4df3c3b1cc880a734fbff586d6d34b9cebc09e151754813b94ded8c9`.
- Qwen3 1.7B GGUF, 1,359,279,776 bytes; SHA-256 `3d0b790534fe4b79525fc3692950408dca41171676ed7e21db57af5c65ef6ab6`. No Ollama account, signing key or cloud inference is required.

## Earlier failures and compatibility changes

The following runs are retained as history for earlier contracts; they are not current acceptance results:

- `42394553433`, `42394937741`: Qwen3 0.6B moved the player or made no tool call; no successful build.
- `42395321138`: 1.7B also moved instead of building.
- `42396799994`: timed out without a tool call. Allocation logging was separately repaired because pinned llama.cpp suppresses allocation messages below verbosity 4; this was not treated as a proven inference root cause.
- `42396207916`: wire observation retained original union variants. The branch-stripping hypothesis was not confirmed; the flat schema was a compatibility change.
- `42397837460`: the model built in about 218 seconds but omitted the requested color, so strict acceptance failed.
- `42406443242`: the old single-call gate failed after two valid `world_build` calls created two objects. The earlier pass above used that old gate.

Existing conversations retain their creation-time tool definitions. Updated definitions require an explicitly selected new game conversation; the app must not migrate history or create a conversation automatically.

## Separate local VM blocker

A prior local VM attempt stopped before inference: Codex `thread/start` reported a sandbox-helper error requiring its app-server socket directory to be user-owned with mode 0700. Creating the test's temporary directories with mode 0700 did not resolve it. No runtime permissions were changed and no sandbox was disabled. Tool-call count was zero.

The later hosted pass used a supported clean executor. It does not erase this VM startup limitation or prove live Codex integration works there. Local interactive rendering, hosted model acceptance and userVM acceptance are separate evidence.
