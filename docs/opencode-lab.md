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
   a fixed block instruction or normalized workshop brief, synthetic scene/tool results and OpenCode environment metadata.
   Stop discards the turn. It cannot recall data already transmitted.
4. Check the translucent preview, then Cancel (zero objects) or Apply (one blue cube).
   The client sends the exact server proposal once. Check the world after an unknown outcome.
   To inspect a saved result reopen the same profile. The lab is disabled on reused profiles.
   Dispose of the synthetic machine after the exercise, including any interrupted run directories.

## A workshop for a personal project

Use a fresh empty lab as above. Create or select an active personal project, then enter a
synthetic brief and choose a criterion in the OpenCode panel. For example, try “Build a small
wooden workshop with bench and shelves” or “Построй мастерскую с крышей и верстаком”.
Use 2–20 game words, including workshop, мастерская or мастерскую. The client accepts only
the listed vocabulary below, ignores spacing and simple punctuation and sends lowercase words.
It never includes the project goal, notes, criterion text, player or project IDs in the brief.

- English: build make a small wide tall open red blue green brown white wooden workshop with
  and roof walls floor posts shelves bench workbench table windows entrance
- Russian: построй сделай маленькую открытую красную синюю зелёную деревянную мастерскую
  мастерская с и крышей стенами полом окнами входом полками столом верстаком

Consent and request the preview explicitly. Only world_state and world_preview are available
to this turn. Review all 2–12 blocks in 3D, then cancel or apply the complete group to the
selected criterion. A changed project or stale scene requires another preview. After an
interruption reopen the same profile and check Personal projects. Refresh receipts first.
Use Resume only to submit the saved operation again if the result remains unknown.

## Continue once in the same conversation

Start in a new project with two criteria. Choose the first criterion for the workshop.
After its preview, the same ACP process is available for at most three minutes, with
a 90-second limit per prompt. Apply the workshop, wait for its receipt and enable Lamp
build manually if necessary. Stay in the same scene without moving or editing objects.
Check the second criterion locally, review the data warning and explicitly consent again.
Request the second preview. Only the approved synthetic block designs and a fixed request
are needed for this turn. Neither the receipt nor the project is sent to the model.

Review one button and one lamp. Cancel or apply them together to criterion 2.
They are separate objects without a link or timer. Check both receipts after reopening
the same profile. Stop, a changed context, an unconfirmed Apply or a lost process ends
continuation. Recovery can reconcile the saved operation, never restart the conversation.

Actions uses a local controlled provider with the pinned Windows CLI. This checks the adapter,
not availability, privacy practices or tool quality of the live external model.
