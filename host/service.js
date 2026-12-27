/**
 * Host-side Composer prediction service.
 *
 * Lifecycle:
 *  - a completed top-level turn starts at most one auxiliary model call;
 *  - a new turn, dismissal, disposal, preference change, or disabling cancels
 *    or clears work;
 *  - the latest suggestion is kept in memory only (never appended to the
 *    Session log);
 *  - the browser reads the small per-session state and consumes a suggestion on
 *    accept or dismiss;
 *  - opening an older conversation can ask for one on-demand prediction for its
 *    latest settled exchange, reconstructed read-only from the stored log;
 *  - Settings can read the latest run's status, elapsed time, token usage, and
 *    explicitly regenerate that suggestion.
 */
import { PredictionStatistics } from './statistics.js'
import { localFollowUp, isClarifyingQuestion } from './followup.js'
import { chooseAdaptiveEffort } from './dynamic.js'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  DEFAULT_CONTEXT_CHARS,
  DEFAULT_STYLE,
  STYLE_IDS,
  buildPredictionInput,
  buildSystemPrompt,
  normalizePrediction,
  normalizeStyle,
  predictionRejectionReason,
  sentencePreview,
} from './prompt.js'
import { applyGoalChange, extractGoalFromEvents, reconstructTranscript } from './history.js'

export const REASONING_EFFORT_IDS = Object.freeze(['auto', 'low', 'medium', 'high', 'max', 'adaptive'])
export const DEFAULT_REASONING_EFFORT = 'auto'

/** Coerce a stored/config value into a supported prediction reasoning preference. */
export function normalizeReasoningEffort(value) {
  if (value === 'dynamic') return 'adaptive' // Migrate legacy preferences on read.
  return REASONING_EFFORT_IDS.includes(value) ? value : DEFAULT_REASONING_EFFORT
}

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  trigger: 'immediate',
  predictHistory: true,
  maxOutputTokens: 1024,
  timeoutMs: 20000,
  maxContextChars: DEFAULT_CONTEXT_CHARS,
  provider: '',
  model: '',
  style: DEFAULT_STYLE,
  reasoningEffort: DEFAULT_REASONING_EFFORT,
})

/**
 * The in-app preferences are plugin-owned state, not profile configuration: the
 * bundle row stays untouched, so controls never rewrite the user's
 * `cordis.patch.yml`. The row config's `enabled` remains the default until the
 * user flips the switch once.
 * @returns absolute path of this plugin's small preference file.
 */
function settingsPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'composer-predictions', 'settings.json')
}

const validId = id => typeof id === 'string' && id.length <= 512 && id !== '' && id === id.trim() && !/[\u0000-\u001f\u007f]/u.test(id)
function modelRoute(value) {
  if (!validId(value?.provider) || !validId(value?.model)) return null
  return { provider: value.provider, model: value.model }
}
const sameModel = (a,b) => a?.provider === b?.provider && a?.model === b?.model

/** Only expose registered text model ids. One broken adapter must not block the others. */
async function readCatalog(query) {
  let timer
  try {
    const results = await Promise.race([
      query(),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 2500) }),
    ])
    return Array.isArray(results) ? results : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** @returns stored preferences; fields are undefined when never set. */
function readStoredSettings() {
  try {
    const file = settingsPath()
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return {
      // Absent inherits a bundle default. Explicit null follows the conversation.
      predictionRoute: parsed?.predictionRoute === null ? null : modelRoute(parsed?.predictionRoute) ?? undefined,
      predictHistory: typeof parsed?.predictHistory === 'boolean' ? parsed.predictHistory : undefined,
      enabled: typeof parsed?.enabled === 'boolean' ? parsed.enabled : undefined,
      style: STYLE_IDS.includes(parsed?.style) ? parsed.style : undefined,
      reasoningEffort: parsed?.reasoningEffort === 'dynamic' || REASONING_EFFORT_IDS.includes(parsed?.reasoningEffort)
        ? normalizeReasoningEffort(parsed.reasoningEffort) : undefined,
    }
  } catch {
    return {}
  }
}

/** Persist preferences atomically. @param settings - complete stored preferences. */
function writeStoredSettings({ enabled, style, reasoningEffort, predictHistory, predictionRoute }) {
  const file = settingsPath()
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ enabled, style, reasoningEffort, predictHistory, predictionRoute }, null, 2), 'utf8')
  renameSync(temporary, file)
}

/** Coerce a numeric config value into a bounded integer. */
function intInRange(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/** Normalize raw plugin config; invalid fields fall back to safe defaults. */
export function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  return Object.freeze({
    enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULT_CONFIG.enabled,
    trigger: source.trigger === 'smart' ? 'smart' : DEFAULT_CONFIG.trigger,
    predictHistory: typeof source.predictHistory === 'boolean' ? source.predictHistory : DEFAULT_CONFIG.predictHistory,
    adaptiveOutput: source.maxOutputTokens == null,
    maxOutputTokens: intInRange(source.maxOutputTokens, DEFAULT_CONFIG.maxOutputTokens, 32, 4096),
    timeoutMs: intInRange(source.timeoutMs, DEFAULT_CONFIG.timeoutMs, 1000, 120000),
    maxContextChars: intInRange(source.maxContextChars, DEFAULT_CONFIG.maxContextChars, 1000, 60000),
    provider: typeof source.provider === 'string' ? source.provider.trim() : '',
    model: typeof source.model === 'string' ? source.model.trim() : '',
    style: normalizeStyle(source.style),
    reasoningEffort: normalizeReasoningEffort(source.reasoningEffort),
  })
}

const EFFORT_RANKS = Object.freeze({ off: 0, none: 0, disabled: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 })

function effortRank(id) {
  const key = String(id).toLowerCase()
  if (Object.hasOwn(EFFORT_RANKS, key)) return EFFORT_RANKS[key]
  if (/^(?:off|none|disabled)$/.test(key)) return 0
  if (/^(?:minimal|min)$/.test(key)) return 1
  if (/^(?:medium|med)$/.test(key)) return 3
  if (/^(?:xhigh|extra[-_ ]?high)$/.test(key)) return 5
  if (/^max(?:imum)?$/.test(key)) return 6
  return null
}

function supportedEffortIds(model) {
  const efforts = Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : []
  const ids = []
  for (const effort of efforts) {
    const id = typeof effort === 'string' ? effort : effort?.id
    if (typeof id === 'string' && id !== '') ids.push(id)
  }
  return ids
}

/**
 * Select one supported effort for a route.
 *  - auto keeps the previous behaviour: least expensive offered effort;
 *  - explicit low/medium/high pick the exact supported rank, else the nearest
 *    supported rank (lower on ties);
 *  - max picks the highest supported effort.
 * Unrecognized vocabularies fall back to their ordered position (least→greatest).
 * @param {any} model - exact model metadata passed to the prepare-call selector.
 * @param {string} [preference] - auto, low, medium, high, or max.
 * @returns {string | undefined} the resolved id, or undefined when the route has no controls.
 */
export function selectReasoningEffort(model, preference = DEFAULT_REASONING_EFFORT) {
  const ids = supportedEffortIds(model)
  if (ids.length === 0) return undefined
  if (preference !== 'low' && preference !== 'medium' && preference !== 'high' && preference !== 'max') preference = 'auto'
  const ranked = ids.map(id => ({ id, rank: effortRank(id) })).filter(entry => entry.rank !== null)
  if (preference === 'auto') {
    return ranked.reduce((best, entry) => !best || entry.rank < best.rank ? entry : best, null)?.id ?? ids[0]
  }
  if (ranked.length === 0) {
    const at = preference === 'max' ? ids.length - 1
      : preference === 'high' ? Math.max(0, Math.ceil((ids.length - 1) * 0.75))
        : preference === 'medium' ? Math.round((ids.length - 1) * 0.5)
          : Math.min(ids.length - 1, Math.floor((ids.length - 1) * 0.25))
    return ids[at]
  }
  if (preference === 'max') return ranked.reduce((best, entry) => entry.rank >= best.rank ? entry : best).id
  const target = preference === 'low' ? 2 : preference === 'medium' ? 3 : 4
  let best = ranked[0]
  let bestDistance = Math.abs(best.rank - target)
  for (const entry of ranked.slice(1)) {
    const distance = Math.abs(entry.rank - target)
    if (distance < bestDistance || (distance === bestDistance && entry.rank < best.rank)) {
      best = entry
      bestDistance = distance
    }
  }
  return best.id
}

/** Pick the configured reasoning effort for a background suggestion. */
export function configureAuxiliaryCall(controls, model, preference = DEFAULT_REASONING_EFFORT) {
  const id = selectReasoningEffort(model, preference)
  return id === undefined ? controls : { ...controls, reasoningEffort: id }
}

/** Normalize a provider usage chunk into disjoint billed input / output totals. */
export function summarizeUsage(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const count = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
  const uncached = count(raw.inputTokens)
  const output = count(raw.outputTokens)
  const cacheRead = count(raw.cacheReadTokens)
  const cacheWrite = count(raw.cacheWriteTokens)
  const reasoning = count(raw.reasoningTokens)
  const input = uncached + cacheRead + cacheWrite
  const total = typeof raw.totalTokens === 'number' && Number.isFinite(raw.totalTokens) && raw.totalTokens > 0
    ? raw.totalTokens
    : input + output
  if (total === 0 && input === 0 && output === 0) return null
  return {
    totalTokens: total,
    inputTokens: input,
    outputTokens: output,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  }
}

function errorText(error) {
  if (error instanceof Error) return `${error.message}${error.cause instanceof Error && error.cause.message && !error.message.includes(error.cause.message) ? ` (${error.cause.message})` : ''}`
  return String(error)
}

function previewText(text, limit = 90) {
  if (typeof text !== 'string') return null
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

export class PredictionService {
  /**
   * @param {any} ctx - Host-owned context carrying webServer, llm, sessionQuery, and event buses.
   * @param {ReturnType<typeof normalizeConfig>} config - resolved plugin policy.
   */
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    const stored = readStoredSettings()
    this.stats = new PredictionStatistics()
    this.routeOverride = stored.predictionRoute
    this.predictHistory = stored.predictHistory ?? config.predictHistory
    this.enabled = stored.enabled === undefined ? config.enabled : stored.enabled
    this.style = normalizeStyle(stored.style === undefined ? config.style : stored.style)
    this.reasoningEffort = normalizeReasoningEffort(stored.reasoningEffort === undefined ? config.reasoningEffort : stored.reasoningEffort)
    this.entries = new Map()
    /** @type {Map<string, any>} last attempt per session, kept after accept/dismiss for diagnostics */
    this.diagnostics = new Map()
    this.runSeq = 0
    /** Sessions with a model turn in flight, and turns already handled automatically. */
    this.busy = new Set()
    this.handled = new Map()
    /** Cached unfinished goal per session; null means known-none. */
    this.goals = new Map()
    this.reads = new Map()
    this.live = new Map()
    this.activeCalls = 0
    this.queue = new Set()
    this.disposed = false
    /** @type {Array<() => void>} */
    this.offs = []
  }

  /** Subscribe to session lifecycle. */
  start() {
    this.sweep = setInterval(() => this.prune(), 60000)
    this.sweep.unref?.()
    this.offs.push(this.ctx.on('session/event', (session, event) => {
      try {
        this.onSessionEvent(session, event)
      } catch (error) {
        this.warn('failed to handle session event', error)
      }
    }))
    this.offs.push(this.ctx.on('session/disposed', (session) => {
      try {
        const sessionId = session?.id
        if (typeof sessionId === 'string') {
          this.busy.delete(sessionId)
          this.live.delete(sessionId)
          this.reads.delete(sessionId)
          this.goals.delete(sessionId)
        }
        this.invalidate(sessionId, 'disposed')
      } catch (error) {
        this.warn('failed to clean up disposed session', error)
      }
    }))
  }

  /** Cancel work and release listeners. */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) this.abortEntry(entry, 'plugin disposed')
    this.entries.clear()
    this.diagnostics.clear()
    this.busy.clear()
    this.stats.clear()
    this.handled.clear()
    this.goals.clear()
    clearInterval(this.sweep)
    this.reads.clear()
    this.live.clear()
    for (const off of this.offs.splice(0)) {
      try { off?.() } catch { /* contained */ }
    }
  }

  warn(...args) {
    try {
      const logger = this.ctx.logger
      if (logger && typeof logger.warn === 'function') logger.warn('[composer-predictions]', ...args)
      else console.warn('[composer-predictions]', ...args)
    } catch { /* logging must never break prediction */ }
  }

  info(...args) {
    try {
      const logger = this.ctx.logger
      if (logger && typeof logger.info === 'function') logger.info('[composer-predictions]', ...args)
    } catch { /* optional */ }
  }

  remember(map, id, value) {
    map.delete(id)
    map.set(id, value)
    if (map.size > 256) map.delete(map.keys().next().value)
  }

  prune(now = Date.now()) {
    for (const [id, entry] of this.entries) {
      if (now - entry.accessedAt >= 30 * 60000 || this.entries.size > 20) this.invalidate(id, 'expired')
    }
  }

  // A waiting task receives a slot directly from its predecessor. Cancellation
  // removes it immediately, even if both providers are still busy.
  async acquire(signal) {
    if (this.activeCalls < 2) {
      this.activeCalls++
      return
    }
    await new Promise((resolve, reject) => {
      const release = () => {
        signal.removeEventListener('abort', cancel)
        resolve()
      }
      const cancel = () => {
        this.queue.delete(release)
        reject(signal.reason)
      }
      this.queue.add(release)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  release() {
    const next = this.queue.values().next().value
    if (!next) { this.activeCalls--; return }
    this.queue.delete(next)
    next()
  }

  /** Consume a durable turn boundary and goal changes. */
  onSessionEvent(session, event) {
    if (this.disposed || session === undefined || event === undefined) return
    if (event.type === 'goal/change') {
      if (typeof session.id === 'string') {
        this.remember(this.goals, session.id, applyGoalChange(this.goals.get(session.id) ?? null, event.data))
      }
      return
    }
    const id = session.id
    if (!id || (event.type !== 'turn/start' && event.type !== 'turn/end')) return
    const turn = event.data?.turn
    if (event.type === 'turn/end' && Number.isInteger(turn) && this.live.get(id)?.turn === turn) return
    this.reads.delete(id)
    this.live.delete(id)
    this.handled.delete(id)
    this.invalidate(id, 'superseded')
    // Even a duplicated turn number cannot revive a pre-turn suggestion.
    delete this.diagnostics.get(id)?.reusable
    if (event.type === 'turn/start') {
      this.busy.add(id)
      return
    }
    this.busy.delete(id)
    if (event.data?.reason?.kind !== 'completed' || session.header?.origin === 'subagent') {
      this.remember(this.handled, id, turn)
      return
    }
    // Smart mode defers even transcript construction until an idle composer
    // asks. Weak references never keep a full session alive.
    this.remember(this.live, id, { turn, ref: new WeakRef(session) })
    if (!this.enabled || this.config.trigger !== 'immediate') return
    void this.generate(session, event.data.turn).catch(error => {
      this.warn('prediction task failed before it could start', error)
    })
  }

  /** Abort and remove the current entry for a session. */
  invalidate(sessionId, reason = 'superseded') {
    if (typeof sessionId !== 'string') return
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return
    this.entries.delete(sessionId)
    // Losing the cached text is not a user decision. A reopened composer
    // can request it again. Accepted and dismissed entries are already gone.
    if ((reason === 'disposed' || reason === 'expired')
      && (entry.status === 'pending' || entry.status === 'ready')
      && this.handled.get(sessionId) === entry.turn) {
      this.handled.delete(sessionId)
    }
    if (reason === 'disposed' && entry.outcome === 'ready' && !entry.localReason && !entry.manual) {
      // The existing bounded diagnostic owns the text. No second text store.
      entry.reusable = true
    }
    this.abortEntry(entry, reason)
    delete entry.controller
    if (entry.outcome === 'pending' || entry.outcome === 'ready') {
      entry.outcome = reason === 'disabled' || reason === 'disposed' ? 'cancelled' : 'superseded'
      if (typeof entry.completedAt !== 'number') entry.completedAt = Date.now()
    }
    this.stats.update(entry)
  }

  abortEntry(entry, reason) {
    this.wakeWaiters(entry)
    if (entry.controller !== undefined && !entry.controller.signal.aborted) {
      try { entry.controller.abort(new Error(reason)) } catch { /* contained */ }
    }
  }

  get predictionRoute() {
    return this.routeOverride === undefined ? modelRoute(this.config) : this.routeOverride
  }

  async modelCatalog() {
    const llm = this.ctx.llm
    const providers = await readCatalog(() => llm.listProviders())
    if (!providers) return { models: [], partial: true }
    let partial = false
    const ids = [...new Set(providers.map(p => p?.id).filter(validId))]
    const groups = await Promise.all(ids.map(async provider => {
      const items = await readCatalog(() => llm.listModels(provider))
      if (!items) { partial = true; return [] }
      const models = new Set()
      for (const item of items) {
        if (item?.provider != null && item.provider !== provider) continue
        if (Array.isArray(item?.inputModalities) && item.inputModalities.length && !item.inputModalities.includes('text')) continue
        if (validId(item?.id)) models.add(item.id)
      }
      return [...models].map(model => ({ provider, model }))
    }))
    return { models: groups.flat(), partial }
  }

  resolveRoute(session) {
    const pinned = this.predictionRoute
    if (pinned) return pinned
    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const headerConfig = header?.config
    let provider = headerConfig?.provider
    let model = headerConfig?.model
    if ((typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') && typeof this.ctx.get === 'function') {
      try {
        const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.()
        if (typeof provider !== 'string' || provider === '') provider = selection?.provider
        if (typeof model !== 'string' || model === '') model = selection?.model
      } catch { /* fall through to the route error */ }
    }
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
      throw new Error('no model route is available for the prediction call')
    }
    return { provider, model }
  }

  /** Current unfinished goal for a live session (title/objective only). */
  goalForSession(session) {
    if (session === null || typeof session !== 'object') return null
    if (Object.prototype.hasOwnProperty.call(session, '_dcpGoal')) return session._dcpGoal ?? null
    const sessionId = session.id
    if (typeof sessionId !== 'string' || sessionId === '') return null
    if (this.goals.has(sessionId)) return this.goals.get(sessionId)
    let goal = null
    try {
      if (typeof session.snapshotEvents === 'function') goal = extractGoalFromEvents(session.snapshotEvents())
    } catch { /* metadata is optional */ }
    this.remember(this.goals, sessionId, goal)
    return goal
  }

  putDiagnostic(sessionId, record) {
    this.diagnostics.delete(sessionId)
    this.diagnostics.set(sessionId, record)
    while (this.diagnostics.size > 60) {
      const oldest = this.diagnostics.keys().next().value
      if (oldest === undefined) break
      this.diagnostics.delete(oldest)
    }
  }

  transcriptFor(session) {
    try {
      return buildPredictionInput(
        typeof session.deriveMessages === 'function' ? session.deriveMessages() : [],
        this.config.maxContextChars,
        { goal: this.goalForSession(session) },
      )
    } catch (error) {
      this.warn('could not read prediction context', error)
      return null
    }
  }

  /**
   * Generate one prediction for a settled reply.
   * @param {any} session - live Session, or a read-only snapshot adapter.
   * @param {number} turn - turn number that just ended.
   * @param {boolean} [manual] - true for explicit regeneration.
   * @param {ReturnType<typeof buildPredictionInput>} [preparedTranscript] - already checked live input.
   */
  async generate(session, turn, manual = false, preparedTranscript) {
    const sessionId = session?.id
    if (this.disposed || !this.enabled || typeof sessionId !== 'string' || sessionId === '') return
    const createdAt = Date.now()
    const runSeq = ++this.runSeq
    const transcript = preparedTranscript ?? this.transcriptFor(session)
    const context = transcript && JSON.parse(transcript.input)
    const adaptive = this.reasoningEffort === 'adaptive'
    const policy = context && chooseAdaptiveEffort(context)
    const decision = adaptive ? policy : null
    const skip = transcript?.closed ? 'closed' : policy?.skip
    // At turn/end the live message projection can still be empty. Leave
    // this case eligible for the composer's on-demand read.
    if (transcript !== null) this.remember(this.handled, sessionId, turn)
    if (transcript === null || (skip && !manual)) {
      if (transcript && !manual) this.stats.begin({ id: randomUUID(), sessionId, createdAt, outcome: 'skipped' })
      this.putDiagnostic(sessionId, {
        runSeq, sessionId, turn, createdAt, completedAt: Date.now(), outcome: 'skipped',
        skipped: transcript ? skip : 'no-visible-reply', status: 'idle', regenerable: !!transcript,
        style: this.style, reasoningEffort: this.reasoningEffort, resolvedReasoningEffort: null,
        provider: null, model: null, tokens: null,
      })
      return
    }
    const targetEffort = decision?.target ?? this.reasoningEffort
    const entry = {
      id: randomUUID(),
      decision,
      runSeq,
      sessionId,
      status: 'pending',
      outcome: 'pending',
      turn,
      manual,
      createdAt,
      controller: new AbortController(),
      style: this.style,
      reasoningEffort: this.reasoningEffort,
      resolvedReasoningEffort: null,
      provider: null,
      model: null,
      tokens: null,
      regenerable: true,
      accessedAt: createdAt,
      transcript: { included: transcript.included, total: transcript.total, chars: transcript.input.length },
    }
    const previous = this.diagnostics.get(sessionId)
    this.entries.set(sessionId, entry)
    this.prune()
    this.putDiagnostic(sessionId, entry)
    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([entry.controller.signal, timeoutSignal])
    let stage = 'route'
    let acquired = false
    let rawUsage = null
    let previewTimer
    let providerAborted = false
    const local = reason => this.publish(entry, localFollowUp(context, policy.clarify), reason)
    try {
      if (decision?.clarify && !manual) {
        this.stats.begin(entry)
        local(decision.clarify)
        return
      }
      const route = this.resolveRoute(session)
      entry.provider = route.provider
      entry.model = route.model
      if (!manual && this.predictHistory) {
        entry.fingerprint = createHash('sha256').update(transcript.input).digest('hex')
        if (previous?.reusable && previous.turn === turn && previous.fingerprint === entry.fingerprint
          && previous.provider === route.provider && previous.model === route.model
          && previous.style === entry.style && previous.reasoningEffort === entry.reasoningEffort
          && previous.reuseUntil > createdAt) {
          entry.cached = true
          entry.reuseUntil = previous.reuseUntil
          entry.resolvedReasoningEffort = previous.resolvedReasoningEffort
          this.publish(entry, previous.text)
          return
        }
      }
      this.stats.begin(entry)
      stage = 'queue'
      await this.acquire(signal)
      acquired = true
      signal.throwIfAborted()
      stage = 'prepare'
      const maxTokens = this.config.adaptiveOutput
        ? ({ high: 2048, max: 4096 }[targetEffort] ?? DEFAULT_CONFIG.maxOutputTokens)
        : this.config.maxOutputTokens
      const prepared = await this.ctx.llm.prepareCall(
        { provider: route.provider, model: route.model, maxTokens },
        signal,
        (controls, model) => configureAuxiliaryCall(controls, model, targetEffort),
      )
      if (!this.isCurrent(sessionId, entry)) return
      signal.throwIfAborted()
      entry.resolvedReasoningEffort = typeof prepared.config?.reasoningEffort === 'string' ? prepared.config.reasoningEffort : null
      stage = 'stream'
      const options = {
        ...prepared.config,
        messages: [{ role: 'user', content: [{ type: 'text', text: transcript.input }] }],
        system: buildSystemPrompt(entry.style, !!policy.clarify),
        sessionId,
        signal,
      }
      let raw = ''
      let finish = null
      for await (const chunk of prepared.stream(options)) {
        if (signal.aborted) throw signal.reason ?? new Error('prediction aborted')
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
          if (chunk.text.trim()) entry.firstTextAt ??= Date.now()
          raw += chunk.text
          clearTimeout(previewTimer)
          // Coalesce adjacent deltas. A second sentence, rejection or error
          // revokes the preview. Only wake clients that opted into previews.
          if (entry.preview) {
            delete entry.preview
            this.wakeWaiters(entry)
          }
          const line = policy.clarify ? null : sentencePreview(raw)
          if (line && !entry.previewedAt) {
            previewTimer = setTimeout(() => {
              if (signal.aborted || !this.isCurrent(sessionId, entry) || entry.status !== 'pending') return
              entry.preview = line
              entry.previewedAt = Date.now()
              this.wakeWaiters(entry, true)
            }, /[吗呢吧嘛]$/u.test(line) ? 40 : 4)
          }
        } else if (chunk.type === 'usage') {
          rawUsage = chunk.usage
          entry.tokens = summarizeUsage(rawUsage)
        } else if (chunk.type === 'finish') finish = chunk.reason
      }
      if (signal.aborted) throw signal.reason ?? new Error('prediction aborted')
      if (!this.isCurrent(sessionId, entry)) return
      if (rawUsage !== null) entry.tokens = summarizeUsage(rawUsage)
      if (finish === null) throw new Error('prediction stream ended without a finish reason')
      if (finish.kind === 'error') throw new Error(finish.failure?.message ?? 'prediction model call failed')
      if (finish.kind === 'aborted') {
        providerAborted = true
        throw new Error(finish.failure?.message ?? 'prediction model call aborted')
      }
      if (finish.kind !== 'stop') {
        if (!skip && !entry.previewedAt && ['max-tokens', 'length'].includes(finish.kind)) local('length')
        else this.skipIfCurrent(sessionId, entry, `finish:${finish.kind}`)
        return
      }
      const text = normalizePrediction(raw)
      if (text === null) {
        const reason = predictionRejectionReason(raw) ?? 'unusable-output'
        if (skip || entry.previewedAt) this.skipIfCurrent(sessionId, entry, reason)
        else local(reason)
        return
      }
      if (policy.clarify && !isClarifyingQuestion(text, policy.clarify)) {
        local('clarification')
        return
      }
      this.publish(entry, text)
      this.info(`ready for session ${sessionId} turn ${turn} in ${entry.completedAt - entry.createdAt}ms; tokens=${entry.tokens?.totalTokens ?? 'n/a'}; effort=${entry.resolvedReasoningEffort ?? 'default'}`)
    } catch (error) {
      if (!this.isCurrent(sessionId, entry)) return
      if (entry.controller?.signal.aborted) return
      if (rawUsage !== null) entry.tokens = summarizeUsage(rawUsage)
      if (stage === 'route') this.stats.begin(entry)
      const timedOut = timeoutSignal.aborted
      entry.status = 'error'
      entry.outcome = timedOut ? 'timeout' : 'error'
      entry.error = errorText(error)
      entry.stage = stage
      // An offline or retired history route may not return any text. Keep
      // the failure visible in diagnostics. Never replace a visible preview.
      if (!entry.previewedAt && !providerAborted && (timedOut || error?.name !== 'AbortError') && !skip && !manual) {
        local(entry.outcome)
      }
      entry.completedAt = Date.now()
      delete entry.controller
      this.warn(`prediction failed for session ${sessionId} turn ${turn} at ${stage}: ${entry.error}`)
    } finally {
      clearTimeout(previewTimer)
      this.stats.update(entry)
      delete entry.preview
      this.wakeWaiters(entry)
      if (acquired) this.release()
    }
  }

  isCurrent(sessionId, entry) {
    return !this.disposed && this.entries.get(sessionId) === entry
  }

  publish(entry, text, localReason = null) {
    if (!this.isCurrent(entry.sessionId, entry)) return
    entry.status = 'ready'
    entry.outcome = 'ready'
    entry.text = text
    entry.localReason = localReason
    entry.completedAt = Date.now()
    if (entry.fingerprint && !localReason) entry.reuseUntil ??= entry.completedAt + 5 * 60000
    delete entry.controller
  }

  skipIfCurrent(sessionId, entry, reason) {
    if (!this.isCurrent(sessionId, entry)) return
    delete entry.controller
    entry.status = 'idle'
    entry.outcome = 'skipped'
    entry.skipped = reason
    entry.completedAt = Date.now()
  }

  // If a provider stalls after punctuation, don't redisplay a provisional
  // sentence on every long-poll timeout.
  hasPreview(entry) {
    return entry?.status === 'pending' && !!entry.preview && Date.now() - entry.previewedAt < 1200
  }

  // Wait on a specific pending run. Bound both lifetime and fan-out. Always
  // re-read the current entry after waking so a replaced result cannot leak.
  async waitForState(sessionId, response, preview = false) {
    const entry = this.entries.get(sessionId)
    if (entry?.status === 'pending' && !(preview && this.hasPreview(entry))) {
      const waiters = entry.waiters ??= new Set()
      if (waiters.size < 4 && !response.destroyed) {
        await new Promise(resolve => {
          const done = () => {
            clearTimeout(timer)
            waiters.delete(done)
            response.off?.('close', done)
            resolve()
          }
          const timer = setTimeout(done, 1500)
          done.preview = preview
          waiters.add(done)
          response.once?.('close', done)
        })
      }
    }
    return this.stateFor(sessionId, preview)
  }

  wakeWaiters(entry, previewOnly = false) {
    for (const done of entry.waiters ?? []) {
      if (!previewOnly || done.preview) done()
    }
    if (!entry.waiters?.size) delete entry.waiters
  }

  /** Browser-facing state for a session. */
  stateFor(sessionId, preview = false) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { enabled: this.enabled, status: 'idle', prediction: null }
    }
    if (!this.enabled) return { enabled: false, status: 'disabled', prediction: null }
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return { enabled: true, status: 'idle', prediction: null }
    entry.accessedAt = Date.now()
    this.entries.delete(sessionId)
    this.entries.set(sessionId, entry)
    if (preview && this.hasPreview(entry)) {
      return {
        enabled: true, status: 'preview',
        prediction: { id: entry.id, text: entry.preview, turn: entry.turn, createdAt: entry.previewedAt },
      }
    }
    if (entry.status === 'ready') {
      return {
        enabled: true,
        status: 'ready',
        prediction: { id: entry.id, text: entry.text, turn: entry.turn, createdAt: entry.completedAt ?? entry.createdAt },
      }
    }
    return { enabled: true, status: entry.status, prediction: null }
  }

  /** Latest run across sessions, including accepted/dismissed/failed outcomes. */
  diagnosticsFor() {
    let latest = null
    for (const entry of this.diagnostics.values()) {
      if (latest === null || entry.runSeq > latest.runSeq) latest = entry
    }
    let view = null
    if (latest !== null) {
      const completed = typeof latest.completedAt === 'number'
      view = {
        sessionId: latest.sessionId,
        turn: latest.turn,
        status: latest.outcome,
        startedAt: latest.createdAt,
        completedAt: completed ? latest.completedAt : null,
        elapsedMs: Math.max(0, (completed ? latest.completedAt : Date.now()) - latest.createdAt),
        firstTextMs: latest.firstTextAt == null ? null : Math.max(0, latest.firstTextAt - latest.createdAt),
        tokens: latest.tokens ?? null,
        contextChars: latest.transcript?.chars ?? null,
        provider: latest.provider ?? null,
        model: latest.model ?? null,
        style: latest.style ?? null,
        reasoningEffort: latest.reasoningEffort ?? null,
        resolvedReasoningEffort: latest.resolvedReasoningEffort ?? null,
        ...(latest.decision ? { dynamicTarget: latest.decision.target, dynamicReason: latest.decision.reason } : {}),
        skipped: latest.skipped ?? null,
        localReason: latest.localReason ?? null,
        ...(latest.cached ? { cached: true } : {}),
        error: latest.error ?? null,
        stage: latest.stage ?? null,
        preview: previewText(latest.text, 90),
        canRegenerate: this.enabled && latest.regenerable === true && latest.outcome !== 'pending' && !this.busy.has(latest.sessionId),
      }
    }
    return {
      enabled: this.enabled,
      style: this.style,
      reasoningEffort: this.reasoningEffort,
      stats: this.stats.summary(),
      latest: view,
    }
  }

  /**
   * Read a stored/live session snapshot without activating its Agent, and
   * reconstruct the transcript ending in its latest settled assistant reply.
   * @param {string} sessionId - session identity.
   * @returns {Promise<{ session: any, turn: number } | null>} null when unavailable, empty, or unsettled.
   */
  async loadHistoricalTurn(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    let observation
    try {
      const query = typeof this.ctx.get === 'function' ? this.ctx.get('sessionQuery') : this.ctx.sessionQuery
      if (typeof query?.observeSession !== 'function') return null
      observation = await query.observeSession(sessionId, { projectionMode: 'none' })
      const header = observation?.header ?? {}
      if (header.origin === 'subagent') return null
      let events = observation?.events
      if (!Array.isArray(events)) {
        const data = observation?.data
        events = data !== undefined && data !== null && typeof data.readEvents === 'function' ? await data.readEvents() : []
      }
      const history = reconstructTranscript(events)
      if (history === null) return null
      const session = {
        id: sessionId,
        seq: Number.isInteger(observation?.data?.seq) ? observation.data.seq : history.seq,
        header,
        requestHeader: () => history.route === null ? undefined : { config: { ...history.route } },
        deriveMessages: () => history.messages,
        _dcpGoal: history.goal,
      }
      return { session, turn: history.turn }
    } catch (error) {
      const code = error?.code
      if (code !== 'SESSION_QUERY_SESSION_NOT_FOUND' && !/not found/i.test(errorText(error))) {
        this.info(`could not read stored history for ${sessionId}: ${errorText(error)}`)
      }
      return null
    } finally {
      try { observation?.[Symbol.dispose]?.() } catch { /* lease cleanup */ }
    }
  }

  /**
   * On-demand prediction for a conversation that has just been opened or was
   * restored without an entry (e.g. a previous conversation). Automatic and
   * idempotent: an existing active entry, a running turn, or a turn already
   * attempted/dismissed in the recent session cache is left untouched.
   * @param {string} sessionId - opened session identity.
   */
  async ensurePrediction(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, error: 'sessionId is required' }
    if (!this.enabled || this.disposed) return { ok: true, action: 'disabled' }
    if (this.busy.has(sessionId)) return { ok: true, action: 'busy' }
    const active = this.entries.get(sessionId)
    if (active !== undefined && (active.status === 'pending' || active.status === 'ready')) return { ok: true, action: 'existing' }
    if (this.handled.has(sessionId)) return { ok: true, action: 'handled' }
    if (this.reads.has(sessionId)) return { ok: true, action: 'loading' }
    const live = this.live.get(sessionId)
    if (!live && !this.predictHistory) return { ok: true, action: 'disabled' }
    const session = live?.ref.deref()
    const transcript = session && this.transcriptFor(session)
    let loaded
    if (transcript) {
      loaded = { session, turn: live.turn }
    } else {
      const ticket = this.beginRead(sessionId)
      loaded = await this.loadHistoricalTurn(sessionId)
      if (!this.finishRead(sessionId, ticket, loaded)) return { ok: true, action: 'none' }
    }
    if (!loaded || this.disposed || !this.enabled || this.busy.has(sessionId)
      || this.handled.has(sessionId) || this.entries.has(sessionId)) return { ok: true, action: 'none' }
    void this.generate(loaded.session, loaded.turn, false, transcript).catch(error => this.warn('on-demand prediction failed to start', error))
    return { ok: true, action: 'started' }
  }

  /** New turns, settings, disposal and newer reads revoke the ticket. */
  beginRead(id) {
    const ticket = Symbol()
    this.reads.set(id, ticket)
    return ticket
  }

  finishRead(id, ticket, loaded) {
    if (this.reads.get(id) !== ticket) return false
    this.reads.delete(id)
    const live = this.live.get(id)
    // A session can be released before its last turn reaches storage.
    // Keep the known turn as a lower bound even after losing its live ref.
    const knownTurn = live?.turn ?? this.diagnostics.get(id)?.turn
    if (loaded && Number.isInteger(knownTurn) && loaded.turn < knownTurn) return false
    if (loaded && live && loaded.turn > live.turn) this.live.delete(id)
    return true
  }

  /**
   * Explicitly regenerate the latest suggestion from the current stored/live
   * history for a session. Unlike ensurePrediction this ignores the automatic
   * handled marker, but still refuses while a model turn is running.
   * @param {string} [sessionId] - target session; defaults to the latest diagnostic's session.
   * @param {string} [predictionId] - optional expected ready suggestion id.
   */
  async regenerate(sessionId, predictionId) {
    if (!this.enabled || this.disposed) return { ok: false, reason: 'disabled' }
    let target = typeof sessionId === 'string' ? sessionId : ''
    if (target === '') {
      let latest = null
      for (const entry of this.diagnostics.values()) {
        if (latest === null || entry.runSeq > latest.runSeq) latest = entry
      }
      target = typeof latest?.sessionId === 'string' ? latest.sessionId : ''
    }
    if (target === '') return { ok: false, reason: 'no-record' }
    if (this.busy.has(target)) return { ok: false, reason: 'running' }
    // A caller can bind a request to one ready suggestion. Check it again after
    // reading history in case the suggestion was dismissed or replaced.
    const matches = () => {
      const entry = this.entries.get(target)
      return predictionId === undefined || (entry?.status === 'ready' && predictionId === entry.id)
    }
    if (!matches()) return { ok: false, reason: 'stale' }
    const ticket = this.beginRead(target)
    const loaded = await this.loadHistoricalTurn(target)
    if (!this.finishRead(target, ticket, loaded)) return { ok: false, reason: 'superseded' }
    if (!matches()) return { ok: false, reason: 'stale' }
    if (loaded === null) return { ok: false, reason: 'no-history' }
    if (!this.enabled || this.disposed) return { ok: false, reason: 'disabled' }
    if (this.busy.has(target)) return { ok: false, reason: 'running' }
    const existing = this.entries.get(target)
    if (existing !== undefined) this.invalidate(target, 'regenerated')
    void this.generate(loaded.session, loaded.turn, true).catch(error => this.warn('regenerated prediction failed to start', error))
    return { ok: true, action: 'started', sessionId: target }
  }

  /**
   * Consume (accept) a ready suggestion. A stale id is refused so another tab's
   * newer suggestion cannot be accepted by accident.
   */
  accept(sessionId, predictionId) {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return { ok: false, reason: 'missing' }
    if (entry.status !== 'ready' || entry.id !== predictionId) return { ok: false, reason: 'stale' }
    this.reads.delete(sessionId)
    entry.outcome = 'accepted'
    this.stats.update(entry)
    if (typeof entry.completedAt !== 'number') entry.completedAt = Date.now()
    delete entry.controller
    this.entries.delete(sessionId)
    return { ok: true }
  }

  /**
   * Dismiss a suggestion, or cancel a pending generation. Omitting the id
   * dismisses whatever is current for this session.
   */
  dismiss(sessionId, predictionId) {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return { ok: true, already: true }
    if (typeof predictionId === 'string' && predictionId !== '' && entry.id !== predictionId) {
      return { ok: false, reason: 'stale' }
    }
    if (entry.outcome === 'pending' || entry.outcome === 'ready') {
      this.reads.delete(sessionId)
      entry.outcome = 'dismissed'
      this.stats.update(entry)
      if (typeof entry.completedAt !== 'number') entry.completedAt = Date.now()
    }
    this.entries.delete(sessionId)
    this.abortEntry(entry, 'dismissed')
    delete entry.controller
    return { ok: true }
  }

  feedback({ sessionId, predictionId, action, at }) {
    const entry = this.diagnostics.get(sessionId)
    if (!entry || entry.id !== predictionId) return false
    return action === 'shown' && this.stats.shown(entry, at)
  }

  /** Stored preferences projected for API/diagnostics. */
  preferences() {
    const predictionRoute = this.predictionRoute
    return {
      enabled: this.enabled, style: this.style, reasoningEffort: this.reasoningEffort, predictHistory: this.predictHistory,
      ...(predictionRoute ? { predictionRoute } : {}),
    }
  }

  /** Persist and apply any preference change as one atomic refresh. */
  async applyPreferences(patch = {}) {
    const selecting = Object.hasOwn(patch, 'predictionRoute')
    const route = modelRoute(patch.predictionRoute)
    if (selecting && patch.predictionRoute !== null) {
      if (!route || !Object.keys(patch.predictionRoute).every(key => key === 'provider' || key === 'model')) {
        throw Object.assign(new Error('invalid prediction model'), { status: 400 })
      }
      const catalog = await this.modelCatalog()
      if (!catalog.models.some(item => sameModel(item,route))) {
        throw Object.assign(new Error('prediction model unavailable'), { status: 400 })
      }
      if (this.disposed) throw Object.assign(new Error('plugin disposed'), { status: 409 })
    }
    const nextRoute = selecting ? route : this.routeOverride
    const modelChanged = selecting && !sameModel(route,this.predictionRoute)
    const nextEnabled = patch.enabled === undefined ? this.enabled : patch.enabled
    const nextStyle = patch.style === undefined ? this.style : patch.style
    const nextEffort = patch.reasoningEffort === undefined ? this.reasoningEffort : normalizeReasoningEffort(patch.reasoningEffort)
    const enabledChanged = nextEnabled !== this.enabled
    const preferencesChanged = modelChanged || nextStyle !== this.style || nextEffort !== this.reasoningEffort
    const nextHistory = patch.predictHistory ?? this.predictHistory
    if (!enabledChanged && !preferencesChanged && nextHistory === this.predictHistory) return this.preferences()
    writeStoredSettings({
      enabled: nextEnabled, style: nextStyle, reasoningEffort: nextEffort, predictHistory: nextHistory,
      predictionRoute: nextRoute,
    })
    this.routeOverride = nextRoute
    this.predictHistory = nextHistory
    this.enabled = nextEnabled
    this.style = nextStyle
    this.reasoningEffort = nextEffort
    this.reads.clear()
    for (const d of this.diagnostics.values()) delete d.reusable
    if (!nextHistory) {
      for (const [id, entry] of this.entries) {
        if (!this.live.has(id) && !entry.manual && ['pending', 'ready'].includes(entry.status)) {
          this.handled.delete(id)
          this.invalidate(id, 'disabled')
        }
      }
    }
    if (!nextEnabled || preferencesChanged) {
      // Only an idle, visible composer may request a replacement. Preserve
      // accepted, dismissed and declined markers across preference changes.
      for (const entry of this.entries.values()) {
        if (entry.status === 'ready' || entry.status === 'pending') this.handled.delete(entry.sessionId)
      }
      this.clearEntries(nextEnabled ? 'preferences changed' : 'disabled')
    }
    return this.preferences()
  }

  /** Persist the enabled preference. */
  async setEnabled(next) {
    if (typeof next !== 'boolean') throw new TypeError('enabled must be a boolean')
    await this.applyPreferences({ enabled: next })
    return next
  }

  /** Persist the prediction style, refreshing ready/pending suggestions. */
  async setStyle(next) {
    if (!STYLE_IDS.includes(next)) throw new TypeError('style must be one of ' + STYLE_IDS.join(', '))
    await this.applyPreferences({ style: next })
    return next
  }

  /** Persist the reasoning-effort preference, refreshing ready/pending suggestions. */
  async setReasoningEffort(next) {
    if (next !== 'dynamic' && !REASONING_EFFORT_IDS.includes(next)) throw new TypeError('reasoningEffort must be one of ' + REASONING_EFFORT_IDS.join(', '))
    await this.applyPreferences({ reasoningEffort: next })
    return this.reasoningEffort
  }

  /** Abort pending calls and drop cached suggestions. */
  clearEntries(reason) {
    for (const sessionId of [...this.entries.keys()]) this.invalidate(sessionId, reason)
    this.entries.clear()
  }
}
