/**
 * Host-side Composer prediction service.
 *
 * Lifecycle:
 *  - a completed top-level turn starts at most one auxiliary model call;
 *  - a new turn, a dismissal, disposal, or disabling cancels/clears it;
 *  - the latest suggestion is kept in memory only (never appended to the Session log);
 *  - the browser reads the small per-session state and consumes a suggestion on
 *    accept or dismiss.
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
} from './prompt.js'

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  maxOutputTokens: 1024,
  timeoutMs: 20000,
  maxContextChars: 16000,
  provider: '',
  model: '',
  style: DEFAULT_STYLE,
})

/**
 * The in-app toggle is plugin-owned state, not profile configuration: the
 * bundle row stays untouched, so the switch never rewrites the user's
 * `cordis.patch.yml`. The row config's `enabled` remains the default until the
 * user flips the switch once.
 * @returns absolute path of this plugin's small preference file.
 */
function settingsPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'composer-predictions', 'settings.json')
}

/** @returns stored toggle/style preferences; fields are undefined when never set. */
function readStoredSettings() {
  try {
    const file = settingsPath()
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return {
      enabled: typeof parsed?.enabled === 'boolean' ? parsed.enabled : undefined,
      style: STYLE_IDS.includes(parsed?.style) ? parsed.style : undefined,
    }
  } catch {
    return {}
  }
}

/** Persist preferences atomically. @param settings - complete stored preference pair. */
function writeStoredSettings({ enabled, style }) {
  const file = settingsPath()
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ enabled, style }, null, 2), 'utf8')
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
  })
}

/** Pick the least expensive supported reasoning effort for a background suggestion. */
function configureAuxiliaryCall(controls, model) {
  const efforts = Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : []
  if (efforts.length === 0) return controls
  const preferred = efforts.find(effort => /^(?:off|none|disabled|minimal|low)$/i.test(String(effort?.id ?? ''))) ?? efforts[0]
  const id = preferred?.id
  return id === undefined ? controls : { ...controls, reasoningEffort: id }
}

function errorText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

export class PredictionService {
  /**
   * @param {any} ctx - Host-owned context carrying webServer, llm and event buses.
   * @param {ReturnType<typeof normalizeConfig>} config - resolved plugin policy.
   */
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    const stored = readStoredSettings()
    this.enabled = stored.enabled === undefined ? config.enabled : stored.enabled
    this.style = normalizeStyle(stored.style === undefined ? config.style : stored.style)
    this.entries = new Map()
    this.disposed = false
    /** @type {Array<() => void>} */
    this.offs = []
  }

  /** Subscribe to session lifecycle. @param {() => void} onActivity - optional wake-up for diagnostics. */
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
        this.invalidate(session?.id)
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

  /** Consume a durable turn boundary. */
  onSessionEvent(session, event) {
    if (this.disposed || session === undefined || event === undefined) return
    if (event.type === 'turn/start') {
      this.invalidate(session.id)
      return
    }
    if (event.type !== 'turn/end') return
    this.invalidate(session.id)
    if (!this.enabled) return
    if (event.data?.reason?.kind !== 'completed') return
    if (session.header?.origin === 'subagent') return
    // The host owns browser-only state; a side/rewind/ordinary thread can all be predicted.
    void this.generate(session, event.data.turn).catch(error => {
      this.warn('prediction task failed before it could start', error)
    })
  }

  /** Abort and remove the current entry for a session. */
  invalidate(sessionId) {
    if (typeof sessionId !== 'string') return
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return
    this.entries.delete(sessionId)
    this.abortEntry(entry, 'superseded')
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
    if ((typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') && this.ctx.get('agentDefaultModel') !== undefined) {
      try {
        const selection = this.ctx.get('agentDefaultModel').currentSelection()
        if (typeof provider !== 'string' || provider === '') provider = selection?.provider
        if (typeof model !== 'string' || model === '') model = selection?.model
      } catch { /* fall through to the route error */ }
    }
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
      throw new Error('no model route is available for the prediction call')
    }
    return { provider, model }
  }

  /**
   * Generate one prediction for a just-completed turn.
   * @param {any} session - live Session instance.
   * @param {number} turn - turn number that just ended.
   */
  async generate(session, turn) {
    const sessionId = session.id
    const route = this.resolveRoute(session)
    const transcript = buildPredictionInput(
      typeof session.deriveMessages === 'function' ? session.deriveMessages() : [],
      this.config.maxContextChars,
    )
    if (transcript === null) {
      this.entries.set(sessionId, {
        id: randomUUID(), status: 'idle', turn, baseSeq: session.seq, createdAt: Date.now(), skipped: 'no visible assistant turn',
      })
      return
    }
    const entry = {
      id: randomUUID(),
      status: 'pending',
      turn,
      baseSeq: session.seq,
      createdAt: Date.now(),
      controller: new AbortController(),
      route,
      style: this.style,
      // Kept only so a style change can refresh the suggestion from the same
      // completed reply without waiting for another turn to end.
      session,
      transcript: { included: transcript.included, total: transcript.total, chars: transcript.input.length },
    }
    this.entries.set(sessionId, entry)
    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([entry.controller.signal, timeoutSignal])
    let stage = 'prepare'
    try {
      const prepared = await this.ctx.llm.prepareCall(
        { provider: route.provider, model: route.model, maxTokens: this.config.maxOutputTokens },
        signal,
        configureAuxiliaryCall,
      )
      stage = 'stream'
      const options = {
        ...prepared.config,
        messages: [{ role: 'user', content: [{ type: 'text', text: transcript.input }] }],
        system: buildSystemPrompt(entry.style),
        sessionId: session.id,
        signal,
      }
      let raw = ''
      let finish = null
      for await (const chunk of prepared.stream(options)) {
        if (signal.aborted) throw signal.reason ?? new Error('prediction aborted')
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
        else if (chunk.type === 'finish') finish = chunk.reason
      }
      if (signal.aborted) throw signal.reason ?? new Error('prediction aborted')
      if (finish === null) throw new Error('prediction stream ended without a finish reason')
      if (finish.kind === 'error') throw new Error(finish.failure?.message ?? 'prediction model call failed')
      if (finish.kind === 'aborted') throw new Error(finish.failure?.message ?? 'prediction model call aborted')
      if (finish.kind !== 'stop') {
        this.skipIfCurrent(sessionId, entry, `finish:${finish.kind}`)
        return
      }
      const text = normalizePrediction(raw)
      if (text === null) {
        this.skipIfCurrent(sessionId, entry, 'model returned no suggestion')
        return
      }
      if (!this.isCurrent(sessionId, entry)) return
      entry.status = 'ready'
      entry.text = text
      entry.completedAt = Date.now()
      delete entry.controller
      this.info(`ready for session ${sessionId} turn ${turn} in ${entry.completedAt - entry.createdAt}ms`)
    } catch (error) {
      if (!this.isCurrent(sessionId, entry)) return
      if (entry.controller?.signal.aborted) return
      entry.status = 'error'
      entry.error = timeoutSignal.aborted ? 'timeout' : errorText(error)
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

  /**
   * Consume (accept) a ready suggestion. A stale id is refused so another tab's
   * newer suggestion cannot be accepted by accident.
   */
  accept(sessionId, predictionId) {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return { ok: false, reason: 'missing' }
    if (entry.status !== 'ready' || entry.id !== predictionId) return { ok: false, reason: 'stale' }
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
    this.entries.delete(sessionId)
    this.abortEntry(entry, 'dismissed')
    return { ok: true }
  }

  /**
   * Persist the enabled preference in plugin-owned storage.
   * @param next - requested value.
   * @returns the stored value.
   */
  async setEnabled(next) {
    if (typeof next !== 'boolean') throw new TypeError('enabled must be a boolean')
    writeStoredSettings({ enabled: next, style: this.style })
    this.enabled = next
    if (!next) this.clearEntries('disabled')
    return next
  }

  /**
   * Persist the prediction style. A suggestion already ready or being
   * generated for the last completed reply is rebuilt under the new style, so
   * switching styles while idle refreshes the visible hint instead of leaving
   * the composer blank until the user sends another message. Style switches
   * with no suggestion present only affect the next completed reply.
   * @param next - balanced or proactive.
   * @returns the stored style id.
   */
  async setStyle(next) {
    if (!STYLE_IDS.includes(next)) throw new TypeError('style must be one of ' + STYLE_IDS.join(', '))
    writeStoredSettings({ enabled: this.enabled, style: next })
    if (this.style !== next) {
      const refreshes = []
      if (this.enabled) {
        for (const entry of this.entries.values()) {
          if (entry.session !== undefined && (entry.status === 'ready' || entry.status === 'pending')) {
            refreshes.push({ session: entry.session, turn: entry.turn })
          }
        }
      }
      this.style = next
      this.clearEntries('style changed')
      for (const { session, turn } of refreshes) {
        if (this.disposed || !this.enabled) break
        // generate() installs its pending entry synchronously, before its
        // first await, so a second style switch sees and supersedes this call.
        void this.generate(session, turn).catch(error => {
          this.warn('could not refresh the prediction for the new style', error)
        })
      }
    }
    return next
  }

  /** Abort pending calls and drop cached suggestions. */
  clearEntries(reason) {
    for (const entry of this.entries.values()) this.abortEntry(entry, reason)
    this.entries.clear()
  }
}
