import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import {
  PredictionService,
  configureAuxiliaryCall,
  normalizeConfig,
  selectReasoningEffort,
  summarizeUsage,
} from '../host/service.js'

const homes = []
after(() => { for (const dir of homes) rmSync(dir, { recursive: true, force: true }) })

function useHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-composer-predictions-'))
  homes.push(dir)
  process.env.DSH_HOME = dir
  return dir
}

const textBlock = value => [{ type: 'text', text: value }]
const human = value => ({ role: 'user', source: { kind: 'user' }, content: textBlock(value) })
const assistant = value => ({ role: 'assistant', content: textBlock(value) })
const defaultMessages = () => [
  human('帮我把这份产品说明压到 500 字。'),
  assistant('已压到约 460 字，保留全部功能点。需要我再出一个 200 字的短版吗？'),
]

/** Default fake model stream: a short pre-normalized reply, then stop. */
const defaultStream = (options, reply = ' 好，再出一个 200 字的短版。 ') => (async function* () {
  await Promise.resolve()
  yield { type: 'text-delta', text: reply.slice(0, 3) }
  yield { type: 'text-delta', text: reply.slice(3) }
  yield { type: 'finish', reason: { kind: 'stop' } }
})()

function makeCtx({ stream, prepareError, efforts, observeSession } = {}) {
  const handlers = new Map()
  const calls = []
  const logs = { warn: [], info: [] }
  const offeredEfforts = efforts === undefined
    ? [{ id: 'high' }, { id: 'low' }]
    : efforts.map(id => typeof id === 'string' ? { id } : id)
  const ctx = {
    llm: {
      async prepareCall(config, signal, configure) {
        if (prepareError !== undefined) throw prepareError
        const prepared = {
          config: typeof configure === 'function'
            ? configure(config, { reasoning: { efforts: offeredEfforts } })
            : config,
        }
        calls.push({ kind: 'prepare', config: prepared.config, signal })
        return {
          ...prepared,
          stream(options) {
            calls.push({ kind: 'stream', options, config: prepared.config, signal })
            return stream === undefined ? defaultStream(options) : stream({ options, signal })
          },
        }
      },
    },
    get(name) {
      if (name === 'sessionQuery' && observeSession !== undefined) return { observeSession }
      return undefined
    },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const current = handlers.get(event) ?? []
        handlers.set(event, current.filter(item => item !== handler))
      }
    },
    emit(event, ...args) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
    },
    logger: {
      warn: (...args) => logs.warn.push(args),
      info: (...args) => logs.info.push(args),
    },
    calls,
    logs,
  }
  return ctx
}

function makeSession({
  id = 'session-1', messages = defaultMessages(), header = {}, seq = 10,
  route = { provider: 'test-provider', model: 'test-model' },
} = {}) {
  return {
    id,
    seq,
    header,
    requestHeader: () => ({ config: route }),
    deriveMessages: () => messages,
  }
}

function startService(t, ctx, rawConfig = {}) {
  const service = new PredictionService(ctx, normalizeConfig(rawConfig))
  service.start()
  t.after(() => service.dispose())
  return service
}

async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const endTurn = (ctx, session, turn = 1) => {
  ctx.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
}

/** A model stream that stays open until its call is aborted. */
function blockingStream(started) {
  return ({ signal }) => (async function* () {
    started.resolve()
    await new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason ?? new Error('aborted')); return }
      signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
    })
  })()
}

test('a completed top-level turn produces one ready suggestion with the least reasoning effort', async t => {
  useHome(t)
  const ctx = makeCtx()
  const service = startService(t, ctx)
  const session = makeSession()
  endTurn(ctx, session, 3)

  await waitFor(() => service.stateFor(session.id).status === 'ready')
  const state = service.stateFor(session.id)
  assert.equal(state.enabled, true)
  assert.equal(state.prediction.text, '好，再出一个 200 字的短版。')
  assert.equal(state.prediction.turn, 3)
  assert.equal(typeof state.prediction.id, 'string')

  const prepare = ctx.calls.find(call => call.kind === 'prepare')
  const streamed = ctx.calls.find(call => call.kind === 'stream')
  assert.equal(prepare.config.provider, 'test-provider')
  assert.equal(prepare.config.model, 'test-model')
  assert.equal(prepare.config.maxTokens, 1024)
  assert.equal(prepare.config.reasoningEffort, 'low')
  assert.equal(streamed.options.sessionId, session.id)
  assert.equal(streamed.options.messages.length, 1)
  assert.match(streamed.options.system, /Style preference — balanced/)
  assert.match(streamed.options.messages[0].content[0].text, /压到 500 字/)
  assert.match(streamed.options.messages[0].content[0].text, /200 字的短版/)
  assert.equal(ctx.calls.filter(call => call.kind === 'stream').length, 1)
  assert.equal(ctx.calls.at(-1).kind, 'stream')
  const diagnostics = service.diagnosticsFor()
  assert.equal(diagnostics.enabled, true)
  assert.equal(diagnostics.latest.status, 'ready')
  assert.equal(diagnostics.latest.sessionId, session.id)
  assert.equal(diagnostics.latest.turn, 3)
  assert.equal(diagnostics.latest.tokens, null)
  assert.equal(typeof diagnostics.latest.elapsedMs, 'number')
  assert.ok(diagnostics.latest.elapsedMs >= 0)
  assert.equal(diagnostics.latest.resolvedReasoningEffort, 'low')
  assert.equal(diagnostics.latest.preview, '好，再出一个 200 字的短版。')
  assert.equal(diagnostics.latest.canRegenerate, true)

  assert.deepEqual(service.accept(session.id, state.prediction.id), { ok: true })
  assert.deepEqual(service.stateFor(session.id), { enabled: true, status: 'idle', prediction: null })
  assert.equal(service.diagnosticsFor().latest.status, 'accepted')
  // The suggestion was consumed: a second accept of the same id is missing.
  assert.deepEqual(service.accept(session.id, state.prediction.id), { ok: false, reason: 'missing' })
})

test('a new turn, dismiss, and disable all abort an in-flight generation', async t => {
  useHome(t)
  let started = { resolve() {} }
  let opened = new Promise(resolve => { started = { resolve } })
  const ctx = makeCtx({ stream: ({ signal }) => blockingStream(started)({ signal }) })
  const service = startService(t, ctx)
  const session = makeSession()
  endTurn(ctx, session, 1)
  await opened
  await waitFor(() => service.stateFor(session.id).status === 'pending')

  ctx.emit('session/event', session, { type: 'turn/start' })
  const prepare = ctx.calls.find(call => call.kind === 'prepare')
  assert.equal(prepare.signal.aborted, true)
  assert.deepEqual(service.stateFor(session.id), { enabled: true, status: 'idle', prediction: null })

  opened = new Promise(resolve => { started = { resolve } })
  ctx.calls.length = 0
  endTurn(ctx, session, 2)
  await opened
  await waitFor(() => service.stateFor(session.id).status === 'pending')
  assert.deepEqual(service.dismiss(session.id), { ok: true })
  assert.equal(ctx.calls.filter(call => call.kind === 'prepare').at(-1).signal.aborted, true)
  assert.equal(service.stateFor(session.id).status, 'idle')

  opened = new Promise(resolve => { started = { resolve } })
  endTurn(ctx, session, 3)
  await opened
  await waitFor(() => service.stateFor(session.id).status === 'pending')
  await service.setEnabled(false)
  assert.equal(ctx.calls.at(-2).kind, 'prepare')
  assert.equal(ctx.calls.at(-2).signal.aborted, true)
  assert.equal(service.stateFor(session.id).status, 'disabled')
})

test('disabled state, persisted preferences, and style reload survive a new service instance', async t => {
  const home = useHome(t)
  const ctx = makeCtx()
  const service = startService(t, ctx)
  assert.equal(service.enabled, true)
  assert.equal(service.style, 'balanced')
  assert.equal(service.stateFor('').enabled, true)

  assert.equal(await service.setStyle('proactive'), 'proactive')
  assert.equal(await service.setEnabled(false), false)
  const stored = JSON.parse(readFileSync(join(home, 'composer-predictions', 'settings.json'), 'utf8'))
  assert.deepEqual(stored, { enabled: false, style: 'proactive', predictHistory: true, reasoningEffort: 'auto' })
  assert.equal(service.stateFor('').enabled, false)

  const session = makeSession()
  endTurn(ctx, session, 1)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(ctx.calls.length, 0)
  assert.deepEqual(service.stateFor(session.id), { enabled: false, status: 'disabled', prediction: null })

  await service.setEnabled(true)
  endTurn(ctx, session, 2)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  const streamed = ctx.calls.find(call => call.kind === 'stream')
  assert.match(streamed.options.system, /Style preference — proactive/)
  assert.equal(service.stateFor(session.id).prediction.text, '好，再出一个 200 字的短版。')

  // New instance starts from the stored file rather than config defaults.
  const ctx2 = makeCtx()
  const second = startService(t, ctx2, { enabled: true, style: 'balanced' })
  assert.equal(second.enabled, true)
  assert.equal(second.style, 'proactive')
  assert.equal(second.reasoningEffort, 'auto')
})

test('changing style refreshes a ready suggestion in place under the new style', async t => {
  useHome(t)
  const ctx = makeCtx()
  const service = startService(t, ctx)
  const session = makeSession()
  endTurn(ctx, session, 1)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  const original = service.stateFor(session.id).prediction
  assert.equal(typeof original.id, 'string')

  await service.setStyle('proactive')
  await service.ensurePrediction(session.id)
  await waitFor(() => ctx.calls.filter(call => call.kind === 'stream').length === 2)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  const refreshed = service.stateFor(session.id)
  // No new turn was sent: the same reply is rebuilt with the new guidance.
  assert.notEqual(refreshed.prediction.id, original.id)
  assert.equal(refreshed.prediction.turn, 1)
  assert.equal(refreshed.prediction.text, '好，再出一个 200 字的短版。')
  const lastStream = ctx.calls.filter(call => call.kind === 'stream').at(-1)
  assert.match(lastStream.options.system, /Style preference — proactive/)

  await assert.rejects(() => service.setStyle('verbose'), TypeError)
  await assert.rejects(() => service.setStyle('concise'), TypeError)
  await assert.rejects(() => service.setEnabled('yes'), TypeError)
  assert.equal(service.style, 'proactive')
  assert.equal(service.enabled, true)
})

test('changing style supersedes a pending generation and rebuilds it once', async t => {
  useHome(t)
  let started = { resolve() {} }
  const opened = new Promise(resolve => { started = { resolve } })
  const ctx = makeCtx({
    stream: ({ signal }) => {
      // The first request hangs until aborted; the replacement returns at once.
      if (ctx.calls.filter(call => call.kind === 'stream').length === 1) return blockingStream(started)({ signal })
      return defaultStream({})
    },
  })
  const service = startService(t, ctx)
  const session = makeSession()
  endTurn(ctx, session, 1)
  await opened
  await waitFor(() => service.stateFor(session.id).status === 'pending')
  const firstPrepare = ctx.calls.find(call => call.kind === 'prepare')

  await service.setStyle('proactive')
  await service.ensurePrediction(session.id)
  await waitFor(() => ctx.calls.filter(call => call.kind === 'stream').length === 2)
  await waitFor(() => service.stateFor(session.id).status === 'ready')

  assert.equal(firstPrepare.signal.aborted, true)
  const streams = ctx.calls.filter(call => call.kind === 'stream')
  assert.equal(streams.length, 2)
  assert.match(streams.at(-1).options.system, /Style preference — proactive/)
  assert.equal(service.stateFor(session.id).prediction.turn, 1)
})

test('changing style with no suggestion present only affects later replies', async t => {
  useHome(t)
  const ctx = makeCtx()
  const service = startService(t, ctx)
  const session = makeSession()
  endTurn(ctx, session, 1)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.deepEqual(service.accept(session.id, service.stateFor(session.id).prediction.id), { ok: true })

  await service.setStyle('proactive')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(ctx.calls.filter(call => call.kind === 'stream').length, 1)
  assert.deepEqual(service.stateFor(session.id), { enabled: true, status: 'idle', prediction: null })

  endTurn(ctx, session, 2)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  const streams = ctx.calls.filter(call => call.kind === 'stream')
  assert.equal(streams.length, 2)
  assert.match(streams.at(-1).options.system, /Style preference — proactive/)
  assert.equal(service.stateFor(session.id).prediction.turn, 2)
})

test('a stored legacy concise preference migrates to balanced and output budget adapts', async t => {
  const home = useHome(t)
  mkdirSync(join(home, 'composer-predictions'), { recursive: true })
  writeFileSync(join(home, 'composer-predictions', 'settings.json'), JSON.stringify({ enabled: true, style: 'concise' }))
  assert.equal(normalizeConfig({}).maxOutputTokens, 1024)
  assert.equal(normalizeConfig({ maxOutputTokens: 2048 }).maxOutputTokens, 2048)
  assert.equal(normalizeConfig({ maxOutputTokens: 99999 }).maxOutputTokens, 4096)

  const ctx = makeCtx()
  const service = startService(t, ctx, { style: 'concise' })
  assert.equal(service.style, 'balanced')
  assert.equal(service.enabled, true)
  endTurn(ctx, makeSession({ id: 'migrated' }), 1)
  await waitFor(() => service.stateFor('migrated').status === 'ready')
  const prepare = ctx.calls.find(call => call.kind === 'prepare')
  assert.equal(prepare.config.maxTokens, 1024)
  assert.match(ctx.calls.find(call => call.kind === 'stream').options.system, /Style preference — balanced/)
})

test('skips subagent or unfinished turns without calling the model', async t => {
  useHome(t)
  const ctx = makeCtx()
  const service = startService(t, ctx)

  const subagent = makeSession({ id: 'sub', header: { origin: 'subagent' } })
  ctx.emit('session/event', subagent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const failed = makeSession({ id: 'failed' })
  ctx.emit('session/event', failed, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
  ctx.emit('session/event', failed, { type: 'turn/end', data: { turn: 2, reason: { kind: 'cancelled' } } })
  const noReply = makeSession({ id: 'no-reply', messages: [human('还在等回复')] })
  endTurn(ctx, noReply, 1)
  await new Promise(resolve => setTimeout(resolve, 20))

  assert.equal(ctx.calls.length, 0)
  for (const id of ['sub', 'failed', 'no-reply']) {
    assert.deepEqual(service.stateFor(id), { enabled: true, status: 'idle', prediction: null })
  }
})

test('a declined, truncated or failed model call falls back without exposing partial output', async t => {
  useHome(t)
  let reply = '<<NO_PREDICTION>>'
  let finish = { kind: 'stop' }
  const ctx = makeCtx({
    stream: (options) => (async function* () {
      yield { type: 'text-delta', text: reply }
      yield { type: 'finish', reason: finish }
    })(),
  })
  const service = startService(t, ctx)

  const skip = makeSession({ id: 'skip' })
  endTurn(ctx, skip, 1)
  await waitFor(() => ctx.calls.some(call => call.kind === 'stream'))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(service.stateFor(skip.id).status, 'ready')
  assert.doesNotMatch(service.stateFor(skip.id).prediction.text, /NO_PREDICTION/)
  assert.equal(service.diagnosticsFor().latest.status, 'ready')
  assert.equal(service.diagnosticsFor().latest.localReason, 'declined')
  assert.equal(service.diagnosticsFor().latest.tokens, null)

  reply = '这会被截断'
  finish = { kind: 'length' }
  const cut = makeSession({ id: 'cut' })
  endTurn(ctx, cut, 1)
  await waitFor(() => ctx.calls.filter(call => call.kind === 'stream').length === 2)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(service.stateFor(cut.id).status,'ready')
  assert.doesNotMatch(service.stateFor(cut.id).prediction.text, /这会被截断/)
  assert.equal(service.diagnosticsFor().latest.localReason, 'length')

  finish = { kind: 'error', failure: { message: 'upstream unavailable' } }
  const broken = makeSession({ id: 'broken' })
  endTurn(ctx, broken, 1)
  await waitFor(() => service.stateFor('broken').status === 'ready')
  assert.doesNotMatch(service.stateFor('broken').prediction.text, /这会被截断|upstream/)
  assert.ok(ctx.logs.warn.some(args => String(args.join(' ')).includes('upstream unavailable')))
  assert.equal(service.diagnosticsFor().latest.localReason, 'error')
  assert.match(service.diagnosticsFor().latest.error, /upstream unavailable/)
  assert.equal(service.diagnosticsFor().latest.stage, 'stream')
})

test('route falls back to the agent default model and honors explicit provider/model overrides', async t => {
  useHome(t)
  const ctx = makeCtx()
  ctx.get = name => name === 'agentDefaultModel'
    ? { currentSelection: () => ({ provider: 'default-provider', model: 'default-model' }) }
    : undefined
  const service = startService(t, ctx)
  const noRoute = makeSession({ id: 'fallback', route: { provider: '', model: '' } })
  endTurn(ctx, noRoute, 1)
  await waitFor(() => service.stateFor('fallback').status === 'ready')
  const first = ctx.calls.find(call => call.kind === 'prepare')
  assert.equal(first.config.provider, 'default-provider')
  assert.equal(first.config.model, 'default-model')

  const ctx2 = makeCtx()
  const overridden = startService(t, ctx2, { provider: 'fixed-provider', model: 'fixed-model' })
  endTurn(ctx2, makeSession({ id: 'override' }), 1)
  await waitFor(() => overridden.stateFor('override').status === 'ready')
  const second = ctx2.calls.find(call => call.kind === 'prepare')
  assert.equal(second.config.provider, 'fixed-provider')
  assert.equal(second.config.model, 'fixed-model')
})

test('session disposal removes a ready suggestion', async t => {
  useHome(t)
  const ctx = makeCtx()
  const service = startService(t, ctx)
  const session = makeSession()
  endTurn(ctx, session, 1)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  ctx.emit('session/disposed', session)
  assert.deepEqual(service.stateFor(session.id), { enabled: true, status: 'idle', prediction: null })
})

function observationFor(events, header = {}) {
  return async () => ({
    header,
    events,
    data: { seq: events.length },
    [Symbol.dispose]() {},
  })
}

function makeStoredEvents({ goal, turn = 1 } = {}) {
  let seq = 0
  const push = (type, data, extra = {}) => ({ type, seq: ++seq, time: seq, ...extra, data })
  const content = value => [{ type: 'text', text: value }]
  const events = [
    push('request/header', { header: { config: { provider: 'stored-provider', model: 'stored-model' } }, reason: 'initial' }),
  ]
  if (goal !== undefined) {
    events.push(push('goal/change', {
      kind: 'goal/change', version: 1, operation: 'create',
      goal: { id: 'goal-1', revision: 1, objective: goal, phase: 'active', maxGoalRounds: 4 },
      roundsStarted: 0, createdAt: 1, updatedAt: 1,
    }))
  }
  events.push(
    push('turn/start', { turn }),
    push('user/message', { role: 'user', source: { kind: 'user' }, content: content('旧对话：把预览图补上，再检查窄窗口。') }, { surfaceOp: 'append' }),
    push('assistant/message', { turn, step: 1, message: { role: 'assistant', content: content('预览图已补上，窄窗口还没检查。需要我继续检查吗？') }, stream: [] }, { surfaceOp: 'append' }),
    push('turn/end', { turn, reason: { kind: 'completed' } }),
  )
  return events
}

test('reopening restores unconsumed results, but never accepted or dismissed turns', async t => {
  useHome(t)
  const ctx = makeCtx({ observeSession: observationFor(makeStoredEvents()) })
  const service = startService(t, ctx)
  for (const action of ['accept', 'dismiss']) {
    const session = makeSession({ id: action })
    endTurn(ctx, session)
    await waitFor(() => service.stateFor(action).status === 'ready')
    const first = service.stateFor(action).prediction
    ctx.emit('session/disposed', session)
    const restored = service.ensurePrediction(action)
    assert.equal((await service.ensurePrediction(action)).action, 'loading')
    assert.equal((await restored).action, 'started')
    await waitFor(() => service.stateFor(action).status === 'ready')
    const second = service.stateFor(action).prediction
    assert.notEqual(second.id, first.id)
    assert.ok(service[action](action, second.id).ok)
    ctx.emit('session/disposed', session)
    assert.equal((await service.ensurePrediction(action)).action, 'handled')
  }
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 4)
})

test('a disposed session waits for its own turn instead of predicting a stale reply', async t => {
  useHome(t)
  let events = makeStoredEvents()
  const ctx = makeCtx({ observeSession: () => observationFor(events)() })
  const service = startService(t, ctx)
  const session = makeSession()
  endTurn(ctx, session, 2)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  ctx.emit('session/disposed', session)
  assert.equal((await service.ensurePrediction(session.id)).action, 'none')
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 1)
  events = makeStoredEvents({ turn: 2 })
  assert.equal((await service.ensurePrediction(session.id)).action, 'started')
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal(service.stateFor(session.id).prediction.turn, 2)
})

test('reopening still respects the history preference', async t => {
  useHome(t)
  const ctx = makeCtx({ observeSession: observationFor(makeStoredEvents()) })
  const service = startService(t, ctx, { predictHistory: false })
  const session = makeSession()
  endTurn(ctx, session)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  ctx.emit('session/disposed', session)
  assert.equal((await service.ensurePrediction(session.id)).action, 'disabled')
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 1)
})

test('disposing a pending call permits a new prediction only on return', async t => {
  useHome(t)
  let calls = 0
  const ctx = makeCtx({
    observeSession: observationFor(makeStoredEvents()),
    stream: args => ++calls === 1 ? blockingStream({ resolve() {} })(args) : defaultStream(args.options),
  })
  const service = startService(t, ctx)
  const session = makeSession()
  endTurn(ctx, session)
  await waitFor(() => calls === 1)
  ctx.emit('session/disposed', session)
  assert.equal(ctx.calls[0].signal.aborted, true)
  assert.equal(service.stateFor(session.id).status, 'idle')
  assert.equal(calls, 1)
  assert.equal((await service.ensurePrediction(session.id)).action, 'started')
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal(calls, 2)
})

test('an empty live projection can settle before the idle check without reading history', async t => {
  useHome(t)
  const ctx = makeCtx()
  const service = startService(t, ctx, { predictHistory: false })
  const session = makeSession({ messages: [] })
  endTurn(ctx, session)
  assert.equal(ctx.calls.length, 0)
  session.deriveMessages = defaultMessages
  assert.equal((await service.ensurePrediction(session.id)).action, 'started')
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 1)
})

test('an unavailable live projection recovers from the matching stored turn only', async t => {
  useHome(t)
  let events = makeStoredEvents()
  const ctx = makeCtx({ observeSession: () => observationFor(events)() })
  const service = startService(t, ctx)
  const session = makeSession()
  session.deriveMessages = () => { throw new Error('not yet available') }
  endTurn(ctx, session, 2)
  assert.equal((await service.ensurePrediction(session.id)).action, 'none')
  assert.equal(ctx.calls.length, 0)
  events = makeStoredEvents({ turn: 2 })
  assert.equal((await service.ensurePrediction(session.id)).action, 'started')
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal(service.stateFor(session.id).prediction.turn, 2)
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 1)
})

test('selectReasoningEffort maps supported levels, max, and nearest fallbacks', () => {
  const model = ids => ({ reasoning: { efforts: ids.map(id => ({ id })) } })
  const full = model(['off', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(selectReasoningEffort(full, 'auto'), 'off')
  assert.equal(selectReasoningEffort(model(['low', 'medium', 'high', 'xhigh', 'max']), 'auto'), 'low')
  assert.equal(selectReasoningEffort(full, 'low'), 'low')
  assert.equal(selectReasoningEffort(full, 'medium'), 'medium')
  assert.equal(selectReasoningEffort(full, 'high'), 'high')
  assert.equal(selectReasoningEffort(full, 'max'), 'max')
  assert.equal(selectReasoningEffort(model(['low', 'medium', 'high']), 'max'), 'high')
  assert.equal(selectReasoningEffort(model(['low', 'high', 'max']), 'medium'), 'low')
  assert.equal(selectReasoningEffort(model(['high', 'low']), 'auto'), 'low')
  assert.equal(selectReasoningEffort(model(['low', 'high']), 'high'), 'high')
  assert.equal(selectReasoningEffort(model(['low', 'medium']), 'max'), 'medium')
  assert.equal(selectReasoningEffort(model([]), 'high'), undefined)
  assert.equal(selectReasoningEffort(model(['tiny', 'huge']), 'low'), 'tiny')
  assert.equal(selectReasoningEffort(model(['tiny', 'huge']), 'medium'), 'huge')
  assert.equal(selectReasoningEffort(model(['tiny', 'huge']), 'high'), 'huge')
  assert.equal(selectReasoningEffort(model(['tiny', 'huge']), 'max'), 'huge')
  assert.deepEqual(configureAuxiliaryCall({ provider: 'p' }, model([]), 'high'), { provider: 'p' })
  assert.deepEqual(configureAuxiliaryCall({ provider: 'p' }, model(['low', 'medium']), 'high'), { provider: 'p', reasoningEffort: 'medium' })
})

test('summarizeUsage keeps billed input, output, cache, and reasoning counts', () => {
  assert.deepEqual(summarizeUsage({
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 2, totalTokens: 127, reasoningTokens: 7,
  }), {
    totalTokens: 127, inputTokens: 107, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 2, reasoningTokens: 7,
  })
  assert.deepEqual(summarizeUsage({ inputTokens: 70, cacheReadTokens: 30, outputTokens: 10 }), {
    totalTokens: 110, inputTokens: 100, outputTokens: 10, cacheReadTokens: 30,
  })
  assert.equal(summarizeUsage(null), null)
  assert.equal(summarizeUsage({}), null)
  assert.equal(summarizeUsage({ totalTokens: 0, inputTokens: 0, outputTokens: 0 }), null)
})

test('reasoning effort preferences persist, map to the route, and refresh the suggestion', async t => {
  const home = useHome(t)
  const ctx = makeCtx({ efforts: ['low', 'medium', 'high', 'xhigh', 'max'] })
  const service = startService(t, ctx, { reasoningEffort: 'auto' })
  const session = makeSession()
  endTurn(ctx, session, 1)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal(ctx.calls.find(call => call.kind === 'prepare').config.reasoningEffort, 'low')
  assert.equal(service.diagnosticsFor().latest.resolvedReasoningEffort, 'low')

  assert.equal(await service.setReasoningEffort('high'), 'high')
  await service.ensurePrediction(session.id)
  const stored = JSON.parse(readFileSync(join(home, 'composer-predictions', 'settings.json'), 'utf8'))
  assert.equal(stored.reasoningEffort, 'high')
  await waitFor(() => ctx.calls.filter(call => call.kind === 'stream').length === 2)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal(ctx.calls.filter(call => call.kind === 'prepare').at(-1).config.reasoningEffort, 'high')
  assert.equal(service.diagnosticsFor().latest.resolvedReasoningEffort, 'high')
  assert.equal(service.diagnosticsFor().latest.reasoningEffort, 'high')
  assert.equal(ctx.calls.at(-1).config.maxTokens, 2048)
  await assert.rejects(() => service.setReasoningEffort('xhigh'), TypeError)
  await assert.rejects(() => service.setReasoningEffort('turbo'), TypeError)

  assert.equal(await service.setReasoningEffort('max'), 'max')
  await service.ensurePrediction(session.id)
  await waitFor(() => ctx.calls.filter(call => call.kind === 'prepare').length === 3)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal(ctx.calls.filter(call => call.kind === 'prepare').at(-1).config.reasoningEffort, 'max')
  assert.equal(service.diagnosticsFor().latest.resolvedReasoningEffort, 'max')

  const ctx2 = makeCtx({ efforts: ['low', 'medium', 'high', 'max'] })
  const second = startService(t, ctx2, { reasoningEffort: 'low' })
  assert.equal(second.reasoningEffort, 'max')
  endTurn(ctx2, makeSession({ id: 'persisted-effort' }), 1)
  await waitFor(() => second.stateFor('persisted-effort').status === 'ready')
  assert.equal(ctx2.calls.find(call => call.kind === 'prepare').config.reasoningEffort, 'max')
})

test('diagnostics capture provider token usage and terminal outcomes', async t => {
  useHome(t)
  const ctx = makeCtx({
    stream: () => (async function* () {
      yield { type: 'text-delta', text: ' 好的，继续补齐测试。 ' }
      yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 18, cacheReadTokens: 30, totalTokens: 168 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  })
  const service = startService(t, ctx, { reasoningEffort: 'high' })
  const session = makeSession()
  endTurn(ctx, session, 2)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  const diagnostics = service.diagnosticsFor().latest
  assert.equal(diagnostics.status, 'ready')
  assert.equal(diagnostics.sessionId, session.id)
  assert.equal(diagnostics.turn, 2)
  assert.deepEqual(diagnostics.tokens, {
    totalTokens: 168, inputTokens: 150, outputTokens: 18, cacheReadTokens: 30,
  })
  assert.equal(diagnostics.provider, 'test-provider')
  assert.equal(diagnostics.model, 'test-model')
  assert.equal(diagnostics.style, 'balanced')
  assert.equal(diagnostics.reasoningEffort, 'high')
  assert.equal(diagnostics.resolvedReasoningEffort, 'high')
  assert.match(diagnostics.preview, /好的，继续补齐测试/)
  assert.ok(diagnostics.elapsedMs >= 0)
  assert.equal(diagnostics.canRegenerate, true)

  const id = service.stateFor(session.id).prediction.id
  assert.deepEqual(service.dismiss(session.id, id), { ok: true })
  const after = service.diagnosticsFor().latest
  assert.equal(after.status, 'dismissed')
  assert.deepEqual(after.tokens, diagnostics.tokens)
  assert.equal(after.canRegenerate, true)
})

test('ensurePrediction fills an opened older conversation on demand and respects outcomes', async t => {
  useHome(t)
  const events = makeStoredEvents({ goal: '完成插件 v0.6：旧对话也能显示下一步建议' })
  const ctx = makeCtx({ observeSession: observationFor(events), efforts: ['low', 'medium', 'high'] })
  const service = startService(t, ctx)

  // No session/event was emitted for this old session in this Host lifetime.
  assert.deepEqual(await service.ensurePrediction('old-session'), { ok: true, action: 'started' })
  await waitFor(() => service.stateFor('old-session').status === 'ready')
  assert.equal(service.stateFor('old-session').prediction.text, '好，再出一个 200 字的短版。')
  const prepare = ctx.calls.find(call => call.kind === 'prepare')
  assert.equal(prepare.config.provider, 'stored-provider')
  assert.equal(prepare.config.model, 'stored-model')
  const stream = ctx.calls.find(call => call.kind === 'stream')
  assert.match(stream.options.messages[0].content[0].text, /旧对话：把预览图补上/)
  assert.match(stream.options.messages[0].content[0].text, /窄窗口还没检查/)
  assert.equal(JSON.parse(stream.options.messages[0].content[0].text).goal.phase, 'active')
  assert.match(stream.options.messages[0].content[0].text, /旧对话也能显示下一步建议/)
  assert.equal(ctx.calls.filter(call => call.kind === 'stream').length, 1)
  assert.deepEqual(await service.ensurePrediction('old-session'), { ok: true, action: 'existing' })

  const first = service.stateFor('old-session').prediction
  assert.deepEqual(service.accept('old-session', first.id), { ok: true })
  assert.deepEqual(await service.ensurePrediction('old-session'), { ok: true, action: 'handled' })
  assert.equal(ctx.calls.filter(call => call.kind === 'stream').length, 1)

  // Explicit regenerate works after accept and after dismiss; automatic ensure
  // stays quiet for the same already-handled turn.
  assert.deepEqual(await service.regenerate('old-session'), { ok: true, action: 'started', sessionId: 'old-session' })
  await waitFor(() => ctx.calls.filter(call => call.kind === 'stream').length === 2)
  await waitFor(() => service.stateFor('old-session').status === 'ready')
  const second = service.stateFor('old-session').prediction
  assert.deepEqual(service.dismiss('old-session', second.id), { ok: true })
  assert.equal(service.diagnosticsFor().latest.status, 'dismissed')
  assert.deepEqual(await service.ensurePrediction('old-session'), { ok: true, action: 'handled' })
  assert.equal(ctx.calls.filter(call => call.kind === 'stream').length, 2)

  // An unsettled tail (new turn still open / waiting for a reply) yields no call.
  const unsettledEvents = [
    ...events,
    { type: 'turn/start', seq: 90, time: 90, data: { turn: 2 } },
    { type: 'user/message', seq: 91, time: 91, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '还在等回复' }] } },
  ]
  const unsettledCtx = makeCtx({ observeSession: observationFor(unsettledEvents) })
  const unsettled = startService(t, unsettledCtx)
  assert.deepEqual(await unsettled.ensurePrediction('old-session'), { ok: true, action: 'none' })
  assert.equal(unsettledCtx.calls.length, 0)
})

test('auto chooses the minimum supported rank regardless of order', () => {
  for (const efforts of [['low','off'], ['high','minimal','none'], ['low','minimal']]) {
    assert.equal(selectReasoningEffort({ reasoning: { efforts } }), efforts.at(-1))
  }
})

test('late history cannot replace a newer turn or resurrect a disposed session', async t => {
  useHome(t)
  const ctx = makeCtx({ observeSession: observationFor(makeStoredEvents()) })
  const service = startService(t, ctx)
  const session = makeSession()
  const stale = service.regenerate(session.id)
  ctx.emit('session/event', session, { type: 'turn/start' })
  endTurn(ctx, session, 2)
  assert.equal((await stale).ok, false)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal(service.stateFor(session.id).prediction.turn, 2)
  const other = service.ensurePrediction('disposed')
  ctx.emit('session/disposed', { id: 'disposed' })
  await other
  assert.equal(service.stateFor('disposed').status, 'idle')
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 1)
})

test('refresh only on demand, without retaining sessions or re-reading a dismissed turn', async t => {
  useHome(t)
  let reads = 0
  const ctx = makeCtx({ observeSession: () => { reads++; return observationFor(makeStoredEvents())() } })
  const service = startService(t, ctx)
  for (let i = 0; i < 8; i++) {
    await service.ensurePrediction('old' + i)
    await waitFor(() => service.stateFor('old' + i).status === 'ready')
  }
  await service.setStyle('proactive')
  await service.setReasoningEffort('high')
  assert.equal(ctx.calls.filter(c => c.kind === 'prepare').length, 8)
  assert.equal((await service.ensurePrediction('old2')).action, 'started')
  await waitFor(() => service.stateFor('old2').status === 'ready')
  assert.equal(ctx.calls.filter(c => c.kind === 'prepare').length, 9)
  service.dismiss('old2')
  const count = reads
  assert.equal((await service.ensurePrediction('old2')).action, 'handled')
  assert.equal(reads, count)
  assert.ok([...service.diagnostics.values()].every(e => !e.session))
})

test('smart mode waits for idle demand and can exclude older sessions', async t => {
  useHome(t)
  const ctx = makeCtx({ observeSession: observationFor(makeStoredEvents()) })
  const service = new PredictionService(ctx, normalizeConfig({ trigger: 'smart', predictHistory: false }))
  service.start()
  t.after(() => service.dispose())
  const session = makeSession()
  endTurn(ctx, session, 1)
  await service.ensurePrediction('older')
  assert.equal(ctx.calls.length, 0)
  assert.equal((await service.ensurePrediction(session.id)).action, 'started')
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 1)
})

test('evicted and expired suggestions can be restored on demand', async t => {
  useHome(t)
  const ctx = makeCtx({ observeSession: observationFor(makeStoredEvents()) })
  const service = startService(t, ctx)
  for (let i = 0; i < 65; i++) await service.generate(makeSession({ id: 's' + i }), 1)
  assert.equal(service.entries.size, 20)
  assert.equal(service.diagnostics.size, 60)
  assert.equal(service.stateFor('s0').status, 'idle')
  service.prune(Date.now() + 31 * 60000)
  assert.equal(service.entries.size, 0)
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 65)
  for (const id of ['s0', 's64']) {
    assert.equal((await service.ensurePrediction(id)).action, 'started')
    await waitFor(() => service.stateFor(id).status === 'ready')
    assert.equal((await service.ensurePrediction(id)).action, 'existing')
  }
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 67)
})

test('model work is capped at two concurrent calls and queued work is cancellable', async t => {
  useHome(t)
  const ctx = makeCtx({ stream: blockingStream({resolve(){}}) })
  const service = startService(t, ctx)
  for (const id of ['a','b','c','d']) endTurn(ctx, makeSession({id}))
  await waitFor(() => ctx.calls.filter(c => c.kind === 'stream').length >= 2)
  assert.equal(ctx.calls.filter(c => c.kind === 'prepare').length, 2)
  service.dismiss('c')
  service.dismiss('a')
  await waitFor(() => ctx.calls.filter(c => c.kind === 'stream').length === 3)
  assert.equal(ctx.calls.at(-1).options.sessionId, 'd')
})

test('an explicit goodbye costs no request, a correction still gets one', async t => {
  useHome(t)
  const ctx = makeCtx()
  const service = startService(t, ctx)
  await service.generate(makeSession({messages:[human('先这样吧。'), assistant('好的。')]}), 1)
  assert.equal(ctx.calls.length, 0)
  assert.equal(service.diagnosticsFor().latest.skipped, 'closed')
  await service.generate(makeSession({id:'next', messages:[human('不用了，改成蓝色'), assistant('已更新。')]}), 1)
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 1)
})

test('a lagging history snapshot cannot displace a newer completed turn', async t => {
  useHome(t)
  const ctx = makeCtx({ observeSession: observationFor(makeStoredEvents()) })
  const service = startService(t, ctx)
  const session = makeSession()
  endTurn(ctx, session, 2)
  endTurn(ctx, session, 2)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal((await service.regenerate(session.id)).reason, 'superseded')
  assert.equal(service.stateFor(session.id).prediction.turn, 2)
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 1)
})

test('explicit output budget overrides the adaptive high setting', async t => {
  useHome(t)
  const ctx = makeCtx()
  const service = startService(t, ctx, { reasoningEffort: 'high', maxOutputTokens: 600 })
  await service.generate(makeSession(), 1)
  assert.equal(ctx.calls[0].config.maxTokens, 600)
  assert.ok(service.diagnosticsFor().latest.contextChars > 0)
})

test('default starts at turn end without a browser and wakes a waiting client on completion', async t => {
  useHome(t)
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  const ctx = makeCtx({ stream: () => (async function* () {
    await gate
    yield* defaultStream({})
  })() })
  const service = startService(t, ctx, {reasoningEffort:'max'})
  assert.equal(service.config.maxContextChars, 24000)
  const session = makeSession()
  endTurn(ctx, session, 1)
  assert.equal(service.stateFor(session.id).status, 'pending')
  const pending = service.waitForState(session.id, {})
  assert.equal((await service.ensurePrediction(session.id)).action, 'existing')
  finish()
  assert.equal((await pending).status, 'ready')
  assert.equal(ctx.calls[0].config.maxTokens, 4096)
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, 1)
  endTurn(ctx, session, 2)
  const superseded = service.waitForState(session.id, {})
  ctx.emit('session/event', session, {type:'turn/start'})
  assert.equal((await superseded).status, 'idle')
})

test('adaptive chooses per turn, calls the model once and persists only the preference', async t => {
  const home = useHome(t)
  const ctx = makeCtx({ efforts: ['medium', 'max', 'low', 'high'] })
  const service = startService(t, ctx)
  await service.setReasoningEffort('adaptive')
  const examples = [
    [defaultMessages(), 'low', 'direct'],
    [[human('帮我诊断一下。'), assistant('你那边还有其他信息吗？')], 'medium', 'personal'],
    [[human('Please clean up.'), assistant('May I permanently delete the archive?')], 'max', 'approval'],
    [[human('选红色'), assistant('好的'), human('改为蓝色'), assistant('预览已生成。')], 'high', 'context'],
    [[human('完成剩下的工作'), assistant('还需整理附录，尚未校对引文。')], 'high', 'choices'],
    [[human('检查下图例'), assistant('检查好了，字号要调大吗？')], 'low', 'direct'],
  ]
  for (const [index, [messages, target, reason]] of examples.entries()) {
    endTurn(ctx, makeSession({ messages }), index + 1)
    await waitFor(() => service.stateFor('session-1').status === 'ready')
    const latest = service.diagnosticsFor().latest
    assert.equal(latest.reasoningEffort, 'adaptive')
    assert.equal(latest.dynamicTarget, target)
    assert.equal(latest.dynamicReason, reason)
    assert.equal(latest.resolvedReasoningEffort, target)
    assert.equal(ctx.calls.at(-1).config.maxTokens, target === 'max' ? 4096 : target === 'high' ? 2048 : 1024)
    assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, index + 1)
  }
  assert.equal(startService(t, makeCtx()).reasoningEffort, 'adaptive')
  const prefs = JSON.parse(readFileSync(join(home, 'composer-predictions', 'settings.json'), 'utf8'))
  assert.equal(prefs.reasoningEffort, 'adaptive')
  assert.ok(!('dynamicReason' in prefs))
  await service.setReasoningEffort('auto')
  await service.ensurePrediction('session-1')
  await waitFor(() => service.stateFor('session-1').status === 'ready')
  assert.equal(service.diagnosticsFor().latest.dynamicReason, undefined)
})

test('dynamic honors unsupported levels, explicit token caps and model abstention', async t => {
  useHome(t)
  for (const efforts of [[], ['low','high']]) {
    const ctx = makeCtx({ efforts, stream: () => defaultStream({}, '<<NO_PREDICTION>>') })
    const service = startService(t, ctx, { reasoningEffort: 'adaptive', maxOutputTokens: 800 })
    await service.generate(makeSession({ messages: [human('请分析'), assistant('What happened on your device?')] }), 1)
    const d = service.diagnosticsFor().latest
    assert.equal(d.localReason, 'declined')
    assert.equal(d.status, 'ready')
    assert.equal(d.dynamicTarget, 'medium')
    assert.equal(d.resolvedReasoningEffort, efforts.length ? 'low' : null)
    assert.equal(ctx.calls[0].config.maxTokens, 800)
    assert.equal(ctx.calls.length, 2)
  }
})

test('dynamic routes stored goals and respects immediate local skips', async t => {
  useHome(t)
  const events = makeStoredEvents()
  events.push({ type: 'goal/change', data: {goal:{objective:'Finish review',phase:'blocked'}} })
  const ctx = makeCtx({observeSession: observationFor(events)})
  const service = startService(t, ctx, {reasoningEffort:'adaptive'})
  await service.ensurePrediction('historical')
  await waitFor(() => service.stateFor('historical').status === 'ready')
  assert.equal(service.diagnosticsFor().latest.dynamicReason, 'goal')
  await service.generate(makeSession({messages:[human('先这样吧'),assistant('好')]}), 1)
  assert.equal(service.diagnosticsFor().latest.skipped, 'closed')
  assert.equal(ctx.calls.filter(c => c.kind === 'prepare').length, 1)
})

test('dynamic offers local questions for missing facts and consent, with explicit regeneration still available', async t => {
  useHome(t)
  const ctx = makeCtx({ efforts: ['low','max'] })
  const service = startService(t, ctx, {reasoningEffort:'adaptive'})
  const pairs = [
    ['帮我诊断一下。','你在屏幕上看到什么？','observation'],
    ['列出可以清理的内容','请授权永久删除本地文件？','consent'],
    ['帮我选一台电脑','你的预算是多少元？','personal-value'],
    ['先到这里，剩下的我自己写。','已保存草案。','closed'],
    ['I need a new keyboard','What is your budget?','personal-value'],
  ]
  for (const [request, reply, reason] of pairs) {
    const session = makeSession({messages:[human(request),assistant(reply)]})
    endTurn(ctx, session, ctx.calls.length + 1)
    const latest = service.diagnosticsFor().latest
    assert.equal(latest.tokens, null)
    assert.equal(latest.canRegenerate, true)
    if (reason === 'closed') {
      assert.equal(latest.skipped, reason)
      assert.equal(service.stateFor(session.id).prediction, null)
      assert.equal((await service.ensurePrediction(session.id)).action, 'handled')
    } else {
      assert.equal(latest.localReason, reason)
      assert.equal(latest.provider, null)
      assert.equal(latest.status, 'ready')
      assert.match(service.stateFor(session.id).prediction.text, /[?？]$/u)
      assert.doesNotMatch(latest.preview, /同意|授权|\d/u)
      assert.equal((await service.ensurePrediction(session.id)).action, 'existing')
    }
    const count = ctx.calls.length
    service.loadHistoricalTurn = async () => ({ session,turn:latest.turn })
    assert.equal((await service.regenerate(session.id)).action, 'started')
    await waitFor(() => service.stateFor(session.id).status === 'ready')
    assert.equal(ctx.calls.length, count + 2)
    assert.equal(service.diagnosticsFor().latest.resolvedReasoningEffort, 'max')
  }
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length, pairs.length)
})

test('fixed efforts still use the model and reject invented answers', async t => {
  useHome(t)
  const ctx = makeCtx()
  const service = startService(t, ctx, { reasoningEffort: 'low' })
  await service.generate(makeSession({messages:[human('检查程序'),assistant('你在屏幕上看到什么？')]}), 1)
  assert.equal(service.diagnosticsFor().latest.status, 'ready')
  assert.equal(service.diagnosticsFor().latest.localReason, 'clarification')
  assert.equal(ctx.calls.length, 2)
  assert.match(ctx.calls[1].options.system, /Do not answer on the user/)
  assert.match(service.stateFor('session-1').prediction.text, /怎么查看/)
})

test('preview disappears on a rejection, error, dismissal or turn change', async t => {
  useHome(t)
  for (const outcome of ['decline','error','dismiss','turn','length','extend']) {
    let finish
    const gate = new Promise(r => { finish = r })
    const ctx = makeCtx({ stream: () => (async function* () {
      yield {type:'text-delta', text:'检查显示效果。'}
      await gate
      if (outcome === 'error') throw new Error('test')
      if (outcome === 'decline') yield {type:'text-delta', text:'<<NO_PREDICTION>>'}
      if (outcome === 'extend') yield {type:'text-delta', text:'再检查功能。'}
      yield {type:'finish',reason:{kind:outcome === 'length' ? 'max-tokens' : 'stop'}}
    })() })
    const service = startService(t, ctx)
    const session = makeSession()
    const run = service.generate(session,1)
    const state = await service.waitForState(session.id,{},true)
    assert.equal(state.status,'preview')
    if (outcome === 'dismiss') service.dismiss(session.id, state.prediction.id)
    if (outcome === 'turn') ctx.emit('session/event',session,{type:'turn/start'})
    finish()
    await run
    const final = service.stateFor(session.id,true)
    if (outcome === 'extend') assert.equal(final.prediction.text,'检查显示效果。再检查功能。')
    else assert.equal(final.prediction,null)
  }
})

test('a provider timeout removes the preview and cannot produce an editable suggestion', async t => {
  useHome(t)
  const ctx = makeCtx({ stream: ({signal}) => (async function* () {
    yield {type:'text-delta', text:'再检查一次。'}
    await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}))
  })() })
  const service = startService(t, ctx, {timeoutMs:1000})
  const session = makeSession()
  endTurn(ctx,session,1)
  const draft = await service.waitForState(session.id,{},true)
  assert.equal(draft.status,'preview')
  const final = await service.waitForState(session.id,{})
  assert.equal(final.status,'error')
  assert.equal(service.diagnosticsFor().latest.status,'timeout')
  assert.equal(service.stateFor(session.id,true).prediction,null)
  assert.equal(service.accept(session.id,draft.prediction.id).ok,false)
})

test('an older unread message can get a useful question offline and stay dismissed', async t => {
  useHome(t)
  const events = makeStoredEvents()
  events.find(e => e.type === 'user/message').data = human('帮我看一下未读通知。')
  events.find(e => e.type === 'assistant/message').data.message = assistant(
    '收到一封登录提醒。需要我打开吗？\n打开后它会被标记为已读。\n需要你先同意。')
  const ctx = makeCtx({observeSession: observationFor(events)})
  const service = startService(t, ctx, {reasoningEffort:'adaptive'})
  for (const id of ['dismiss','accept']) {
    assert.equal((await service.ensurePrediction(id)).action, 'started')
    const state = service.stateFor(id)
    assert.equal(state.status, 'ready')
    assert.match(state.prediction.text, /先别点开.*登录.*[？]$/u)
    assert.equal(service.diagnosticsFor().latest.localReason, 'consent')
    assert.equal(service[id](id, state.prediction.id).ok,true)
    assert.equal((await service.ensurePrediction(id)).action, 'handled')
    assert.equal(service.stateFor(id).prediction,null)
  }
  assert.equal(ctx.calls.length,0)
})

test('model or local fallback across styles uses one request and respects cancellation', async t => {
  useHome(t)
  for (const style of ['natural','balanced','proactive']) {
    for (const [reply, reason] of [['', 'empty-output'],['a'.repeat(501), 'too-long'],['<<NO_PREDICTION>>', 'declined']]) {
      const ctx = makeCtx({stream:()=>defaultStream({},reply)})
      const service = startService(t,ctx,{style})
      await service.generate(makeSession({messages:[human('Check the result'),assistant('The tests are done.')] }),1)
      const d=service.diagnosticsFor().latest
      assert.equal(d.localReason,reason)
      assert.match(d.preview,/untested\?$/)
      assert.equal(ctx.calls.length,2)
      assert.equal(service.activeCalls,0)
    }
  }
  for (const kind of ['aborted','content-filter']) {
    const ctx = makeCtx({stream:()=> (async function*(){
      yield {type:'finish',reason:{kind}}
    })()})
    const service = startService(t,ctx)
    await service.generate(makeSession(),1)
    assert.equal(service.stateFor('session-1').prediction,null)
  }
})

test('local fallback preserves model errors and does not retry or override a manual error', async t => {
  useHome(t)
  const ctx = makeCtx({prepareError:new Error('model no longer available')})
  const service = startService(t,ctx)
  const session = makeSession()
  await service.generate(session,1)
  const d=service.diagnosticsFor().latest
  assert.equal(d.stage,'prepare')
  assert.equal(d.localReason,'error')
  assert.match(d.error,/no longer available/)
  assert.equal(service.activeCalls,0)
  assert.equal(service.dismiss(session.id).ok,true)
  assert.equal((await service.ensurePrediction(session.id)).action,'handled')
  await service.generate(session,1,true)
  assert.equal(service.stateFor(session.id).status,'error')
  assert.equal(service.stateFor(session.id).prediction,null)
})

test('an action disguised as a question is replaced on regeneration, but a read-only question survives', async t => {
  useHome(t)
  let reply = '可以打开这封邮件看看吗？'
  const ctx = makeCtx({stream:()=>defaultStream({},reply)})
  const service = startService(t,ctx,{reasoningEffort:'adaptive'})
  const messages = [human('检查未读邮件'), assistant('要我打开吗？这会将邮件标为已读。')]
  await service.generate(makeSession({id:'open',messages}), 1, true)
  assert.equal(service.diagnosticsFor().latest.localReason,'clarification')
  assert.match(service.stateFor('open').prediction.text,/保持未读/)
  reply = '只看预览能判断发件人吗？'
  await service.generate(makeSession({id:'check',messages}), 1, true)
  assert.equal(service.diagnosticsFor().latest.localReason,null)
  assert.equal(service.stateFor('check').prediction.text,reply)
})

test('adaptive keeps the fixed-effort prediction prompt and records display only', async t => {
  useHome(t)
  const ctx = makeCtx({ efforts: ['low', 'medium', 'high', 'max'] })
  const service = startService(t,ctx,{ reasoningEffort:'max', style:'natural' })
  const session = makeSession({ messages: [human('用白色'), assistant('好的'), human('改为蓝色'), assistant('预览已生成。')] })
  endTurn(ctx,session)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  const original = ctx.calls.at(-1).options
  assert.equal(service.diagnosticsFor().latest.resolvedReasoningEffort, 'max')
  await service.setReasoningEffort('adaptive')
  await service.ensurePrediction(session.id)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  const upgraded = ctx.calls.at(-1).options
  assert.equal(service.diagnosticsFor().latest.resolvedReasoningEffort, 'high')
  assert.deepEqual(upgraded.messages, original.messages)
  assert.equal(upgraded.system, original.system)
  const {id, text} = service.stateFor(session.id).prediction
  assert.equal(service.feedback({sessionId:session.id,predictionId:id,action:'shown'}),true)
  assert.equal(service.accept(session.id,id).ok,true)
  assert.equal(service.feedback({sessionId:session.id,predictionId:id,action:'inserted'}),false)
  ctx.emit('session/event',session,{type:'turn/start',data:{turn:2}})
  ctx.emit('session/event',session,{type:'user/message',data:human(text)})
  ctx.emit('session/event',session,{type:'user/message',data:human('额外输入')})
  const stats = service.diagnosticsFor().stats
  assert.equal(stats.timings.draw.count,1)
  assert.deepEqual(Object.keys(stats.timings),['draw'])
  assert.equal(service.diagnosticsFor().latest.displayMs,stats.timings.draw.median)
  assert.ok(!('compared' in stats))
  assert.equal(startService(t,makeCtx()).reasoningEffort,'adaptive')
})

test('targeted regeneration only replaces the named ready result and stays out of automatic statistics', async t => {
  useHome(t)
  const ctx = makeCtx({ observeSession: observationFor(makeStoredEvents()) })
  const service = startService(t,ctx)
  const session = makeSession()
  endTurn(ctx,session)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  const first = service.stateFor(session.id).prediction.id
  assert.equal((await service.regenerate(session.id,first)).action,'started')
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  const second = service.stateFor(session.id).prediction.id
  assert.notEqual(second,first)
  assert.equal(service.diagnosticsFor().stats.finished,1)
  const pending = service.regenerate(session.id,second)
  service.dismiss(session.id,second)
  assert.equal((await pending).ok,false)
  assert.equal(service.stateFor(session.id).status,'idle')
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length,2)
})

test('legacy config and preferences map to the only adaptive policy and save its canonical id', async t => {
  const home = useHome(t)
  const path = join(home,'composer-predictions')
  mkdirSync(path)
  writeFileSync(join(path,'settings.json'), JSON.stringify({reasoningEffort:'dynamic',style:'natural',predictHistory:false}))
  assert.equal(normalizeConfig({reasoningEffort:'dynamic'}).reasoningEffort,'adaptive')
  const service = startService(t,makeCtx(),{reasoningEffort:'high'})
  assert.equal(service.reasoningEffort,'adaptive')
  assert.equal(service.predictHistory,false)
  assert.equal(service.style,'natural')
  await service.setStyle('balanced')
  assert.equal(JSON.parse(readFileSync(join(path,'settings.json'))).reasoningEffort,'adaptive')
})

test('reopen uses fresh ids without a call or timing sample and never revives consumed suggestions', async t => {
  useHome(t)
  const ctx = makeCtx({ observeSession: observationFor(makeStoredEvents()) })
  const service = startService(t,ctx)
  for (const id of ['accept','dismiss']) {
    await service.ensurePrediction(id)
    await waitFor(() => service.stateFor(id).status === 'ready')
    const old = service.stateFor(id).prediction
    assert.equal(service.feedback({sessionId:id,predictionId:old.id,action:'shown'}),true)
    ctx.emit('session/disposed',{id})
    assert.equal(service.stateFor(id).status,'idle')
    await service.ensurePrediction(id)
    const fresh = service.stateFor(id).prediction
    assert.equal(service.diagnosticsFor().latest.cached,true)
    assert.equal(service.feedback({sessionId:id,predictionId:fresh.id,action:'shown'}),false)
    assert.equal(fresh.text,old.text)
    assert.notEqual(fresh.id,old.id)
    assert.equal(service.accept(id,old.id).ok,false)
    assert.equal(service[id](id,fresh.id).ok,true)
    ctx.emit('session/disposed',{id})
    assert.equal((await service.ensurePrediction(id)).action,'handled')
  }
  assert.equal(service.diagnosticsFor().stats.timings.draw.count,2)
  assert.equal(ctx.calls.filter(c => c.kind === 'stream').length,2)
})

test('reopen validates turn, content, goal, provider, model, settings and absolute expiry before reuse', async t => {
  useHome(t)
  let events
  const ctx = makeCtx({observeSession: () => observationFor(events)()})
  const service = startService(t,ctx)
  for (const id of ['turn','content','goal','provider','model','settings','expired','manual','disabled']) {
    events = makeStoredEvents()
    await service.ensurePrediction(id)
    await waitFor(() => service.stateFor(id).status === 'ready')
    const count = ctx.calls.length
    ctx.emit('session/disposed',{id})
    if (id === 'turn') events = makeStoredEvents({turn:2})
    if (id === 'content') events.at(-2).data.message.content = textBlock('修改了回复。')
    if (id === 'goal') events = makeStoredEvents({goal:'只检查文字'})
    if (id === 'provider' || id === 'model') events[0].data.header.config[id] = 'changed'
    if (id === 'expired') service.diagnostics.get(id).reuseUntil = Date.now()-1
    if (id === 'settings') await service.setStyle('natural')
    if (id === 'disabled') { await service.setEnabled(false); await service.setEnabled(true) }
    if (id === 'manual') await service.regenerate(id)
    else await service.ensurePrediction(id)
    await waitFor(() => service.stateFor(id).status === 'ready')
    assert.equal(ctx.calls.length,count+2,id)
    assert.equal(service.diagnosticsFor().latest.cached,undefined)
  }
})

test('pinning survives restart and takes precedence over conversation, history and bundle default', async t => {
  useHome(t)
  const ctx = makeCtx({observeSession:observationFor(makeStoredEvents())})
  const pinned = {provider:'separate',model:'quick'}
  const original = {provider:'bundle',model:'default'}
  ctx.llm.listProviders = () => [{id:'separate'}]
  ctx.llm.listModels = () => [{id:'quick'}]
  const fallback = startService(t,ctx,original)
  assert.deepEqual(fallback.preferences().predictionRoute,original)
  await fallback.applyPreferences({predictionRoute:pinned})
  await fallback.setStyle('natural')
  fallback.dispose()
  const service = startService(t,ctx,original)
  assert.deepEqual(service.preferences().predictionRoute,pinned)
  await service.ensurePrediction('historical')
  await waitFor(() => service.stateFor('historical').status === 'ready')
  assert.equal(ctx.calls[0].config.provider,pinned.provider)
  assert.equal(ctx.calls[0].config.model,pinned.model)
  await service.regenerate('historical')
  await waitFor(() => service.stateFor('historical').status === 'ready')
  assert.equal(ctx.calls[2].config.model,pinned.model)
  await service.applyPreferences({predictionRoute:null})
  service.dispose()
  const reset = startService(t,ctx,original)
  assert.equal(reset.preferences().predictionRoute,undefined)
  assert.deepEqual(reset.resolveRoute(makeSession()),{provider:'test-provider',model:'test-model'})
})

test('switching a pinned model aborts the old request, and failed calls never switch providers', async t => {
  useHome(t)
  let release
  const gate = new Promise(resolve => {release=resolve})
  const ctx = makeCtx({stream:({options}) => (async function*(){
    if (options.model === 'separate') throw Error('offline')
    await gate
    yield {type:'text-delta', text:'obsolete'}
    yield {type:'finish',reason:{kind:'stop'}}
  })()})
  ctx.llm.listProviders = () => [{id:'other'}]
  ctx.llm.listModels = () => [{id:'separate'}]
  const svc = startService(t,ctx)
  const s = makeSession()
  endTurn(ctx,s)
  await waitFor(() => ctx.calls.length===2)
  await svc.applyPreferences({predictionRoute:{provider:'other',model:'separate'}})
  assert.equal(ctx.calls[1].signal.aborted,true)
  release()
  await svc.ensurePrediction(s.id)
  await waitFor(() => svc.stateFor(s.id).status === 'ready')
  assert.equal(ctx.calls.length,4)
  assert.equal(svc.diagnosticsFor().latest.provider,'other')
  assert.equal(svc.diagnosticsFor().latest.localReason,'error')
  assert.notEqual(svc.stateFor(s.id).prediction.text,'obsolete')
})

test('latest shows only observed display latency and the matching routing detail', async t => {
  useHome(t)
  const ctx = makeCtx({stream:()=>defaultStream({},'可以继续检查。'.repeat(22))})
  const svc = startService(t,ctx,{reasoningEffort:'adaptive'})
  const session = makeSession({messages:[human('用红色'),assistant('好的'),human('改为蓝色'),assistant('已处理')]})
  await svc.generate(session,1)
  const latest = svc.diagnosticsFor().latest
  assert.equal(latest.displayMs,null)
  assert.equal(latest.dynamicDetail,'correction')
  assert.equal(latest.dynamicTarget,'high')
  assert.equal(latest.preview,'可以继续检查。'.repeat(22))
  const predictionId = svc.stateFor(session.id).prediction.id
  assert.ok(svc.feedback({sessionId:session.id,predictionId,action:'shown',at:latest.startedAt}))
  assert.equal(svc.diagnosticsFor().latest.displayMs,0)
  assert.equal(svc.diagnosticsFor().stats.timings.draw.median,0)
})
