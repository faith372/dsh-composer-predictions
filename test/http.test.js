import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test, { after } from 'node:test'
import { API_PREFIX, registerRoutes } from '../host/http.js'
import { PredictionService, normalizeConfig } from '../host/service.js'

const homes = []
after(() => { for (const dir of homes) rmSync(dir, { recursive: true, force: true }) })

function makeHost(t, { events, efforts = ['low'], usage } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-composer-predictions-http-'))
  homes.push(home)
  process.env.DSH_HOME = home
  const handlers = new Map()
  const session = {
    id: 'session-http',
    seq: 5,
    header: {},
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    deriveMessages: () => [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '先跑一下测试。' }] },
      { role: 'assistant', content: [{ type: 'text', text: '测试全部通过，还需要我补一份总结吗？' }] },
    ],
  }
  const hostCtx = {
    llm: {
      async prepareCall(config, signal, configure) {
        const offered = efforts.map(id => typeof id === 'string' ? { id } : id)
        return {
          config: typeof configure === 'function' ? configure(config, { reasoning: { efforts: offered } }) : config,
          stream(options) {
            llmCalls.push({ sessionId: options.sessionId, system: options.system, config: options })
            return (async function* () {
              yield { type: 'text-delta', text: ' 好，再补一份简短总结。 ' }
              if (usage !== undefined) yield { type: 'usage', usage }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      },
    },
    get(name) {
      if (name === 'sessionQuery' && events !== undefined) {
        return {
          observeSession: async () => ({
            header: {},
            events,
            data: { seq: events.length },
            [Symbol.dispose]() {},
          }),
        }
      }
      return undefined
    },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => handlers.set(event, (handlers.get(event) ?? []).filter(item => item !== handler))
    },
    logger: { warn() {}, info() {} },
  }
  const service = new PredictionService(hostCtx, normalizeConfig({}))
  const llmCalls = []
  service.start()
  const routes = new Map()
  const disposers = registerRoutes({
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  }, service)
  t.after(() => {
    for (const dispose of disposers) dispose()
    service.dispose()
  })
  return {
    session,
    service,
    llmCalls,
    completeTurn(turn = 1) {
      for (const handler of [...(handlers.get('session/event') ?? [])]) {
        handler(session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
      }
    },
    request: (method, path, body, headers = {}) => request(routes, method, path, body, headers),
  }
}

async function request(routes, method, path, body, extraHeaders = {}) {
  const url = new URL(path, 'http://127.0.0.1')
  const route = routes.get(url.pathname)
  assert.ok(route, `no route registered for ${url.pathname}`)
  const headers = { ...extraHeaders }
  let payload
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body)
    if (headers['content-type'] === undefined) headers['content-type'] = 'application/json'
  }
  const req = Readable.from(payload === undefined ? [] : [Buffer.from(payload, 'utf8')])
  req.method = method
  req.url = path
  req.headers = headers
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    writableEnded: false,
    setHeader(key, value) { this.headers[String(key).toLowerCase()] = value },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk)
      this.writableEnded = true
    },
  }
  await route.handler(req, res)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.match(String(res.headers['content-type']), /^application\/json/)
  return { status: res.statusCode, headers: res.headers, body: res.body === '' ? null : JSON.parse(res.body) }
}

async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('routes are registered under the plugin prefix and report idle state', async t => {
  const host = makeHost(t)
  const state = await host.request('GET', `${API_PREFIX}/state?sessionId=${host.session.id}`)
  assert.equal(state.status, 200)
  assert.deepEqual(state.body, { enabled: true, status: 'idle', prediction: null })

  const unknown = await host.request('GET', `${API_PREFIX}/state`)
  assert.equal(unknown.status, 200)
  assert.deepEqual(unknown.body, { enabled: true, status: 'idle', prediction: null })

  const settings = await host.request('GET', `${API_PREFIX}/settings`)
  assert.equal(settings.status, 200)
  assert.deepEqual(settings.body, { enabled: true, style: 'balanced', predictHistory: true, reasoningEffort: 'auto' })

  const diagnostics = await host.request('GET', `${API_PREFIX}/diagnostics`)
  assert.equal(diagnostics.status, 200)
  assert.deepEqual(diagnostics.body, {
    enabled: true, style: 'balanced', reasoningEffort: 'auto', latest: null,
    stats: {
      limit: 300, finished: 0,
      timings: { draw:{count:0, median:null, average:null, p90:null} },
    },
  })

  const wrongMethod = await host.request('GET', `${API_PREFIX}/accept`)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.body.ok, false)
})

test('POST /settings validates and persists enable and style patches', async t => {
  const host = makeHost(t)
  const style = await host.request('POST', `${API_PREFIX}/settings`, { style: 'proactive' })
  assert.equal(style.status, 200)
  assert.deepEqual(style.body, { ok: true, enabled: true, style: 'proactive', predictHistory: true, reasoningEffort: 'auto' })
  assert.equal(host.service.style, 'proactive')

  const both = await host.request('POST', `${API_PREFIX}/settings`, { enabled: false, style: 'balanced' })
  assert.equal(both.status, 200)
  assert.deepEqual(both.body, { ok: true, enabled: false, style: 'balanced', predictHistory: true, reasoningEffort: 'auto' })
  assert.deepEqual((await host.request('GET', `${API_PREFIX}/settings`)).body, { enabled: false, style: 'balanced', predictHistory: true, reasoningEffort: 'auto' })

  const removedStyle = await host.request('POST', `${API_PREFIX}/settings`, { style: 'concise' })
  assert.equal(removedStyle.status, 400)
  assert.match(removedStyle.body.error, /balanced, proactive/)
  const invalidStyle = await host.request('POST', `${API_PREFIX}/settings`, { style: 'rambling' })
  assert.equal(invalidStyle.status, 400)
  assert.match(invalidStyle.body.error, /balanced, proactive/)
  const invalidEnabled = await host.request('POST', `${API_PREFIX}/settings`, { enabled: 'false' })
  assert.equal(invalidEnabled.status, 400)
  const empty = await host.request('POST', `${API_PREFIX}/settings`, {})
  assert.equal(empty.status, 400)
  const effort = await host.request('POST', `${API_PREFIX}/settings`, { reasoningEffort: 'high' })
  assert.equal(effort.status, 200)
  assert.deepEqual(effort.body, { ok: true, enabled: false, style: 'balanced', predictHistory: true, reasoningEffort: 'high' })
  const invalidEffort = await host.request('POST', `${API_PREFIX}/settings`, { reasoningEffort: 'turbo' })
  assert.equal(invalidEffort.status, 400)
  assert.match(invalidEffort.body.error, /auto, low, medium, high, max/)
  assert.deepEqual((await host.request('GET', `${API_PREFIX}/settings`)).body, { enabled: false, style: 'balanced', predictHistory: true, reasoningEffort: 'high' })
})

test('rejects malformed or unsafe request bodies', async t => {
  const host = makeHost(t)
  const wrongType = await host.request('POST', `${API_PREFIX}/settings`, { enabled: true }, { 'content-type': 'text/plain' })
  assert.equal(wrongType.status, 415)
  const invalidJson = await host.request('POST', `${API_PREFIX}/settings`, '{')
  assert.equal(invalidJson.status, 400)
  const arrayBody = await host.request('POST', `${API_PREFIX}/settings`, '[]')
  assert.equal(arrayBody.status, 400)
  const oversized = await host.request('POST', `${API_PREFIX}/settings`, JSON.stringify({ enabled: true, pad: 'x'.repeat(17000) }))
  assert.equal(oversized.status, 413)
  const emptyAccept = await host.request('POST', `${API_PREFIX}/accept`, { sessionId: host.session.id })
  assert.equal(emptyAccept.status, 400)
  assert.equal(host.service.enabled, true)
})

test('ready state is readable and accept consumes it once', async t => {
  const host = makeHost(t)
  host.completeTurn(1)
  await waitFor(() => host.service.stateFor(host.session.id).status === 'ready')

  const state = await host.request('GET', `${API_PREFIX}/state?sessionId=${encodeURIComponent(host.session.id)}`)
  assert.equal(state.status, 200)
  assert.equal(state.body.status, 'ready')
  assert.equal(state.body.prediction.text, '好，再补一份简短总结。')
  assert.equal(typeof state.body.prediction.id, 'string')
  const id = state.body.prediction.id

  const accepted = await host.request('POST', `${API_PREFIX}/accept`, { sessionId: host.session.id, predictionId: id })
  assert.equal(accepted.status, 200)
  assert.deepEqual(accepted.body, { ok: true })
  const stale = await host.request('POST', `${API_PREFIX}/accept`, { sessionId: host.session.id, predictionId: id })
  assert.equal(stale.status, 200)
  assert.deepEqual(stale.body, { ok: false, reason: 'missing' })
  assert.equal((await host.request('GET', `${API_PREFIX}/state?sessionId=${host.session.id}`)).body.status, 'idle')
})

test('dismiss accepts an optional id and ignores missing sessions', async t => {
  const host = makeHost(t)
  const missing = await host.request('POST', `${API_PREFIX}/dismiss`, { sessionId: 'not-a-session' })
  assert.equal(missing.status, 200)
  assert.deepEqual(missing.body, { ok: true, already: true })

  host.completeTurn(2)
  await waitFor(() => host.service.stateFor(host.session.id).status === 'ready')
  const id = host.service.stateFor(host.session.id).prediction.id
  const wrongId = await host.request('POST', `${API_PREFIX}/dismiss`, { sessionId: host.session.id, predictionId: 'older-id' })
  assert.deepEqual(wrongId.body, { ok: false, reason: 'stale' })
  const dismissed = await host.request('POST', `${API_PREFIX}/dismiss`, { sessionId: host.session.id, predictionId: id })
  assert.deepEqual(dismissed.body, { ok: true })
  assert.equal((await host.request('GET', `${API_PREFIX}/state?sessionId=${host.session.id}`)).body.status, 'idle')
})

test('updating a style over HTTP refreshes a ready suggestion under the new style', async t => {
  const host = makeHost(t)
  host.completeTurn(1)
  await waitFor(() => host.service.stateFor(host.session.id).status === 'ready')
  const before = host.service.stateFor(host.session.id).prediction
  assert.equal(host.llmCalls.length, 1)
  const changed = await host.request('POST', `${API_PREFIX}/settings`, { style: 'proactive' })
  assert.equal(changed.status, 200)
  assert.equal(changed.body.style, 'proactive')
  await host.request('POST', `${API_PREFIX}/ensure`, { sessionId: host.session.id })
  await waitFor(() => {
    const state = host.service.stateFor(host.session.id)
    return state.status === 'ready' && state.prediction.id !== before.id
  })
  const refreshed = (await host.request('GET', `${API_PREFIX}/state?sessionId=${host.session.id}`)).body
  assert.equal(refreshed.status, 'ready')
  assert.equal(refreshed.prediction.turn, 1)
  assert.equal(host.llmCalls.length, 2)
  assert.match(host.llmCalls.at(-1).system, /Style preference — proactive/)
  const disabled = await host.request('POST', `${API_PREFIX}/settings`, { enabled: false })
  assert.equal(disabled.status, 200)
  assert.deepEqual((await host.request('GET', `${API_PREFIX}/state?sessionId=${host.session.id}`)).body, {
    enabled: false, status: 'disabled', prediction: null,
  })
})

function storedEvents() {
  let seq = 0
  const push = (type, data, extra = {}) => ({ type, seq: ++seq, time: seq, ...extra, data })
  const content = value => [{ type: 'text', text: value }]
  return [
    push('request/header', { header: { config: { provider: 'stored-p', model: 'stored-m' } }, reason: 'initial' }),
    push('turn/start', { turn: 4 }),
    push('user/message', { role: 'user', source: { kind: 'user' }, content: content('把旧对话的下一步也补上。') }, { surfaceOp: 'append' }),
    push('assistant/message', { turn: 4, step: 1, message: { role: 'assistant', content: content('已经补上，要我顺便跑一下回归测试吗？') }, stream: [] }, { surfaceOp: 'append' }),
    push('turn/end', { turn: 4, reason: { kind: 'completed' } }),
  ]
}

test('diagnostics over HTTP expose usage and regenerate the latest suggestion', async t => {
  const host = makeHost(t, {
    events: storedEvents(),
    efforts: ['low', 'medium', 'high', 'max'],
    usage: { inputTokens: 80, outputTokens: 12, cacheReadTokens: 20, totalTokens: 112 },
  })
  host.completeTurn(1)
  await waitFor(() => host.service.stateFor(host.session.id).status === 'ready')
  const firstId = host.service.stateFor(host.session.id).prediction.id
  assert.equal(host.llmCalls[0].config.reasoningEffort, 'low')

  const diagResponse = await host.request('GET', `${API_PREFIX}/diagnostics`)
  assert.equal(diagResponse.status, 200)
  const diagnostics = diagResponse.body
  assert.equal(diagnostics.enabled, true)
  assert.equal(diagnostics.reasoningEffort, 'auto')
  assert.equal(diagnostics.latest.sessionId, host.session.id)
  assert.equal(diagnostics.latest.status, 'ready')
  assert.equal(diagnostics.latest.provider, 'p')
  assert.equal(diagnostics.latest.model, 'm')
  assert.equal(diagnostics.latest.reasoningEffort, 'auto')
  assert.equal(diagnostics.latest.resolvedReasoningEffort, 'low')
  assert.equal(typeof diagnostics.latest.elapsedMs, 'number')
  assert.ok(diagnostics.latest.elapsedMs >= 0)
  assert.deepEqual(diagnostics.latest.tokens, {
    totalTokens: 112, inputTokens: 100, outputTokens: 12, cacheReadTokens: 20,
  })
  assert.equal(diagnostics.latest.canRegenerate, true)
  assert.match(diagnostics.latest.preview, /再补一份简短总结/)

  const regenerated = await host.request('POST', `${API_PREFIX}/regenerate`, { sessionId: host.session.id })
  assert.equal(regenerated.status, 200)
  assert.deepEqual(regenerated.body, { ok: true, action: 'started', sessionId: host.session.id })
  await waitFor(() => host.service.stateFor(host.session.id).status === 'ready')
  assert.notEqual(host.service.stateFor(host.session.id).prediction.id, firstId)
  assert.equal(host.llmCalls.length, 2)
  // History reconstruction supplies the stored route and transcript when regenerating.
  assert.equal(host.llmCalls[1].config.provider, 'stored-p')
  assert.equal(host.llmCalls[1].config.reasoningEffort, 'low')

  const changed = await host.request('POST', `${API_PREFIX}/settings`, { reasoningEffort: 'max' })
  assert.equal(changed.status, 200)
  assert.deepEqual(changed.body, { ok: true, enabled: true, style: 'balanced', predictHistory: true, reasoningEffort: 'max' })
  await host.request('POST', `${API_PREFIX}/ensure`, { sessionId: host.session.id })
  await waitFor(() => host.llmCalls.length === 3)
  await waitFor(() => host.service.stateFor(host.session.id).status === 'ready')
  assert.equal(host.llmCalls[2].config.reasoningEffort, 'max')
  assert.equal((await host.request('GET', `${API_PREFIX}/diagnostics`)).body.latest.resolvedReasoningEffort, 'max')

  assert.equal((await host.request('POST', `${API_PREFIX}/regenerate`, { sessionId: '' })).status, 400)
  assert.equal((await host.request('GET', `${API_PREFIX}/regenerate`)).status, 405)
  assert.equal((await host.request('POST', `${API_PREFIX}/diagnostics`, {})).status, 405)
})

test('POST /ensure predicts from stored history for an older conversation', async t => {
  const host = makeHost(t, { events: storedEvents() })
  const first = await host.request('POST', `${API_PREFIX}/ensure`, { sessionId: 'old-session' })
  assert.equal(first.status, 200)
  assert.deepEqual(first.body, { ok: true, action: 'started' })
  await waitFor(() => host.service.stateFor('old-session').status === 'ready')
  assert.equal(host.llmCalls.length, 1)
  assert.equal(host.llmCalls[0].sessionId, 'old-session')
  assert.equal(host.llmCalls[0].config.provider, 'stored-p')
  assert.match(host.llmCalls[0].system, /Style preference — balanced/)

  const existing = await host.request('POST', `${API_PREFIX}/ensure`, { sessionId: 'old-session' })
  assert.deepEqual(existing.body, { ok: true, action: 'existing' })
  assert.equal(host.llmCalls.length, 1)

  const state = (await host.request('GET', `${API_PREFIX}/state?sessionId=old-session`)).body
  assert.equal(state.status, 'ready')
  const accepted = await host.request('POST', `${API_PREFIX}/accept`, { sessionId: 'old-session', predictionId: state.prediction.id })
  assert.deepEqual(accepted.body, { ok: true })
  const handled = await host.request('POST', `${API_PREFIX}/ensure`, { sessionId: 'old-session' })
  assert.deepEqual(handled.body, { ok: true, action: 'handled' })
  assert.equal(host.llmCalls.length, 1)

  assert.equal((await host.request('POST', `${API_PREFIX}/ensure`, { sessionId: '' })).status, 400)
  assert.equal((await host.request('GET', `${API_PREFIX}/ensure`)).status, 405)
})

test('history switch blocks automatic old requests but permits explicit regeneration', async t => {
  const host = makeHost(t, { events: storedEvents() })
  const post = (path, body) => host.request('POST', API_PREFIX + path, body)
  assert.equal((await post('/settings', {predictHistory: 0})).status, 400)
  assert.equal((await post('/settings', {predictHistory: false, style:'natural'})).body.predictHistory, false)
  await post('/ensure', {sessionId:'old'})
  assert.equal(host.llmCalls.length, 0)
  await post('/regenerate', {sessionId:'old'})
  await waitFor(() => host.llmCalls.length === 1)
  assert.match(host.llmCalls[0].system, /Style preference — natural/)
})

test('GET state with wait returns the settled result without a second poll', async t => {
  const host = makeHost(t)
  host.completeTurn(1)
  const state = await host.request('GET', API_PREFIX + '/state?wait=1&sessionId=' + host.session.id)
  assert.equal(state.body.status, 'ready')
  assert.equal(state.body.prediction.turn, 1)
})

test('legacy requests switch to adaptive and report target and resolved effort', async t => {
  const host = makeHost(t, {efforts:['off','low','max']})
  const saved = await host.request('POST', API_PREFIX + '/settings', {reasoningEffort:'dynamic'})
  assert.equal(saved.body.reasoningEffort, 'adaptive')
  host.completeTurn(1)
  await waitFor(() => host.llmCalls.length === 1)
  const d = (await host.request('GET', API_PREFIX + '/diagnostics')).body.latest
  assert.equal(d.dynamicTarget, 'low')
  assert.equal(d.dynamicReason, 'direct')
  assert.equal(d.resolvedReasoningEffort, 'low')
  assert.equal(host.llmCalls[0].config.reasoningEffort, 'low')
})

test('only opt-in clients see provisional text and the host refuses early acceptance', async t => {
  const host = makeHost(t)
  const { service, session, request } = host
  const url = API_PREFIX + '/state?sessionId=' + session.id
  let finish
  const gate = new Promise(r => { finish = r })
  service.ctx.llm.prepareCall = async config => ({config, async *stream() {
    yield {type:'reasoning-delta', text:'should never be visible.'}
    yield {type:'text-delta', text:'继续验证。'}
    await gate
    yield {type:'finish', reason:{kind:'stop'}}
  }})
  host.completeTurn()
  const legacy = request('GET', url + '&wait=1')
  const draft = (await request('GET', url + '&wait=1&preview=1')).body
  assert.equal(draft.status, 'preview')
  assert.equal(draft.prediction.text, '继续验证。')
  assert.equal((await request('GET', url)).body.prediction, null)
  assert.equal(service.accept(session.id, draft.prediction.id).ok, false)
  finish()
  const ready = (await legacy).body
  assert.equal(ready.status, 'ready')
  assert.equal(ready.prediction.id, draft.prediction.id)
  assert.equal(service.accept(session.id, ready.prediction.id).ok, true)
})

test('adaptive settings, measurement acknowledgements, stale regeneration ids and reset', async t => {
  const host = makeHost(t, { efforts: ['low', 'medium', 'high', 'max'] })
  const post = (path, body) => host.request('POST', API_PREFIX + path, body)
  const get = async () => (await host.request('GET', API_PREFIX + '/diagnostics')).body.stats
  const cfg = await post('/settings', { reasoningEffort: 'adaptive' })
  assert.equal(cfg.body.reasoningEffort, 'adaptive')
  assert.equal((await post('/settings', { variant: 'B' })).status, 400)
  host.completeTurn()
  await waitFor(() => host.service.stateFor(host.session.id).status === 'ready')
  const ref = { sessionId: host.session.id, predictionId: host.service.stateFor(host.session.id).prediction.id }
  assert.equal((await post('/regenerate', { ...ref, predictionId: 'old' })).body.reason, 'stale')
  assert.equal((await post('/regenerate', { predictionId: 'old' })).status, 400)
  assert.equal((await post('/feedback', { ...ref, action: 'edit' })).status, 400)
  assert.equal((await post('/feedback', { ...ref, action: 'inserted' })).status, 400)
  assert.equal((await post('/feedback', { ...ref, action: 'shown' })).body.recorded, true)
  assert.equal((await post('/feedback', { ...ref, action: 'shown' })).body.recorded, false)
  assert.equal((await post('/accept', ref)).body.ok, true)
  assert.equal((await get()).timings.draw.count, 1)
  const {latest,stats} = host.service.diagnosticsFor()
  assert.equal(stats.timings.draw.median,latest.displayMs)
  assert.deepEqual(Object.keys(stats.timings),['draw'])
  assert.equal('firstTextMs' in latest,false)
  assert.equal((await post('/statistics/reset', { reset: false })).status, 400)
  assert.equal((await post('/statistics/reset', { reset: true })).body.ok, true)
  assert.equal((await get()).timings.draw.count, 0)
  assert.equal(host.service.diagnosticsFor().latest.displayMs,latest.displayMs)
  assert.equal((await post('/feedback', { ...ref, action: 'shown' })).body.recorded, false)
  assert.equal(host.service.diagnosticsFor().latest.status, 'accepted')
})

test('model picker lists only registered text pairs and handles unavailable adapters independently', async t => {
  const host = makeHost(t)
  const llm = host.service.ctx.llm
  const models = API_PREFIX + '/models'
  assert.equal((await host.request('POST',models,{})).status,405)
  assert.deepEqual((await host.request('GET',models)).body,{models:[],partial:true})
  llm.listProviders = () => [{id:'one',secret:'hidden'},{id:'two'},{id:'broken'},{id:'one'}]
  llm.listModels = async provider => {
    if (provider === 'broken') throw Error('private error detail')
    return [{id:'same/model',provider,apiKey:'secret'}, {id:'same/model'}, {id:'only-images',inputModalities:['image']},
      {id:'wrong',provider:'spoof'}, {id:' '}]
  }
  const first = {provider:'one',model:'same/model'}
  const second = {provider:'two',model:'same/model'}
  assert.deepEqual((await host.request('GET',models)).body,{models:[first,second],partial:true})
  const select = predictionRoute => host.request('POST',API_PREFIX + '/settings',{predictionRoute})
  for (const route of [{},'two', {model:'same/model'}, {provider:'two',model:'unlisted'}, {...second,apiKey:'secret'}]) {
    assert.equal((await select(route)).status,400)
  }
  assert.equal(host.service.preferences().predictionRoute,undefined)
  assert.deepEqual((await select(second)).body.predictionRoute,second)
  assert.equal(host.llmCalls.length,0)
  host.completeTurn()
  await waitFor(() => host.service.stateFor(host.session.id).status === 'ready')
  assert.equal(host.llmCalls[0].config.provider,'two')
  assert.equal(host.llmCalls[0].config.model,'same/model')
  assert.deepEqual(host.session.requestHeader().config,{provider:'p',model:'m'})
  assert.deepEqual((await select(first)).body.predictionRoute,first)
  assert.equal(host.service.stateFor(host.session.id).prediction,null)
  await host.service.ensurePrediction(host.session.id)
  await waitFor(() => host.service.stateFor(host.session.id).status === 'ready')
  assert.equal(host.llmCalls[1].config.provider,'one')
  llm.listModels = async () => []
  assert.equal((await select(null)).body.predictionRoute,undefined)
  host.completeTurn(2)
  await waitFor(() => host.llmCalls.length === 3)
  assert.equal(host.llmCalls[2].config.provider,'p')
})
