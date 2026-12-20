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
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  DEFAULT_STYLE,
  STYLE_IDS,
  buildPredictionInput,
  buildSystemPrompt,
  normalizePrediction,
  normalizeStyle,
  predictionRejectionReason,
} from './prompt.js'
import { applyGoalChange, extractGoalFromEvents, reconstructTranscript } from './history.js'

export const REASONING_EFFORT_IDS = Object.freeze(['auto', 'low', 'medium', 'high', 'max'])
export const DEFAULT_REASONING_EFFORT = 'auto'

/** Coerce a stored/config value into a supported prediction reasoning preference. */
export function normalizeReasoningEffort(value) {
  return REASONING_EFFORT_IDS.includes(value) ? value : DEFAULT_REASONING_EFFORT
}

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  maxOutputTokens: 1024,
  timeoutMs: 20000,
  maxContextChars: 16000,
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

/** @returns stored preferences; fields are undefined when never set. */
function readStoredSettings() {
  try {
    const file = settingsPath()
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return {
      enabled: typeof parsed?.enabled === 'boolean' ? parsed.enabled : undefined,
      style: STYLE_IDS.includes(parsed?.style) ? parsed.style : undefined,
      reasoningEffort: REASONING_EFFORT_IDS.includes(parsed?.reasoningEffort) ? parsed.reasoningEffort : undefined,
    }
  } catch {
    return {}
  }
}

/** Persist preferences atomically. @param settings - complete stored preference triple. */
function writeStoredSettings({ enabled, style, reasoningEffort }) {
  const file = settingsPath()
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ enabled, style, reasoningEffort }, null, 2), 'utf8')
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
  if (preference === 'auto') {
    return ids.find(id => /^(?:off|none|disabled|minimal|low)$/i.test(id)) ?? ids[0]
  }
  const ranked = ids.map(id => ({ id, rank: effortRank(id) })).filter(entry => entry.rank !== null)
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
    this.ensuring = new Set()
    this.disposed = false
    /** @type {Array<() => void>} */
    this.offs = []
  }

  /** Subscribe to session lifecycle. */
  start() {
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
          this.handled.delete(sessionId)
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
    this.handled.clear()
    this.goals.clear()
    this.ensuring.clear()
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

  /** Consume a durable turn boundary and goal changes. */
  onSessionEvent(session, event) {
    if (this.disposed || session === undefined || event === undefined) return
    if (event.type === 'goal/change') {
      if (typeof session.id === 'string') {
        this.goals.set(session.id, applyGoalChange(this.goals.get(session.id) ?? null, event.data))
      }
      return
    }
    if (event.type === 'turn/start') {
      if (typeof session.id === 'string') this.busy.add(session.id)
      this.invalidate(session.id, 'superseded')
      return
    }
    if (event.type !== 'turn/end') return
    if (typeof session.id === 'string') this.busy.delete(session.id)
    this.invalidate(session.id, 'superseded')
    if (!this.enabled) return
    if (event.data?.reason?.kind !== 'completed') return
    if (session.header?.origin === 'subagent') return
    // The host owns browser-only state; a side/rewind/ordinary thread can all be predicted.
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
    this.abortEntry(entry, reason)
    if (entry.outcome === 'pending' || entry.outcome === 'ready') {
      entry.outcome = reason === 'disabled' || reason === 'disposed' ? 'cancelled' : 'superseded'
      if (typeof entry.completedAt !== 'number') entry.completedAt = Date.now()
    }
  }

  abortEntry(entry, reason) {
    if (entry.controller !== undefined && !entry.controller.signal.aborted) {
      try { entry.controller.abort(new Error(reason)) } catch { /* contained */ }
    }
  }

  resolveRoute(session) {
    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const headerConfig = header?.config
    let provider = headerConfig?.provider
    let model = headerConfig?.model
    if (this.config.provider !== '' && this.config.model !== '') {
      provider = this.config.provider
      model = this.config.model
    }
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
    this.goals.set(sessionId, goal)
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

  /**
   * Generate one prediction for a settled reply.
   * @param {any} session - live Session, or a read-only snapshot adapter.
   * @param {number} turn - turn number that just ended.
   */
  async generate(session, turn) {
    const sessionId = session?.id
    if (this.disposed || typeof sessionId !== 'string' || sessionId === '') return
    if (typeof turn === 'number') this.handled.set(sessionId, turn)
    const createdAt = Date.now()
    const runSeq = ++this.runSeq
    const transcript = buildPredictionInput(
      typeof session.deriveMessages === 'function' ? session.deriveMessages() : [],
      this.config.maxContextChars,
      { goal: this.goalForSession(session) },
    )
    if (transcript === null) {
      this.putDiagnostic(sessionId, {
        runSeq, sessionId, turn, createdAt, completedAt: Date.now(), outcome: 'skipped',
        skipped: 'no-visible-reply', status: 'idle', regenerable: false,
        style: this.style, reasoningEffort: this.reasoningEffort, resolvedReasoningEffort: null,
        provider: null, model: null, tokens: null,
      })
      return
    }
    let route
    try {
      route = this.resolveRoute(session)
    } catch (error) {
      const now = Date.now()
      this.putDiagnostic(sessionId, {
        runSeq, sessionId, turn, createdAt, completedAt: now, outcome: 'error', stage: 'route',
        error: errorText(error), status: 'error', regenerable: true,
        style: this.style, reasoningEffort: this.reasoningEffort, resolvedReasoningEffort: null,
        provider: null, model: null, tokens: null,
      })
      this.warn(`no route for session ${sessionId} turn ${turn}: ${errorText(error)}`)
      return
    }
    const entry = {
      id: randomUUID(),
      runSeq,
      sessionId,
      status: 'pending',
      outcome: 'pending',
      turn,
      baseSeq: session.seq,
      createdAt,
      controller: new AbortController(),
      route,
      style: this.style,
      reasoningEffort: this.reasoningEffort,
      resolvedReasoningEffort: null,
      provider: route.provider,
      model: route.model,
      tokens: null,
      regenerable: true,
      // Kept only so preference changes can refresh from the same reply without
      // waiting for another turn to end.
      session,
      transcript: { included: transcript.included, total: transcript.total, chars: transcript.input.length },
    }
    this.entries.set(sessionId, entry)
    this.putDiagnostic(sessionId, entry)
    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([entry.controller.signal, timeoutSignal])
    let stage = 'prepare'
    let rawUsage = null
    try {
      const prepared = await this.ctx.llm.prepareCall(
        { provider: route.provider, model: route.model, maxTokens: this.config.maxOutputTokens },
        signal,
        (controls, model) => configureAuxiliaryCall(controls, model, entry.reasoningEffort),
      )
      if (!this.isCurrent(sessionId, entry)) return
      entry.resolvedReasoningEffort = typeof prepared.config?.reasoningEffort === 'string' ? prepared.config.reasoningEffort : null
      stage = 'stream'
      const options = {
        ...prepared.config,
        messages: [{ role: 'user', content: [{ type: 'text', text: transcript.input }] }],
        system: buildSystemPrompt(entry.style),
        sessionId,
        signal,
      }
      let raw = ''
      let finish = null
      for await (const chunk of prepared.stream(options)) {
        if (signal.aborted) throw signal.reason ?? new Error('prediction aborted')
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
        else if (chunk.type === 'usage') {
          rawUsage = chunk.usage
          entry.tokens = summarizeUsage(rawUsage)
        } else if (chunk.type === 'finish') finish = chunk.reason
      }
      if (signal.aborted) throw signal.reason ?? new Error('prediction aborted')
      if (!this.isCurrent(sessionId, entry)) return
      if (rawUsage !== null) entry.tokens = summarizeUsage(rawUsage)
      if (finish === null) throw new Error('prediction stream ended without a finish reason')
      if (finish.kind === 'error') throw new Error(finish.failure?.message ?? 'prediction model call failed')
      if (finish.kind === 'aborted') throw new Error(finish.failure?.message ?? 'prediction model call aborted')
      if (finish.kind !== 'stop') {
        this.skipIfCurrent(sessionId, entry, `finish:${finish.kind}`)
        return
      }
      const text = normalizePrediction(raw)
      if (text === null) {
        this.skipIfCurrent(sessionId, entry, predictionRejectionReason(raw) ?? 'unusable-output')
        return
      }
      if (!this.isCurrent(sessionId, entry)) return
      entry.status = 'ready'
      entry.outcome = 'ready'
      entry.text = text
      entry.completedAt = Date.now()
      delete entry.controller
      this.info(`ready for session ${sessionId} turn ${turn} in ${entry.completedAt - entry.createdAt}ms; tokens=${entry.tokens?.totalTokens ?? 'n/a'}; effort=${entry.resolvedReasoningEffort ?? 'default'}`)
    } catch (error) {
      if (!this.isCurrent(sessionId, entry)) return
      if (entry.controller?.signal.aborted) return
      if (rawUsage !== null) entry.tokens = summarizeUsage(rawUsage)
      const timedOut = timeoutSignal.aborted
      entry.status = 'error'
      entry.outcome = timedOut ? 'timeout' : 'error'
      entry.error = errorText(error)
      entry.stage = stage
      entry.completedAt = Date.now()
      delete entry.controller
      this.warn(`prediction failed for session ${sessionId} turn ${turn} at ${stage}: ${entry.error}`)
    }
  }

  isCurrent(sessionId, entry) {
    return !this.disposed && this.entries.get(sessionId) === entry
  }

  skipIfCurrent(sessionId, entry, reason) {
    if (!this.isCurrent(sessionId, entry)) return
    delete entry.controller
    entry.status = 'idle'
    entry.outcome = 'skipped'
    entry.skipped = reason
    entry.completedAt = Date.now()
  }

  /** Browser-facing state for a session. */
  stateFor(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { enabled: this.enabled, status: 'idle', prediction: null }
    }
    if (!this.enabled) return { enabled: false, status: 'disabled', prediction: null }
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return { enabled: true, status: 'idle', prediction: null }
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
        tokens: latest.tokens ?? null,
        provider: latest.provider ?? null,
        model: latest.model ?? null,
        style: latest.style ?? null,
        reasoningEffort: latest.reasoningEffort ?? null,
        resolvedReasoningEffort: latest.resolvedReasoningEffort ?? null,
        skipped: latest.skipped ?? null,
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
    const query = typeof this.ctx.get === 'function' ? this.ctx.get('sessionQuery') : this.ctx.sessionQuery
    if (query === undefined || query === null || typeof query.observeSession !== 'function') return null
    let observation
    try {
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
   * attempted/dismissed in this Host lifetime is left untouched.
   * @param {string} sessionId - opened session identity.
   */
  async ensurePrediction(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, error: 'sessionId is required' }
    if (!this.enabled) return { ok: true, action: 'disabled' }
    if (this.busy.has(sessionId)) return { ok: true, action: 'busy' }
    const active = this.entries.get(sessionId)
    if (active !== undefined && (active.status === 'pending' || active.status === 'ready')) return { ok: true, action: 'existing' }
    if (this.ensuring.has(sessionId)) return { ok: true, action: 'loading' }
    this.ensuring.add(sessionId)
    try {
      const loaded = await this.loadHistoricalTurn(sessionId)
      if (loaded === null) return { ok: true, action: 'none' }
      if (!this.enabled || this.disposed) return { ok: true, action: 'disabled' }
      if (this.busy.has(sessionId)) return { ok: true, action: 'busy' }
      const current = this.entries.get(sessionId)
      if (current !== undefined && (current.status === 'pending' || current.status === 'ready')) return { ok: true, action: 'existing' }
      if (this.handled.get(sessionId) === loaded.turn) return { ok: true, action: 'handled' }
      void this.generate(loaded.session, loaded.turn).catch(error => this.warn('on-demand prediction failed to start', error))
      return { ok: true, action: 'started' }
    } finally {
      this.ensuring.delete(sessionId)
    }
  }

  /**
   * Explicitly regenerate the latest suggestion from the current stored/live
   * history for a session. Unlike ensurePrediction this ignores the automatic
   * handled marker, but still refuses while a model turn is running.
   * @param {string} [sessionId] - target session; defaults to the latest diagnostic's session.
   */
  async regenerate(sessionId) {
    if (!this.enabled) return { ok: false, reason: 'disabled' }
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
    const loaded = await this.loadHistoricalTurn(target)
    if (loaded === null) return { ok: false, reason: 'no-history' }
    if (!this.enabled) return { ok: false, reason: 'disabled' }
    if (this.busy.has(target)) return { ok: false, reason: 'running' }
    const existing = this.entries.get(target)
    if (existing !== undefined) this.invalidate(target, 'regenerated')
    void this.generate(loaded.session, loaded.turn).catch(error => this.warn('regenerated prediction failed to start', error))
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
    entry.outcome = 'accepted'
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
      entry.outcome = 'dismissed'
      if (typeof entry.completedAt !== 'number') entry.completedAt = Date.now()
    }
    this.entries.delete(sessionId)
    this.abortEntry(entry, 'dismissed')
    return { ok: true }
  }

  /** Stored preferences projected for API/diagnostics. */
  preferences() {
    return { enabled: this.enabled, style: this.style, reasoningEffort: this.reasoningEffort }
  }

  /** Persist and apply any preference change as one atomic refresh. */
  async applyPreferences(patch = {}) {
    const nextEnabled = patch.enabled === undefined ? this.enabled : patch.enabled
    const nextStyle = patch.style === undefined ? this.style : patch.style
    const nextEffort = patch.reasoningEffort === undefined ? this.reasoningEffort : patch.reasoningEffort
    const enabledChanged = nextEnabled !== this.enabled
    const preferencesChanged = nextStyle !== this.style || nextEffort !== this.reasoningEffort
    if (!enabledChanged && !preferencesChanged) return this.preferences()
    writeStoredSettings({ enabled: nextEnabled, style: nextStyle, reasoningEffort: nextEffort })
    const refreshes = []
    if (preferencesChanged && nextEnabled) {
      for (const entry of this.entries.values()) {
        if (entry.session !== undefined && (entry.status === 'ready' || entry.status === 'pending')) {
          refreshes.push({ session: entry.session, turn: entry.turn })
        }
      }
    }
    const wasEnabled = this.enabled
    this.enabled = nextEnabled
    this.style = nextStyle
    this.reasoningEffort = nextEffort
    if (!nextEnabled) {
      this.clearEntries('disabled')
    } else if (preferencesChanged) {
      this.clearEntries('preferences changed')
      for (const { session, turn } of refreshes) {
        if (this.disposed || !this.enabled) break
        // generate() installs its pending entry synchronously, before its first
        // await, so a later change sees and supersedes this call.
        void this.generate(session, turn).catch(error => {
          this.warn('could not refresh the prediction for updated preferences', error)
        })
      }
    } else if (enabledChanged && !wasEnabled) {
      // Enabling does not regenerate a suggestion cancelled earlier; the client
      // nudges watchers so an on-demand ensure can fill sessions without one.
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
    if (!REASONING_EFFORT_IDS.includes(next)) throw new TypeError('reasoningEffort must be one of ' + REASONING_EFFORT_IDS.join(', '))
    await this.applyPreferences({ reasoningEffort: next })
    return next
  }

  /** Abort pending calls and drop cached suggestions. */
  clearEntries(reason) {
    for (const sessionId of [...this.entries.keys()]) this.invalidate(sessionId, reason)
    this.entries.clear()
  }
}
