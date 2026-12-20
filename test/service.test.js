import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { PredictionService, normalizeConfig } from '../host/service.js'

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

function makeCtx({ stream, prepareError } = {}) {
  const handlers = new Map()
  const calls = []
  const logs = { warn: [], info: [] }
  const ctx = {
    llm: {
      async prepareCall(config, signal, configure) {
        if (prepareError !== undefined) throw prepareError
        const prepared = {
          config: typeof configure === 'function'
            ? configure(config, { reasoning: { efforts: [{ id: 'high' }, { id: 'low' }] } })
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

  assert.deepEqual(service.accept(session.id, state.prediction.id), { ok: true })
  assert.deepEqual(service.stateFor(session.id), { enabled: true, status: 'idle', prediction: null })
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
  assert.deepEqual(stored, { enabled: false, style: 'proactive' })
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

  reply = '这会被截断'
  finish = { kind: 'length' }
  const cut = makeSession({ id: 'cut' })
  endTurn(ctx, cut, 1)
  await waitFor(() => ctx.calls.filter(call => call.kind === 'stream').length === 2)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(service.stateFor(cut.id), { enabled: true, status: 'idle', prediction: null })

  finish = { kind: 'error', failure: { message: 'upstream unavailable' } }
  const broken = makeSession({ id: 'broken' })
  endTurn(ctx, broken, 1)
  await waitFor(() => service.stateFor('broken').status === 'error')
  assert.deepEqual(service.stateFor('broken'), { enabled: true, status: 'error', prediction: null })
  assert.ok(ctx.logs.warn.some(args => String(args.join(' ')).includes('upstream unavailable')))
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
