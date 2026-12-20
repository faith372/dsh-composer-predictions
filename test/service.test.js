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
  assert.equal(prepare.config.maxTokens, 1024)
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
  assert.deepEqual(stored, { enabled: false, style: 'proactive', reasoningEffort: 'auto' })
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

test('a stored legacy concise preference migrates to balanced and output budget expands', async t => {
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

test('model skip, non-stop finish, and stream failure map to quiet states', async t => {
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
  assert.deepEqual(service.stateFor(skip.id), { enabled: true, status: 'idle', prediction: null })
  assert.equal(service.diagnosticsFor().latest.status, 'skipped')
  assert.equal(service.diagnosticsFor().latest.skipped, 'declined')
  assert.equal(service.diagnosticsFor().latest.tokens, null)

  reply = '这会被截断'
  finish = { kind: 'length' }
  const cut = makeSession({ id: 'cut' })
  endTurn(ctx, cut, 1)
  await waitFor(() => ctx.calls.filter(call => call.kind === 'stream').length === 2)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(service.stateFor(cut.id), { enabled: true, status: 'idle', prediction: null })
  assert.equal(service.diagnosticsFor().latest.status, 'skipped')
  assert.equal(service.diagnosticsFor().latest.skipped, 'finish:length')

  finish = { kind: 'error', failure: { message: 'upstream unavailable' } }
  const broken = makeSession({ id: 'broken' })
  endTurn(ctx, broken, 1)
  await waitFor(() => service.stateFor('broken').status === 'error')
  assert.deepEqual(service.stateFor('broken'), { enabled: true, status: 'error', prediction: null })
  assert.ok(ctx.logs.warn.some(args => String(args.join(' ')).includes('upstream unavailable')))
  assert.equal(service.diagnosticsFor().latest.status, 'error')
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

function makeStoredEvents({ goal } = {}) {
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
    push('turn/start', { turn: 1 }),
    push('user/message', { role: 'user', source: { kind: 'user' }, content: content('旧对话：把预览图补上，再检查窄窗口。') }, { surfaceOp: 'append' }),
    push('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: content('预览图已补上，窄窗口还没检查。需要我继续检查吗？') }, stream: [] }, { surfaceOp: 'append' }),
    push('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  )
  return events
}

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
  const stored = JSON.parse(readFileSync(join(home, 'composer-predictions', 'settings.json'), 'utf8'))
  assert.equal(stored.reasoningEffort, 'high')
  await waitFor(() => ctx.calls.filter(call => call.kind === 'stream').length === 2)
  await waitFor(() => service.stateFor(session.id).status === 'ready')
  assert.equal(ctx.calls.filter(call => call.kind === 'prepare').at(-1).config.reasoningEffort, 'high')
  assert.equal(service.diagnosticsFor().latest.resolvedReasoningEffort, 'high')
  assert.equal(service.diagnosticsFor().latest.reasoningEffort, 'high')
  await assert.rejects(() => service.setReasoningEffort('xhigh'), TypeError)
  await assert.rejects(() => service.setReasoningEffort('turbo'), TypeError)

  assert.equal(await service.setReasoningEffort('max'), 'max')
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
  assert.match(stream.options.messages[0].content[0].text, /Unfinished goal supplied by the harness/)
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
