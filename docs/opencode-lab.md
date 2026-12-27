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

## Choose a conversation for criterion 2

Start in a new project with two criteria. Choose the first criterion for the workshop.
After its preview, the same ACP process is available for at most three minutes, with
a 90-second limit per prompt. Moving the player or cancelling a preview ends continuation.
You can rotate the camera. If the proposed blocks would change your standing height,
the client closes the conversation before Apply. Nothing is built or requested again automatically.
Apply the workshop, wait for its receipt and enable Lamp
build manually if necessary. Stay in the same scene without moving or editing objects.
Check the second criterion locally. By default the same conversation continues.
To start a second Alice chat instead, select **Start a new Alice chat**. Changing the
choice clears consent. Review the external data warning, consent again and click
**Preview button and lamp**. Selecting the checkbox alone sends nothing.

The new chat option closes the first process and removes its workspace before opening
a fresh Big Pickle session with separate storage and tools. TUS keeps the project binding
locally. It sends no previous brief or chat history to the second session. Provider-side
retention still applies. Stop, cleanup failure or a changed scene ends continuation.
You can switch once in this launch. The switch counts toward both the 90-second request
limit and the original 180 seconds. It adds no prompt. The optional timer stays in
the chat that proposed the pair.
 Only the approved synthetic block designs and a fixed request
are needed for this turn. Neither the receipt nor the project is sent to the model.

Review one button and one lamp. Cancel or apply them together to criterion 2.
The button must be within three units of the player. By default the conversation ends
after placing the two objects without a link or timer. Check both receipts after reopening
the same profile. Stop, a changed context, an unconfirmed Apply or a lost process ends
continuation. Recovery can reconcile the saved operation, never restart the conversation.

## Optional rain question and lamp timer

After confirming the pair with the conversation kept open, you may first consent to
**Ask about a rain sensor**. This sends one fixed question in the current synthetic
chat with the checked sensor status and timer availability. No tool actions are
allowed for this answer. OpenCode chooses between two constrained explanations.
TUS checks the answer against the local catalog and both receipts before showing it.
An unconfirmed response ends continuation. A button timer cannot sense weather.
The question has the same 90-second bound inside the original 180-second deadline.
It neither requests a timer nor carries consent forward.

Before applying the pair, choose to keep the same conversation open. The original time
limit still applies. Once both receipts are confirmed, consent separately and request
the timer preview. This is the third explicit prompt, or fourth with the rain question. Provider calls and retries
are not capped by the prompt count. The model proposes only an integer duration in seconds. TUS resolves
the objects locally from the second receipt and previews button/configure_lamp_rule
on the local server. Stop or Cancel leaves the pair unlinked.

Review the duration and explicitly Apply once. An unknown response ends the exercise.
Inspect the saved rule before taking any further action. The rule changes the button
without creating another project receipt. Reopen the same profile and Use the button.
The lamp starts on. Wait for the first countdown to turn it off, then Use the button
again to see the lamp switch on and off.

## Ask a second chat to place a saved pair

For this route **leave Start a new Alice chat unchecked at criterion 2**. Keep the
first chat for both groups, the optional rain question and the timer. Ask about rain
before requesting the timer. Review and apply the timer before the original deadline.
The first chat closes and its workspace is removed. If you already switched chats,
there is no third chat. There is no continuation after a restart.

Before moving, using the button or changing the selection, click **Save the confirmed
button and lamp as a private v1 blueprint**. This saves exactly the two objects from
the second receipt, including their timer link. It does not contact a model.
You can stop here and use Personal Blueprints manually.

For a placement suggestion, review the separate warning and consent, then click
**Preview one copy of saved v1**. This uses one explicit prompt in a fresh second
chat with a 90-second limit. With the rain question this is the fifth explicit
prompt across both chats. Only the fixed request and relative shape types, sizes
and positions are supplied by the game. No history, object IDs, project text, timer
settings or blueprint identifiers are included. OpenCode supplies its own environment
metadata. Model requests including retries can exceed the number of prompts.

The second chat closes before the amber preview appears in Personal Blueprints.
Check the position and rotation. Apply there once or cancel. Stop or a changed
selection discards the suggestion. If the save is uncertain, refresh the list first.
For an unknown placement outcome, inspect the world and use Resume only for the
same operation. A confirmed copy has its own button and lamp. It does not add a
project receipt or change the original rule.

Actions uses a local controlled provider with the pinned Windows CLI. This checks the adapter,
not availability, privacy practices or tool quality of the live external model.
