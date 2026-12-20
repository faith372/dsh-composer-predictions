# Composer predictions

Suggests the human's next message inside the DeepSeek Harness composer after an
assistant reply finishes. The suggestion appears as gray text in the empty
composer; **Tab** accepts it as an editable draft (it never sends), and **Esc**
dismisses it. Typing only hides the suggestion while there is text in the
composer — deleting your draft brings it back until you dismiss with Esc,
accept, send, or a new reply replaces it. There is no visible hint row under the
composer: the gray prediction itself is the only visible surface, and these
keyboard controls are documented here and in the plugin description and
Settings text.

Longer predictions wrap inside the composer: at rest the preview shows up to
three lines, and hovering over the input (or clicking/focusing the composer)
expands the full prediction as a multi-line preview; leaving or blurring
collapses it back to the three-line summary. Expansion is preview-only and
never changes the draft or accepts the prediction.

Opening an **older conversation** also gives it a prediction: when its composer
is idle and empty, the Host reconstructs the latest settled exchange read-only
from the stored Session log (no Agent activation, no Session write) and asks
for one suggestion. A turn already tried, accepted, or dismissed in this app run
is not generated again automatically; **Regenerate** in Settings can refresh it
explicitly.

In **Settings → General → Composer predictions** you can:

- switch predictions off;
- choose a prediction style: **Balanced** (the natural mix) or **Proactive**
  (concrete next actions);
- choose the **prediction reasoning effort**: **Auto** (least expensive offered
  level, the previous behaviour), **Low**, **Medium**, **High**, or **Max**; the
  choice is mapped to the nearest effort the active model supports;
- inspect the **latest prediction** diagnostics — status (ready, accepted,
  dismissed, generating, skipped with reason, failed, timed out, superseded,
  cancelled), elapsed time, provider usage in tokens, routing/style/effort
  metadata, and a short preview — and press **Regenerate** to rebuild it from
  the session's latest settled history.

Proactive style (and the shared unfinished-work focus) is instructed to scan the
thread for loose ends — deferred or optional follow-ups, unanswered questions,
choices left open, incomplete or unverified parts, and any unfinished harness
goal supplied with the transcript — and make the single highest-value unfinished
item the subject of the prediction instead of a bare acknowledgement such as
“sounds good” or “it works now”. A stored legacy `concise` preference from
earlier versions migrates to `balanced`.

## How it works

- **Host half** listens for `turn/end` on top-level Sessions. When a turn
  completes normally, it builds a small transcript from the Session's visible
  conversation — human prompts (`source.kind === 'user'`) and assistant text
  only, never the system prompt, tool calls, tool output, or attachments — plus
  an unfinished goal objective/phase if the session has one (treated as
  untrusted data). It makes one auxiliary model call on the Session's own route
  by default, at the selected reasoning effort.
- The reply is normalized to one natural logical line of up to 500 characters
  (or skipped with a diagnostic reason when the model answers
  `<<NO_PREDICTION>>`, returns empty/oversized/unusable output, or stops for
  length), kept in Host memory, and served to the browser through
  `GET /api/dsh-composer-predictions/state?sessionId=…`.
- **Older conversations**: when a composer becomes idle on a Session with no
  active entry, the browser sends `POST /api/dsh-composer-predictions/ensure`.
  The Host reads the live-or-persisted log through `sessionQuery` without
  activating its Agent, reconstructs the visible surface (including compaction
  replacements and the latest settled completed turn), and generates once. The
  same path reads the latest route from `request/header` and the unfinished goal
  from `goal/change` events. Subagent sessions, running turns, and unsettled or
  invisible tails are skipped. Automatic ensure is deduplicated per turn.
- **Diagnostics and regeneration**: every attempt keeps an in-memory diagnostic
  record (latest 60 sessions). `GET /api/dsh-composer-predictions/diagnostics`
  returns the latest run across sessions; the Settings dialog polls it only
  while mounted. `POST /api/dsh-composer-predictions/regenerate` reloads the
  latest settled history for that session and starts a fresh call, superseding
  any current suggestion/pending call; it refuses while the feature is off,
  the session is running, or no settled reply is available.
- **Browser half** renders the suggestion through the built-in composer slots:
  `conversation.input.placeholder` paints the ghost text with the composer's own
  typography and wraps it in place (3-line summary at rest, full expand on
  hover/focus, bounded by the composer's own 14-line scroll cap),
  `settings.general.group` adds the enable switch, style and reasoning-effort
  selectors plus the diagnostics panel, and a headless controller registered in
  `conversation.composer.dock` binds Tab (accept), Esc (dismiss), polls state,
  and requests on-demand predictions without drawing any visible row.
- A new turn, accepting, dismissing, or turning the feature off clears the
  suggestion; a superseded generation is aborted. Typing or attaching a file
  only hides the suggestion while the draft is non-empty: it is not consumed
  server-side and returns when the composer is empty again.
- Style and reasoning-effort preferences only change the guidance/controls of
  the prediction call; privacy, route selection, caps, and skip rules are
  shared. Saving a different style or effort rebuilds a ready or pending
  suggestion from the same completed reply, so it refreshes immediately instead
  of disappearing while idle. Changing either with no suggestion present only
  affects the next prediction.

## Where it appears

| Surface | What you see |
|---|---|
| Composer (empty, idle, new or older conversation) | Gray predicted message for your next reply — the only visible surface. Wraps to a 3-line summary at rest; hover the input or focus the composer to expand the full preview. Press **Tab** to accept as an editable draft; press **Esc** to dismiss |
| Settings → General | "输入框预测 / Composer predictions" group with the enable switch, Balanced / Proactive style selector, reasoning-effort selector (Auto / Low / Medium / High / Max), latest-prediction diagnostics with token usage and elapsed time, a **Regenerate** action, and retry actions when settings or diagnostics cannot be read or saved |

No keycap, "accept prediction" label, close button, pending row, or other
separate hint is drawn below or around the composer. A visually hidden
`role="status"` live region still announces a ready prediction to assistive
technology.

## Limits

- One extra model call per completed top-level turn, plus one on-demand call when
  an older conversation with a settled reply is first opened (or when the user
  presses **Regenerate**). Automatic ensure does not repeat a turn already
  attempted, accepted, or dismissed in the same Host lifetime. Sessions with no
  visible assistant reply (tool-only steps, failures, cancellations), subagent
  sessions, and unsettled tails are skipped.
- **Auto** reasoning keeps the least expensive effort offered by the route.
  Explicit Low / Medium / High / Max map to the exact supported level or the
  nearest supported level (lower on ties); **Max** selects the highest offered.
  The diagnostics panel shows the resolved effort alongside the selected one.
  Higher efforts usually cost more latency and tokens.
- Switching style or reasoning effort while ready or pending suggestions exist
  aborts the old auxiliary calls and rebuilds them under the new settings
  (normally one extra call for the current reply). Switching with no suggestion
  presented makes no request.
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
- The suggestion, diagnostics, and ensure/handled markers live only in Host
  memory; they are never appended to the Session log and are lost on Host
  restart. The prediction itself is not persisted, so reopening an old
  conversation after a restart can generate it again on demand. Diagnostics
  keep the latest 60 attempted sessions for this app run.
- Settings, style, and reasoning effort are stored in
  `<DSH home>/composer-predictions/settings.json`, not in the profile patch.
- Token diagnostics use the provider's `usage` stream chunk. Input is the billed
  input (uncached + cache read/write), output is the model output, and total is
  the provider total when present, otherwise input + output. Routes that report
  no usage show “not reported”.
- The preview wraps and expands instead of ellipsizing to one line: at rest it
  shows up to 3 lines, and hover/focus reveals the complete wrapped prediction
  within the composer's 14-line scroll cap. The prompt asks for a natural
  sentence (Proactive may go longer when a next step needs specifics), the
  default output budget is 1024 tokens, and the hard safety cap is 500
  characters so a richer actionable suggestion is not thrown away. Pressing Tab
  inserts the full predicted text as the editable draft. Inside the
  16k-character transcript budget the newest suggestion is clipped while
  keeping room for the human prompt that preceded the reply.
- Model or network failures remain silent in the composer by design (the feature
  is an ambient hint): a suggestion simply does not appear for that turn. The
  Settings diagnostics panel records the failure stage/message, and
  **Regenerate** retries on demand.
- Accepted/dismissed suggestions are suppressed by prediction id for three
  seconds so an already in-flight poll cannot flash the same one back.
- Older-conversation reconstruction folds only human-visible user/assistant
  messages, `request/header` routes, and `goal/change` metadata from the Session
  log. It never includes tool output, system prompts, or attachments, and never
  makes a historical Session live.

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
    enabled: true             # initial default until the in-app switch is used
    maxOutputTokens: 1024     # accepted range: 32–4096
    timeoutMs: 20000
    maxContextChars: 16000
    provider: ''              # empty = use the Session's own provider
    model: ''                 # empty = use the Session's own model
    style: balanced           # initial default: balanced | proactive
    reasoningEffort: auto     # initial default: auto | low | medium | high | max
```

The in-app switch, style, and reasoning effort override these defaults once
saved.

## Tests

The package has no build step. With a Node.js 22+ runtime:

```sh
npm test
```

The 40 tests cover prompt privacy/clipping and unfinished-goal/unfinished-work
guidance, output normalization and skip classification, read-only history
reconstruction (settled-turn checks, compaction replacements, goals), Host
lifecycle (completed/failed/subagent turns, aborts, disable, persistence, route
fallback), style/effort refresh (ready, pending, no-suggestion cases), effort
mapping and fallbacks, provider token usage, diagnostics and regeneration,
on-demand ensure for older conversations (including dedupe/handled/regenerate
behavior), legacy migration, expanded output limits, and the HTTP
state/settings/accept/dismiss/diagnostics/ensure/regenerate routes.
