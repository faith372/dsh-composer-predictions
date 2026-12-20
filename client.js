/**
 * Composer predictions — browser half.
 *
 * The suggestion is rendered through the built-in composer's own slots:
 *  - conversation.input.placeholder paints the ghost text inside the empty,
 *    editable Lexical input (host typography, single-line ellipsis);
 *  - conversation.composer.dock hosts a headless controller (no visible row)
 *    that binds Tab/Esc, watches running/draft state, and renders only a
 *    visually hidden live region;
 *  - settings.general.group adds the General → Composer predictions toggle.
 *
 * The placeholder chain entry is registered only while a suggestion is
 * actually visible: chain selectors are pure functions of the owner props and
 * run on the owner's renders, so a registration change is what makes the
 * composer re-elect the entry at the moment a prediction becomes ready.
 */
window.__ModuleLoader__.load({
  id: 'dsh-composer-predictions',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { Fragment, useCallback, useEffect, useId, useRef, useSyncExternalStore } = React

    const API = '/api/dsh-composer-predictions'
    const NS = 'composer-predictions'
    const STYLE_ATTR = 'data-dsh-composer-predictions'
    const IDLE_SESSION = Object.freeze({ loaded: false, enabled: true, status: 'idle', prediction: null, error: null })
    const STYLE_OPTIONS = Object.freeze(['balanced', 'proactive'])
    const normalizeStyle = value => STYLE_OPTIONS.includes(value) ? value : 'balanced'
    const SETTINGS_INITIAL = Object.freeze({ loaded: false, enabled: true, style: 'balanced', saving: false, error: false })
    const DICT = {
      zh: {
        'settings.group': '输入框预测',
        'settings.title': '启用输入框预测',
        'settings.description': '助手回复结束后，用当前会话的模型额外预测你的下一句，并在空输入框内以灰字显示。按 Tab 接受为可编辑草稿，不会自动发送；输入时会暂时隐藏，清空输入框后重新出现；按 Esc 忽略，发送新消息后也会被新预测替换。长预测会自动换行，默认显示最多 3 行摘要，悬停输入框或点击聚焦即可展开全文，移开或失焦后恢复摘要。每次顶层回复会多一次模型调用。',
        'settings.style.label': '预测风格',
        'settings.style.description': '决定预测是自然跟进（均衡），还是优先给出具体的下一步动作（主动）。切换后会立即按新风格刷新当前建议。',
        'settings.style.balanced': '均衡',
        'settings.style.proactive': '主动',
        'settings.style.balanced.hint': '顺应对话自然给出确认、追问或下一步',
        'settings.style.proactive.hint': '优先给出具体的下一步动作，而不是只确认“试了/好的”',
        'settings.error': '设置读取或保存失败。',
        'settings.retry': '重试',
        'announce.prediction': '预测：{text}（按 Tab 接受，按 Esc 忽略）',
      },
      en: {
        'settings.group': 'Composer predictions',
        'settings.title': 'Enable composer predictions',
        'settings.description': 'After the assistant finishes a reply, its prediction of your next message is shown in gray inside the empty composer, using this conversation\'s model. Press Tab to accept it as an editable draft; it is never sent automatically. Typing hides it temporarily and clearing the composer brings it back; press Esc to dismiss it, or send a new message and it will be replaced. Longer predictions wrap onto multiple lines: up to 3 lines are shown at rest, and hovering the input or focusing the composer expands the full preview; moving away or blurring collapses it again. Each top-level reply costs one extra model call.',
        'settings.style.label': 'Prediction style',
        'settings.style.description': 'Choose whether predictions follow the conversation naturally (Balanced) or lead with a concrete next action (Proactive). Switching refreshes the current suggestion immediately.',
        'settings.style.balanced': 'Balanced',
        'settings.style.proactive': 'Proactive',
        'settings.style.balanced.hint': 'A natural confirmation, follow-up question, or next step in tune with the exchange',
        'settings.style.proactive.hint': 'Lead with a concrete next action instead of a bare acknowledgement',
        'settings.error': 'Could not load or save this setting.',
        'settings.retry': 'Try again',
        'announce.prediction': 'Prediction: {text} (press Tab to accept, press Esc to dismiss)',
      },
    }

    const CSS = `
.dcp-ghost{font:inherit;letter-spacing:normal;color:inherit;animation:dcp-prediction-in 160ms ease-out both}
@keyframes dcp-prediction-in{from{opacity:0}to{opacity:1}}
/* The host placeholder is single-line, absolute, and pointer-transparent for
   the default hint. While our ghost is inside it, turn it into a flow box
   layered over the empty editor with the same top pad and line rhythm: its
   height then grows the composer (up to the host's 14-line scroll cap).
   At rest show a 3-line wrapped summary; hovering the input scrollport or
   focusing anywhere in the composer expands the complete prediction. */
[data-composer-placeholder]:has(.dcp-ghost){position:relative;inset:auto;box-sizing:border-box;margin:-36px 8px 0 14px;min-height:36px;padding:4px 0 0;white-space:normal;overflow-wrap:anywhere;word-break:break-word;text-overflow:clip;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;line-clamp:3}
[data-input-scroll]:hover [data-composer-placeholder]:has(.dcp-ghost),[data-composer-card]:focus-within [data-composer-placeholder]:has(.dcp-ghost){display:block;-webkit-line-clamp:unset;line-clamp:unset;overflow:visible}
.dcp-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.dcp-set-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0}
.dcp-set-row + .dcp-set-row{border-top:0.5px solid var(--dsw-alias-border-l2)}
.dcp-set-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.dcp-set-title{font-size:14px;font-weight:400;line-height:22px;color:var(--dsw-alias-label-primary)}
.dcp-set-desc{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}
.dcp-set-error{display:flex;align-items:center;gap:8px;padding:0 0 14px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.dcp-retry{padding:2px 8px;border:1px solid currentColor;border-radius:var(--dsw-radius-sm,4px);background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}
.dcp-style-group{display:inline-flex;flex:none;align-items:center;gap:2px;padding:2px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-2))}
.dcp-style-option{box-sizing:border-box;height:28px;padding:0 10px;border:0;border-radius:calc(var(--dsw-radius-md,8px) - 2px);background:transparent;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));font:inherit;font-size:13px;line-height:20px;white-space:nowrap;cursor:pointer}
.dcp-style-option:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.dcp-style-option[aria-pressed='true']{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 0 0 0.5px var(--dsw-alias-border-l2)}
.dcp-style-option:disabled{cursor:default;opacity:0.5}
.dcp-style-option:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)));outline-offset:1px}
@media (max-width:520px){.dcp-set-row{flex-wrap:wrap;gap:12px}.dcp-style-group{align-self:flex-start}}
.dcp-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));cursor:pointer}
.dcp-switch[aria-checked='true']{background:var(--dsw-alias-brand-primary)}
.dcp-switch:disabled{cursor:default;opacity:0.5}
.dcp-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)));outline-offset:2px}
.dcp-switch-thumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-primary-foreground);transition:transform 120ms ease}
.dcp-switch[aria-checked='false'] .dcp-switch-thumb{background:var(--dsw-alias-switch-thumb,var(--dsw-alias-label-primary-foreground))}
.dcp-switch[aria-checked='true'] .dcp-switch-thumb{transform:translateX(16px)}
@media (prefers-reduced-motion:reduce){.dcp-ghost{animation:none}.dcp-switch-thumb{transition:none}}
`

    /**
     * Small external store shared by the three slot entries. One stable
     * snapshot object per Session and for the settings keeps React's
     * useSyncExternalStore checks cheap and predictable.
     */
    class PredictionsRuntime {
      constructor() {
        this.states = new Map()
        this.listeners = new Set()
        this.settings = SETTINGS_INITIAL
        this.watchers = new Map()
        this.running = new Map()
        this.planActive = new Map()
        this.cards = new Map()
        this.suppressed = new Map()
        this.ghostKey = ''
        this.onGhostsChanged = null
        this.disposed = false
        this.settingsLoading = false
        this.lastFailedPatch = null
        this.subscribe = (listener) => {
          this.listeners.add(listener)
          return () => { this.listeners.delete(listener) }
        }
        this.onVisibility = () => {
          if (typeof document !== 'undefined' && !document.hidden) {
            for (const sessionId of this.watchers.keys()) this.nudge(sessionId)
          }
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility)
      }

      notify() {
        for (const listener of [...this.listeners]) {
          try { listener() } catch (error) { console.error('[composer-predictions] listener failed', error) }
        }
      }

      getSettings = () => this.settings

      setSettings(patch) {
        const next = Object.freeze({ ...this.settings, ...patch })
        if (next.loaded === this.settings.loaded && next.enabled === this.settings.enabled
          && next.style === this.settings.style && next.saving === this.settings.saving
          && next.error === this.settings.error) return
        this.settings = next
        this.notify()
      }

      getSession = (sessionId) => this.states.get(sessionId) ?? IDLE_SESSION

      patchSession(sessionId, patch) {
        const prev = this.states.get(sessionId) ?? IDLE_SESSION
        let prediction = Object.prototype.hasOwnProperty.call(patch, 'prediction') ? patch.prediction : prev.prediction
        // Keep the previous object identity while the suggestion is unchanged so
        // callers depending on it do not re-render on every poll.
        if (prediction !== null && prediction !== undefined && prev.prediction !== null && prev.prediction !== undefined
          && prediction.id === prev.prediction.id && prediction.text === prev.prediction.text) {
          prediction = prev.prediction
        }
        const next = Object.freeze({ ...prev, ...patch, prediction })
        const keys = ['loaded', 'enabled', 'status', 'prediction', 'error']
        if (keys.every(key => next[key] === prev[key])) return
        this.states.set(sessionId, next)
        this.notify()
        this.refreshGhostRegistration()
      }

      /** Record the composer card element so Tab and Esc only fire from inside it. */
      setCard(sessionId, card) {
        if (typeof sessionId === 'string' && card !== null) this.cards.set(sessionId, card)
      }

      clearCard(sessionId, card) {
        if (this.cards.get(sessionId) === card) this.cards.delete(sessionId)
      }

      /** Whether the empty composer of this Session should show a suggestion. */
      isGhostSession(sessionId) {
        const state = this.states.get(sessionId)
        if (state === undefined || state.enabled === false || state.status !== 'ready') return false
        if (state.prediction === null) return false
        if (this.running.get(sessionId) === true) return false
        if (this.planActive.get(sessionId) === true) return false
        return true
      }

      /**
       * Re-register the placeholder chain entry whenever the set of visible
       * suggestions changes. The registration mutation is what re-runs the
       * chain selectors in the composer owner; without it a suggestion that
       * becomes ready would not repaint an idle composer.
       */
      refreshGhostRegistration() {
        if (this.disposed) return
        const sessions = []
        for (const sessionId of this.states.keys()) {
          if (this.isGhostSession(sessionId)) sessions.push(sessionId)
        }
        const key = sessions.join('\n')
        if (key === this.ghostKey) return
        this.ghostKey = key
        try {
          if (typeof this.onGhostsChanged === 'function') this.onGhostsChanged(key !== '')
        } catch (error) {
          console.error('[composer-predictions] placeholder registration failed', error)
        }
      }

      /** Plan mode owns the composer placeholder; the prediction must yield. */
      setPlanActive(sessionId, active) {
        if (typeof sessionId !== 'string' || sessionId === '') return
        const previous = this.planActive.get(sessionId)
        if (previous === active) return
        if (active) this.planActive.set(sessionId, true)
        else this.planActive.delete(sessionId)
        this.refreshGhostRegistration()
      }

      async request(path, options = {}) {
        const headers = { accept: 'application/json', ...(options.body === undefined ? {} : { 'content-type': 'application/json' }) }
        const response = await fetch(API + path, { ...options, headers: { ...headers, ...(options.headers ?? {}) }, cache: 'no-store' })
        let value = null
        try { value = await response.json() } catch { /* non-JSON error body */ }
        if (!response.ok) {
          const error = new Error(value && typeof value.error === 'string' ? value.error : `HTTP ${response.status}`)
          error.status = response.status
          throw error
        }
        return value
      }

      /**
       * Suppression window after a local accept/dismiss so an in-flight poll
       * cannot resurrect the same suggestion. A null id suppresses any ready
       * state briefly (used when cancelling an unnamed pending generation).
       */
      isSuppressed(sessionId, predictionId) {
        const entry = this.suppressed.get(sessionId)
        if (entry === undefined) return false
        if (entry.until <= Date.now()) {
          this.suppressed.delete(sessionId)
          return false
        }
        return entry.id === null || entry.id === predictionId
      }

      applyServerState(sessionId, data) {
        if (this.disposed || data === null || typeof data !== 'object') return
        const enabled = data.enabled !== false
        const ready = enabled && data.status === 'ready' && data.prediction !== null
          && typeof data.prediction === 'object' && typeof data.prediction.text === 'string' && data.prediction.text !== ''
          && !this.isSuppressed(sessionId, String(data.prediction.id ?? ''))
        const prediction = ready ? Object.freeze({
          id: String(data.prediction.id ?? ''),
          text: data.prediction.text,
          turn: data.prediction.turn ?? null,
          createdAt: data.prediction.createdAt ?? null,
        }) : null
        const status = !enabled ? 'disabled' : ready ? 'ready' : (typeof data.status === 'string' ? data.status : 'idle')
        this.patchSession(sessionId, { loaded: true, enabled, status, prediction, error: null })
        if (!this.settings.saving && !this.settings.loaded) {
          // Reflect the feature's live enabled state without claiming the full
          // preference snapshot (which includes style) has been loaded yet.
          this.setSettings({ enabled })
        } else if (!this.settings.saving && this.settings.enabled !== enabled) {
          this.setSettings({ enabled })
        }
      }

      /** Report one readable network failure instead of spamming the console. */
      warnNetworkOnce(sessionId, message) {
        const state = this.getSession(sessionId)
        if (state.error === 'network') return
        this.patchSession(sessionId, { error: 'network', loaded: true })
        console.warn('[composer-predictions] ' + message)
      }

      async refresh(sessionId, watcher) {
        if (this.disposed || watcher.stopped) return
        if (watcher.abort !== null) watcher.abort.abort()
        const controller = new AbortController()
        watcher.abort = controller
        const timer = setTimeout(() => controller.abort(), 6000)
        try {
          const data = await this.request('/state?sessionId=' + encodeURIComponent(sessionId), { signal: controller.signal })
          if (!this.disposed && !watcher.stopped && watcher.abort === controller) this.applyServerState(sessionId, data)
        } catch (error) {
          if (!controller.signal.aborted && !this.disposed && !watcher.stopped) {
            this.warnNetworkOnce(sessionId, 'could not read prediction state: ' + (error instanceof Error ? error.message : String(error)))
            // A stale network error must not hide an already visible suggestion.
            if (this.getSession(sessionId).prediction !== null) this.patchSession(sessionId, { error: null })
          }
        } finally {
          clearTimeout(timer)
          if (watcher.abort === controller) watcher.abort = null
        }
      }

      watch(sessionId) {
        const existing = this.watchers.get(sessionId)
        if (existing !== undefined) {
          existing.count += 1
          return () => { this.unwatch(sessionId, existing) }
        }
        const watcher = { count: 1, stopped: false, timer: null, abort: null, running: false, nudged: false, kick: null }
        this.watchers.set(sessionId, watcher)
        const run = async () => {
          if (watcher.stopped || this.disposed) return
          if (watcher.running) { watcher.nudged = true; return }
          if (watcher.timer !== null) { clearTimeout(watcher.timer); watcher.timer = null }
          watcher.running = true
          try {
            // A hidden window keeps the last known state and resumes at once on
            // visibility; no background traffic while the user is elsewhere.
            if (typeof document !== 'undefined' && document.hidden) {
              watcher.timer = setTimeout(() => { watcher.timer = null; void run() }, 3000)
              return
            }
            await this.refresh(sessionId, watcher)
          } finally {
            watcher.running = false
          }
          if (watcher.stopped || this.disposed) return
          const state = this.getSession(sessionId)
          // Idle is the common state: poll slowly there and react instantly to a
          // turn ending (setRunning nudges) or to a user action.
          let delay = 4000
          const idleRuns = watcher.idleRuns ?? 0
          if (state.status === 'pending') { delay = 300; watcher.idleRuns = 0 }
          else if (state.status === 'ready') { delay = 2500; watcher.idleRuns = 0 }
          else if (state.status === 'disabled') { delay = 8000; watcher.idleRuns = 0 }
          else if (state.status === 'error' || state.error === 'network') { delay = 2500; watcher.idleRuns = 0 }
          else {
            // Long idle sessions back off to a slow heartbeat.
            watcher.idleRuns = idleRuns + 1
            delay = Math.min(30000, 4000 * Math.min(6, watcher.idleRuns))
          }
          if (this.running.get(sessionId) === true) delay = Math.min(delay, 2500)
          if (watcher.nudged) { watcher.nudged = false; delay = 0 }
          watcher.timer = setTimeout(() => { watcher.timer = null; void run() }, delay)
        }
        watcher.kick = () => {
          if (watcher.stopped || this.disposed) return
          if (watcher.running) { watcher.nudged = true; return }
          if (watcher.timer !== null) { clearTimeout(watcher.timer); watcher.timer = null }
          void run()
        }
        void run()
        return () => { this.unwatch(sessionId, watcher) }
      }

      unwatch(sessionId, watcher) {
        watcher.count -= 1
        if (watcher.count > 0) return
        watcher.stopped = true
        if (watcher.timer !== null) { clearTimeout(watcher.timer); watcher.timer = null }
        if (watcher.abort !== null) watcher.abort.abort()
        if (this.watchers.get(sessionId) === watcher) this.watchers.delete(sessionId)
      }

      nudge(sessionId) {
        const watcher = this.watchers.get(sessionId)
        if (watcher !== undefined && typeof watcher.kick === 'function') watcher.kick()
      }

      /** A turn boundary changes whether a suggestion may be shown at all. */
      setRunning(sessionId, running) {
        const previous = this.running.get(sessionId)
        if (previous === running) return
        if (running) this.running.set(sessionId, true)
        else this.running.delete(sessionId)
        this.refreshGhostRegistration()
        if (!running) this.nudge(sessionId)
      }

      async loadSettings(force = false) {
        if (this.disposed || this.settingsLoading) return
        if (!force && this.settings.loaded && !this.settings.error) return
        this.settingsLoading = true
        try {
          const data = await this.request('/settings')
          if (this.disposed) return
          this.lastFailedPatch = null
          this.setSettings({
            loaded: true, enabled: data?.enabled !== false, style: normalizeStyle(data?.style),
            saving: false, error: false,
          })
        } catch {
          if (!this.disposed) this.setSettings({ loaded: true, saving: false, error: true })
        } finally {
          this.settingsLoading = false
        }
      }

      /** Commit a confirmed settings save into the shared snapshot and Session states. */
      applySettings(nextEnabled, nextStyle) {
        this.setSettings({
          loaded: true, enabled: nextEnabled, style: normalizeStyle(nextStyle), saving: false, error: false,
        })
        for (const sessionId of [...this.states.keys()]) {
          if (!nextEnabled) this.patchSession(sessionId, { enabled: false, status: 'disabled', prediction: null, error: null })
          else if (this.getSession(sessionId).enabled === false || this.getSession(sessionId).status === 'disabled') {
            this.patchSession(sessionId, { enabled: true, status: 'idle', prediction: null, error: null })
          }
        }
        this.refreshGhostRegistration()
        for (const sessionId of this.watchers.keys()) this.nudge(sessionId)
      }

      /** Save one preference patch. On failure the previous values stay in place. */
      async saveSettings(patch) {
        if (this.disposed || this.settings.saving) return false
        this.setSettings({ saving: true, error: false })
        try {
          const data = await this.request('/settings', { method: 'POST', body: JSON.stringify(patch) })
          if (this.disposed) return false
          if (data?.ok !== true) throw new Error(data?.error ?? 'settings were refused')
          this.lastFailedPatch = null
          this.applySettings(data.enabled !== false, data.style)
          return true
        } catch (error) {
          this.lastFailedPatch = patch
          if (!this.disposed) this.setSettings({ saving: false, error: true })
          console.warn('[composer-predictions] could not save the setting', error)
          return false
        }
      }

      async setEnabled(next) {
        return this.saveSettings({ enabled: next })
      }

      async setStyle(next) {
        if (!STYLE_OPTIONS.includes(next)) return false
        if (this.settings.style === next) return true
        return this.saveSettings({ style: next })
      }

      /** Retry the failed save when there was one; otherwise reload the settings. */
      async retrySettings() {
        if (this.settings.saving) return false
        const patch = this.lastFailedPatch
        if (patch !== null) return this.saveSettings(patch)
        await this.loadSettings(true)
        return !this.settings.error
      }

      /** Tell the Host this suggestion was used or ignored, then hide it at once. */
      consume(sessionId, predictionId, action) {
        this.suppressed.set(sessionId, {
          id: typeof predictionId === 'string' && predictionId !== '' ? predictionId : null,
          until: Date.now() + 3000,
        })
        this.patchSession(sessionId, { loaded: true, status: 'idle', prediction: null, error: null })
        const payload = { sessionId, ...(typeof predictionId === 'string' && predictionId !== '' ? { predictionId } : {}) }
        try {
          fetch(API + '/' + action, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            keepalive: true,
          }).catch(() => { /* the next turn or poll reconciles a lost request */ })
        } catch { /* a lost notification is reconciled by the next poll */ }
      }

      dispose() {
        if (this.disposed) return
        this.disposed = true
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility)
        for (const [sessionId, watcher] of [...this.watchers]) {
          watcher.stopped = true
          if (watcher.timer !== null) clearTimeout(watcher.timer)
          if (watcher.abort !== null) watcher.abort.abort()
          this.watchers.delete(sessionId)
        }
        this.listeners.clear()
        this.cards.clear()
        this.suppressed.clear()
      }
    }

    function makeController(runtime) {
      return function PredictionController({ sessionId, useInput, useSession, useProjection, inputActions, t }) {
        const input = typeof useInput === 'function' ? useInput(snapshot => snapshot) : undefined
        const running = (typeof useSession === 'function' ? useSession(snapshot => snapshot.running) : false) ?? false
        const planActive = typeof useProjection === 'function'
          ? useProjection('plan', plan => plan !== undefined && (plan.pending ? !plan.active : plan.active))
          : false
        const state = useSyncExternalStore(runtime.subscribe, () => runtime.getSession(sessionId), () => runtime.getSession(sessionId))
        const latest = useRef({})
        const draft = input?.draft ?? ''
        const hasAttachments = (input?.attachmentIds?.length ?? 0) > 0
        const phase = input?.phase ?? 'plain'
        const eligible = typeof sessionId === 'string' && sessionId !== ''
          && input !== undefined && inputActions !== undefined
          && state.status === 'ready' && state.prediction !== null
          && !running && planActive !== true && draft === '' && !hasAttachments && phase === 'plain'
        // This headless occupant draws no row under the composer: the gray
        // prediction is the only visible UI. Tab/Esc are documented in the
        // plugin description and settings; Tab resolves the card from the
        // focused editor directly, so it also works if the ghost was skipped.
        const visible = eligible
        const canAccept = visible
        latest.current = { canAccept, visible, inputActions, state, sessionId }

        const accept = useCallback(() => {
          const info = latest.current
          if (!info.canAccept || !info.visible || info.state.prediction === null || info.inputActions === undefined) return false
          const text = info.state.prediction.text
          const predictionId = info.state.prediction.id
          const actions = info.inputActions
          // Hide first so the draft write cannot flash the suggestion back.
          info.canAccept = false
          info.visible = false
          runtime.consume(info.sessionId, predictionId, 'accept')
          let inserted = false
          try {
            const span = actions.captureInsertion()
            inserted = actions.insertText(text, span) === true
          } catch { inserted = false }
          if (!inserted) actions.setDraft(text)
          return true
        }, [])

        const dismiss = useCallback(() => {
          const info = latest.current
          if (!info.visible || info.state.prediction === null) return
          info.canAccept = false
          info.visible = false
          runtime.consume(info.sessionId, info.state.prediction.id, 'dismiss')
        }, [])

        useEffect(() => {
          if (typeof sessionId !== 'string' || sessionId === '') return undefined
          return runtime.watch(sessionId)
        }, [sessionId])

        useEffect(() => {
          if (typeof sessionId !== 'string' || sessionId === '') return
          runtime.setRunning(sessionId, running === true)
        }, [sessionId, running])

        useEffect(() => {
          if (typeof sessionId !== 'string' || sessionId === '') return
          runtime.setPlanActive(sessionId, planActive === true)
        }, [sessionId, planActive])

        // Tab accepts and Esc ignores, only from inside this Session's composer
        // card: keyboard navigation elsewhere keeps its default behavior.
        useEffect(() => {
          if (typeof sessionId !== 'string' || sessionId === '' || typeof window === 'undefined') return undefined
          const relatedCard = () => {
            const active = document.activeElement
            const known = runtime.cards.get(sessionId)
            if (active !== null && active.getAttribute('contenteditable') === 'true') {
              const card = active.closest('[data-composer-card]')
              if (card !== null) return card
            }
            return known !== undefined && active !== null && known.contains(active) ? known : null
          }
          const onKeyDown = (event) => {
            const info = latest.current
            if (!info.visible || !info.canAccept) return
            if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
            if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey) {
              if (relatedCard() === null) return
              event.preventDefault()
              event.stopPropagation()
              dismiss()
              return
            }
            if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
            if (relatedCard() === null) return
            event.preventDefault()
            event.stopPropagation()
            event.stopImmediatePropagation()
            accept()
          }
          window.addEventListener('keydown', onKeyDown, true)
          return () => window.removeEventListener('keydown', onKeyDown, true)
        }, [sessionId, accept, dismiss])

        if (!visible || state.prediction === null) return null
        // Visually hidden live region only; the dock itself renders nothing
        // visible, so no keycap, label, dismiss button, or pending row appears.
        return h('span', { className: 'dcp-sr', role: 'status', 'aria-live': 'polite' },
          t('announce.prediction', { text: state.prediction.text }))
      }
    }

    function makeGhost(runtime) {
      return function PredictionGhost({ sessionId, useInput, useSession, useProjection }) {
        const input = typeof useInput === 'function' ? useInput(snapshot => snapshot) : undefined
        const running = (typeof useSession === 'function' ? useSession(snapshot => snapshot.running) : false) ?? false
        const planActive = typeof useProjection === 'function'
          ? useProjection('plan', plan => plan !== undefined && (plan.pending ? !plan.active : plan.active))
          : false
        const state = useSyncExternalStore(runtime.subscribe, () => runtime.getSession(sessionId), () => runtime.getSession(sessionId))
        const anchor = useRef(null)
        const draft = input?.draft ?? ''
        const attachments = input?.attachmentIds?.length ?? 0
        const phase = input?.phase ?? 'plain'
        const visible = state.status === 'ready' && state.prediction !== null
          && !running && planActive !== true && draft === '' && attachments === 0 && phase === 'plain'
        useEffect(() => {
          if (!visible) return undefined
          const element = anchor.current
          if (element === null) return undefined
          const card = element.closest('[data-composer-card]')
          if (card !== null) runtime.setCard(sessionId, card)
          return () => {
            if (card !== null) runtime.clearCard(sessionId, card)
          }
        }, [visible, sessionId])
        if (!visible || state.prediction === null) return null
        // The placeholder layer itself names the textbox, so the visible text
        // doubles as the accessible name while the controller's hidden live
        // region announces the ready prediction.
        return h(Fragment, null,
          h('span', { ref: anchor, className: 'dcp-ghost' }, state.prediction.text),
        )
      }
    }

    function makeSettings(runtime) {
      return function PredictionSettings({ t }) {
        const settings = useSyncExternalStore(runtime.subscribe, runtime.getSettings, runtime.getSettings)
        const descriptionId = useId()
        const styleDescriptionId = useId()
        useEffect(() => { runtime.loadSettings() }, [])
        // While the persisted values are unknown or a write failed, controls are
        // locked: toggling without knowing the real state could invert intent.
        // Retry either re-loads or re-sends the failed patch.
        const disabled = settings.saving || !settings.loaded || settings.error === true
        const retry = () => { void runtime.retrySettings() }
        return h('div', { className: 'dcp-settings' },
          h('div', { className: 'dcp-set-row' },
            h('div', { className: 'dcp-set-text' },
              h('div', { className: 'dcp-set-title' }, t('settings.title')),
              h('div', { className: 'dcp-set-desc', id: descriptionId }, t('settings.description')),
            ),
            h('button', {
              type: 'button', role: 'switch', 'aria-checked': settings.enabled === true,
              'aria-label': t('settings.title'), 'aria-describedby': descriptionId,
              className: 'dcp-switch', disabled,
              onClick: () => { void runtime.setEnabled(!settings.enabled) },
            }, h('span', { className: 'dcp-switch-thumb' })),
          ),
          h('div', { className: 'dcp-set-row' },
            h('div', { className: 'dcp-set-text' },
              h('div', { className: 'dcp-set-title' }, t('settings.style.label')),
              h('div', { className: 'dcp-set-desc', id: styleDescriptionId }, t('settings.style.description')),
            ),
            h('div', {
              className: 'dcp-style-group', role: 'group',
              'aria-label': t('settings.style.label'), 'aria-describedby': styleDescriptionId,
            }, STYLE_OPTIONS.map(id => h('button', {
              key: id, type: 'button', className: 'dcp-style-option',
              'aria-pressed': settings.style === id, 'aria-label': t('settings.style.' + id),
              title: t('settings.style.' + id + '.hint'), disabled,
              onClick: () => { void runtime.setStyle(id) },
            }, t('settings.style.' + id)))),
          ),
          settings.error
            ? h('div', { className: 'dcp-set-error', role: 'alert' },
              h('span', null, t('settings.error')),
              h('button', { type: 'button', className: 'dcp-retry', onClick: retry }, t('settings.retry')),
            )
            : null,
        )
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const runtime = new PredictionsRuntime()
        let disposeGhostSlot = null
        const updateGhostSlot = (active) => {
          if (disposeGhostSlot !== null) {
            const dispose = disposeGhostSlot
            disposeGhostSlot = null
            dispose()
          }
          if (!active) return
          disposeGhostSlot = ctx.slots.register({
            name: 'conversation.input.placeholder',
            select: owner => (owner !== null && typeof owner === 'object' && runtime.isGhostSession(owner.sessionId))
              ? { sessionId: owner.sessionId } : null,
            locale: NS,
          }, Ghost)
        }

        ctx.effect(() => ctx.locale.register(NS, DICT), 'composer-predictions: dictionaries')
        ctx.effect(() => {
          if (typeof document === 'undefined') return undefined
          for (const old of [...document.querySelectorAll('style[' + STYLE_ATTR + ']')]) old.remove()
          const style = document.createElement('style')
          style.setAttribute(STYLE_ATTR, '')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'composer-predictions: styles')

        const t = ctx.locale.bind(NS)
        const Controller = makeController(runtime)
        const Ghost = makeGhost(runtime)
        const Settings = makeSettings(runtime)
        runtime.onGhostsChanged = updateGhostSlot
        ctx.effect(() => () => {
          runtime.onGhostsChanged = null
          if (disposeGhostSlot !== null) {
            const dispose = disposeGhostSlot
            disposeGhostSlot = null
            dispose()
          }
          runtime.dispose()
        }, 'composer-predictions: runtime')

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'composer-predictions-keys', order: 20, locale: NS,
        }, Controller))

        ctx.slots.inject('settings.general.group', () => ctx.slots.register({
          name: 'settings.general.group', id: 'composer-predictions', order: 35, locale: NS,
          label: () => t('settings.group'),
        }, Settings))
      },
    }
  },
})
