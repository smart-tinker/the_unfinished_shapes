# OpenCode synthetic lab (Windows x64)

Use a disposable, clean Windows machine only. This mode is **not an OS sandbox**.
Do not use a personal account or machine, real scenes, shared folders or credentials.
Codex stays the normal agent. OpenCode has no history import, Native Goal or resume.

1. On a confirmed clean machine with Windows at `C:\Windows`, create a dedicated directory
   such as `C:\TUS-Lab-123456789abc` (12 lowercase hex digits). Use a new directory per launch.
   Put only the official [OpenCode v2.6.7 ZIP](https://github.com/anomalyco/opencode/releases/download/v2.6.7/opencode-windows-x64.zip) there, unopened.
   The client checks SHA-256 `f0714eb89b2dc8390b75f1a739f7ac6bd1a873b046db6673672dd9d8d939f1c2`.
2. Set process-local `TUS_DATA_DIR` to the absent child `C:\TUS-Lab-123456789abc\profile`
   and launch TUS. Keep the built-in empty local world. If a gate refuses the environment,
   stop. Never remove or edit machine policies or existing profiles to enable this feature.
3. Open **OpenCode · synthetic lab** in the workshop. Only with authorization to use
   external Big Pickle, review the warning, confirm and click **Request blue block**.
   One ACP prompt can involve several provider calls, including retries. The model receives
   a fixed instruction, synthetic scene/tool results and OpenCode environment metadata.
   Stop discards the turn. It cannot recall data already transmitted.
4. Check the translucent preview, then Cancel (zero objects) or Apply (one blue cube).
   The client sends the exact server proposal once. Check the world after an unknown outcome.
   To inspect a saved result reopen the same profile. The lab is disabled on reused profiles.
   Dispose of the synthetic machine after the exercise, including any interrupted run directories.

Actions uses a local controlled provider with the pinned Windows CLI. This checks the adapter,
not availability, privacy practices or tool quality of the live external model.
