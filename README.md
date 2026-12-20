# Composer predictions

Suggests the human's next message inside the DeepSeek Harness composer after an
assistant reply finishes. The suggestion appears as gray text in the empty
composer; **Tab** accepts it as an editable draft (it never sends), and **Esc**
dismisses it. Typing only hides the suggestion
while there is text in the composer — deleting your draft brings it back until
you dismiss with Esc, accept, send, or a new reply replaces it. There is no
visible hint row under the composer: the gray prediction itself is the only
visible surface, and these keyboard controls are documented here and in the
plugin description and Settings text.
Longer predictions wrap inside the composer: at rest the preview shows up to
three lines, and hovering over the input (or clicking/focusing the composer)
expands the full prediction as a multi-line preview; leaving or blurring
collapses it back to the three-line summary. Expansion is preview-only and
never changes the draft or accepts the prediction.
In Settings → General → Composer predictions you can switch it off and choose a
prediction style: **Balanced** (the natural mix) or **Proactive** (concrete next
actions). Proactive style is instructed to propose a specific next step even
after a completed report — for example testing an uncovered case, adding the
next polish item, or adjusting a named behavior — rather than answering with a
bare acknowledgement such as “sounds good” or “it works now”. Switching style
refreshes a suggestion that is already on screen with the new style. A stored
legacy `concise` preference from earlier versions migrates to `balanced`.

## How it works

- **Host half** listens for `turn/end` on top-level Sessions. When a turn
  completes normally, it builds a small transcript from the Session's visible
  conversation — human prompts (`source.kind === 'user'`) and assistant text
  only, never the system prompt, tool calls, tool output, or attachments — and
  makes one auxiliary model call on the Session's own route.
- The reply is normalized to one natural line of up to 500 characters (or
  skipped when the model answers `<<NO_PREDICTION>>`), kept in Host memory, and
  served to the browser through
  `GET /api/dsh-composer-predictions/state?sessionId=…`.
- **Browser half** renders the suggestion through the built-in composer slots:
  `conversation.input.placeholder` paints the ghost text with the composer's own
  typography and wraps it in place (3-line summary at rest, full expand on
  hover/focus, bounded by the composer's own 14-line scroll cap),
  `settings.general.group` adds the switch and style selector, and a headless
  controller registered in `conversation.composer.dock` binds Tab (accept) and
  Esc (dismiss) and polls state without drawing any visible row.
- A new turn, accepting, dismissing, or turning the feature off clears the
  suggestion; a superseded generation is aborted. Typing or attaching a file
  only hides the suggestion while the draft is non-empty: it is not consumed
  server-side and returns when the composer is empty again.
- The two prediction styles only change the guidance appended to the
  prediction prompt; privacy, route selection, caps, and skip rules are shared.
  Saving a different style rebuilds a ready or pending suggestion from the same
  completed reply under the new guidance, so the suggestion refreshes immediately
  instead of disappearing while idle. Switching with no suggestion present only
  changes the default for the next completed reply.

## Where it appears

| Surface | What you see |
|---|---|
| Composer (empty, idle) | Gray predicted message for your next reply — the only visible surface. Wraps to a 3-line summary at rest; hover the input or focus the composer to expand the full preview. Press **Tab** to accept as an editable draft; press **Esc** to dismiss |
| Settings → General | "Composer predictions" group with the enable switch, the Balanced / Proactive style selector, and a retry action when a setting cannot be read or saved |

No keycap, "accept prediction" label, close button, pending row, or other
separate hint is drawn below or around the composer. A visually hidden
`role="status"` live region still announces a ready prediction to assistive
technology.

## Limits

- One extra model call per completed top-level turn, using the Session's route
  with the least expensive reasoning effort the model advertises. Sessions with
  no visible assistant reply (tool-only steps, failures, cancellations) are
  skipped.
- Switching style while ready or pending suggestions exist aborts the old
  auxiliary calls and rebuilds them under the new style (normally one extra
  call for the current reply). Switching with no suggestion present makes no
  request.
- Accepting and dismissing are keyboard-only: **Tab** accepts and **Esc**
  dismisses while focus is in the composer. The gray ghost text itself is a
  non-interactive placeholder — clicking it just focuses the composer (which
  expands the preview), it does not accept the prediction.
- The expanded preview stays inside the host composer's own height limit
  (`--dsh-composer-text-max-height`, 14 lines); longer predictions scroll with
  the composer rather than covering the toolbar or conversation.
- Predictions are hidden while the agent is running, while the composer has
  text or attachments, or while a command/Plan draft is active. Typing or
  attaching something is temporary: the ready suggestion (or an in-flight
  generation) is not cancelled by the client, so clearing the draft brings it
  back. Plan mode keeps its own placeholder, so a suggestion never hides the
  plan prompt.
- The suggestion lives only in Host memory; it is never appended to the Session
  log and is lost on Host restart.
- The switch and style are stored in
  `<DSH home>/composer-predictions/settings.json`, not in the profile patch.
- The preview wraps and expands instead of ellipsizing to one line: at rest it
  shows up to 3 lines, and hover/focus reveals the complete wrapped prediction
  within the composer's 14-line scroll cap. The prompt asks for a natural
  sentence (Proactive may go longer when a next step needs specifics), the
  default output budget is 1024 tokens, and the hard safety cap is 500
  characters so a richer actionable suggestion is not thrown away. Pressing Tab
  inserts the full predicted text as the editable draft. Inside the
  16k-character transcript budget the newest suggestion is clipped while
  keeping room for the human prompt that preceded the reply.
- Model or network failures are silent by design (the feature is an ambient
  hint): a suggestion simply does not appear for that turn.
- Accepted/dismissed suggestions are suppressed by prediction id for three
  seconds so an already in-flight poll cannot flash the same one back.

## Install

This folder is a DeepSeek Harness bundle (`dsh.bundle.patch` + `dsh.client`).
Install it into your DSH profile as a bundle through the plugin manager (from
the local folder or this repository), then enable **Composer predictions** in
Settings → General. It requires DSH `^0.3.0-rc.4`.

## Configuration

The row accepts ordinary configuration in `cordis.patch.yml` (defaults shown):

```yaml
- id: composer-predictions
  config:
    enabled: true          # initial default until the in-app switch is used
    maxOutputTokens: 1024    # accepted range: 32–4096
    timeoutMs: 20000
    maxContextChars: 16000
    provider: ''           # empty = use the Session's own provider
    model: ''              # empty = use the Session's own model
    style: balanced        # initial default: balanced | proactive
```

The in-app switch and style override these defaults once saved.

## Tests

The package has no build step. With a Node.js 22+ runtime:

```sh
npm test
```

The suites cover prompt privacy and clipping, style selection, output
normalization, the Host lifecycle (completed/failed/subagent turns, aborts,
disable, persistence, route fallback), style-change refresh (ready, pending,
and no-suggestion cases), legacy style migration, expanded output limits, and
the HTTP settings/state/accept/dismiss routes.
