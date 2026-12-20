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

## Prediction behavior in 0.12.0

The default **immediate** trigger starts prediction as soon as a top-level
reply finishes, even when the composer is hidden or you have started typing.
Only an idle, empty composer displays the result. No unsent draft is sent to
the prediction model. A browser waiting on a pending prediction holds one
state request open for up to 1.5 seconds. Completion or cancellation wakes it
immediately. All reasoning modes can display a provisional single sentence
after 12 ms without additional text when the line ends with punctuation
and already passes normalization. The gray text appears without a fade.
A later delta, cancellation or failure may retract the preview. Tab waits
for a successful stop and matching final text. If the text changed, press
Tab again after reviewing the updated suggestion. Screen readers announce
only the final suggestion. Diagnostics still report the full generation time.

Older conversations and preference refreshes use an 80 ms delay
to avoid starting work during rapid navigation. The optional **smart** trigger
uses the same idle check for live replies.

Under **Settings → Composer predictions** you can

- Choose **Natural** for a brief message in your recent voice, **Balanced** for
  likely follow-ups, or **Proactive** for a concrete unfinished task.
- Turn off automatic prediction in older conversations. When this is off, only
  conversations with a completed turn observed by this Host are eligible for
  automatic prediction. Explicit regeneration remains available.
- Choose Auto, Dynamic, Low, Medium, High or Max reasoning. Auto selects the lowest
  recognized rank. An unknown vocabulary falls back to provider order.
- Review the latest run across sessions, its model, elapsed time, serialized
  context length and reported token usage. Regenerate targets that run’s
  session. Character counts exclude the system prompt and are not token counts.

### Dynamic reasoning

Select **Dynamic** under Settings → Composer predictions → Prediction reasoning
effort. Auto keeps its existing lowest-supported policy. Dynamic evaluates the
same bounded visible transcript locally on every prediction, including restored
sessions and manual regeneration. There is no separate classification request.

- Direct follow-ups, a single unfinished item, settled choices and clear
  instructions usually target Low. Repeated gap words in one clause and a
  proposed next step do not count as separate tasks. Conflicting instructions,
  multiple constraints across turns, ambiguous references, approval questions
  and multiple open tasks can still select Max.
- When a reply asks for your authorization, budget, or observations, Dynamic
  can suggest a clarifying question locally. For example, if opening a message
  marks it as read, the suggestion can ask what the preview shows. These
  suggestions use no extra model call. Regenerate can request a model-generated
  question. The heuristics cover common Chinese and English wording.
- A completed task can prompt a follow-up about the result. Explicit requests
  to end the conversation still suppress automatic suggestions.
- Diagnostics show the target, reason and actual model effort. If a route
  lacks the target, the usual supported-level mapping applies. Models without
  effort controls keep their defaults. Dynamic uses the target’s output budget
  unless a fixed token cap is configured.
- Only the mode is saved. Each turn is classified afresh. Changing the mode
  never changes the conversation model or sends an unsaved draft.

### Request scope and cost

Each prediction makes at most one extra model request on the conversation route or
the configured provider/model pair. If the conversation route is unavailable,
the Host can use its default model. Smart mode waits for a browser request
before building the transcript. Changing style or reasoning invalidates
outstanding suggestions. Idle composers request replacements on demand.
The Host runs at most two predictions concurrently. A suggestion is never
sent as a message automatically.

When the model declines, returns unusable output, or is unavailable during
an automatic prediction, the plugin can suggest a short local follow-up based
on the visible exchange. The **Latest prediction** panel labels local suggestions
and shows the reason, including any provider error. The plugin discards
truncated model output. It never substitutes a fallback after a visible preview,
cancellation, dismissal, or filtered finish.

The serialized JSON contains direct human text, visible assistant text and
optional unfinished goal metadata. It excludes system prompts, reasoning
blocks, tool messages and attachment blocks. The full visible transcript is preserved when it fits. Otherwise the latest
human request and final reply take priority, with room for recent context.
Long messages retain the beginning and end. The default character limit
includes JSON escaping and goal metadata. Suggestions have a 500-character
hard limit, with shorter targets in each style.

### Lifecycle

- The Host listens for turn boundaries. Stored history is read through
  `sessionQuery` without activating the Agent or writing to the session.
  In-flight history reads are invalidated by newer reads, turn changes,
  consumption, settings changes and disposal.
- Active suggestions use a 20-entry LRU cache, swept every minute after 30
  minutes of inactivity. The Host keeps lightweight handled markers for up to
  256 sessions and diagnostics for up to 60. These are in memory only. After
  eviction or restart an older conversation may be evaluated again.
- The browser uses the composer placeholder and dock slots. Tab is accepted
  only for the focused editor with a rendered suggestion. The Host verifies
  the prediction ID and the client rechecks focus and draft state before
  inserting text. No global keyboard shortcuts are added.
- State, settings and diagnostics are served under
  `/api/dsh-composer-predictions`. The browser posts to `ensure`, `accept`,
  `dismiss`, `regenerate` and `settings`. Model errors stay in diagnostics.
- Preferences are stored in `<DSH home>/composer-predictions/settings.json`.
  Existing style and reasoning preferences are preserved. Legacy `concise`
  values fall back to Balanced.

## Install

This folder is a DeepSeek Harness bundle (`dsh.bundle.patch` + `dsh.client`).
Install it into your DSH profile as a bundle through the plugin manager (from
the local folder or this repository), then open the **Composer predictions**
page in the Settings sidebar. It requires DSH `^0.3.0-rc.4`.

## Configuration

The row accepts ordinary configuration in `cordis.patch.yml` (defaults shown):

```yaml
- id: composer-predictions
  config:
    enabled: true             # initial default until the in-app switch is used
    trigger: immediate        # immediate | smart (wait for idle composer)
    predictHistory: true      # allow automatic prediction in older conversations
    # maxOutputTokens: 1024    # optional fixed budget, 32–4096
    timeoutMs: 20000
    maxContextChars: 24000
    provider: ''              # empty = use the Session's own provider
    model: ''                 # empty = use the Session's own model
    style: balanced           # initial default: natural | balanced | proactive
    reasoningEffort: auto     # initial default: auto | dynamic | low | medium | high | max
```

Omitting `maxOutputTokens` allows 1024 tokens for Auto/Low/Medium,
2048 for High and 4096 for Max. These are ceilings, not billed amounts. A fixed
configuration overrides the adaptive limit. Saved in-app preferences override
the initial switch, history, style and reasoning values.

## Tests

The package has no build step. With a Node.js 22+ runtime:

```sh
npm test
```

The tests use temporary preferences, simulated model streams and browser
slots. They cover prompt selection, history reconstruction, stale reads,
concurrency limits, settings, diagnostics, cache eviction, keyboard isolation
and the HTTP routes. No live model credentials are required.
