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

function makeHost(t) {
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
        return {
          config: typeof configure === 'function' ? configure(config, { reasoning: { efforts: [{ id: 'low' }] } }) : config,
          stream(options) {
            llmCalls.push({ sessionId: options.sessionId, system: options.system })
            return (async function* () {
              yield { type: 'text-delta', text: ' 好，再补一份简短总结。 ' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      },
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
  assert.deepEqual(settings.body, { enabled: true, style: 'balanced' })

  const wrongMethod = await host.request('GET', `${API_PREFIX}/accept`)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.body.ok, false)
})

test('POST /settings validates and persists enable and style patches', async t => {
  const host = makeHost(t)
  const style = await host.request('POST', `${API_PREFIX}/settings`, { style: 'proactive' })
  assert.equal(style.status, 200)
  assert.deepEqual(style.body, { ok: true, enabled: true, style: 'proactive' })
  assert.equal(host.service.style, 'proactive')

  const both = await host.request('POST', `${API_PREFIX}/settings`, { enabled: false, style: 'balanced' })
  assert.equal(both.status, 200)
  assert.deepEqual(both.body, { ok: true, enabled: false, style: 'balanced' })
  assert.deepEqual((await host.request('GET', `${API_PREFIX}/settings`)).body, { enabled: false, style: 'balanced' })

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
  assert.deepEqual((await host.request('GET', `${API_PREFIX}/settings`)).body, { enabled: false, style: 'balanced' })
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
