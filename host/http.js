/** Loopback-authenticated JSON routes consumed by the browser half. */
import { STYLE_IDS } from './prompt.js'
import { REASONING_EFFORT_IDS } from './service.js'

export const API_PREFIX = '/api/dsh-composer-predictions'
const MAX_BODY_BYTES = 16 * 1024

/** Answer one JSON payload without touching the response twice. */
function sendJson(res, status, value) {
  if (res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(value))
}

/** Read one small JSON object body; throws a status-carrying error when unusable. */
async function readJson(req) {
  const type = String(req.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') throw Object.assign(new Error('expected application/json'), { status: 415 })
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('request body is too large'), { status: 413 })
    chunks.push(buffer)
  }
  let value
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('invalid JSON body'), { status: 400 })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('invalid JSON body'), { status: 400 })
  }
  return value
}

/** Convert one thrown handler error into its HTTP status and message. */
function failure(res, error) {
  const status = Number.isInteger(error?.status) ? error.status : 500
  sendJson(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) })
}

/**
 * Register every route owned by one active service instance.
 * @param {any} ctx - Host context carrying webServer.
 * @param {import('./service.js').PredictionService} service - active prediction service.
 * @returns {Array<() => void>} route disposers.
 */
export function registerRoutes(ctx, service) {
  const routes = []
  const add = (path, handler) => {
    routes.push(ctx.webServer.register({ kind: 'exact', path: API_PREFIX + path, handler }))
  }

  add('/state', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const id = url.searchParams.get('sessionId') ?? ''
    const preview = url.searchParams.get('preview') === '1'
    const state = req.method === 'GET' && url.searchParams.get('wait') === '1'
      ? await service.waitForState(id, res, preview)
      : service.stateFor(id, preview)
    if (!res.destroyed) sendJson(res, 200, state)
  })

  add('/models', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false })
    try {
      sendJson(res, 200, await service.modelCatalog())
    } catch {
      sendJson(res, 503, { ok: false, error: 'model list unavailable' })
    }
  })

  add('/settings', async (req, res) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendJson(res, 200, service.preferences())
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      const body = await readJson(req)
      const patch = {}
      if (Object.hasOwn(body, 'predictionRoute')) patch.predictionRoute = body.predictionRoute
      if (Object.hasOwn(body, 'enabled')) {
        if (typeof body.enabled !== 'boolean') throw Object.assign(new Error('enabled must be a boolean'), { status: 400 })
        patch.enabled = body.enabled
      }
      if (Object.hasOwn(body, 'predictHistory')) {
        if (typeof body.predictHistory !== 'boolean') throw Object.assign(new Error('predictHistory must be a boolean'), { status: 400 })
        patch.predictHistory = body.predictHistory
      }
      if (Object.hasOwn(body, 'style')) {
        if (!STYLE_IDS.includes(body.style)) throw Object.assign(new Error('style must be one of: ' + STYLE_IDS.join(', ')), { status: 400 })
        patch.style = body.style
      }
      if (Object.hasOwn(body, 'reasoningEffort')) {
        if (body.reasoningEffort !== 'dynamic' && !REASONING_EFFORT_IDS.includes(body.reasoningEffort)) {
          throw Object.assign(new Error('reasoningEffort must be one of: ' + REASONING_EFFORT_IDS.join(', ')), { status: 400 })
        }
        patch.reasoningEffort = body.reasoningEffort
      }
      if (Object.keys(patch).length === 0) throw Object.assign(new Error('nothing to update'), { status: 400 })
      const applied = await service.applyPreferences(patch)
      sendJson(res, 200, { ok: true, ...applied })
    } catch (error) {
      failure(res, error)
    }
  })

  add('/diagnostics', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    sendJson(res, 200, service.diagnosticsFor())
  })

  add('/feedback', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false })
    try {
      const body = await readJson(req)
      if (body.action !== 'shown' || typeof body.predictionId !== 'string'
        || typeof body.sessionId !== 'string') return sendJson(res, 400, { ok: false })
      sendJson(res, 200, { ok: true, recorded: service.feedback(body) })
    } catch (error) { failure(res, error) }
  })

  add('/statistics/reset', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false })
    try {
      const body = await readJson(req)
      if (body.reset !== true) return sendJson(res, 400, { ok: false })
      service.stats.clear()
      sendJson(res, 200, { ok: true })
    } catch (error) { failure(res, error) }
  })

  add('/ensure', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      const body = await readJson(req)
      if (typeof body.sessionId !== 'string' || body.sessionId === '') {
        sendJson(res, 400, { ok: false, error: 'sessionId is required' })
        return
      }
      sendJson(res, 200, await service.ensurePrediction(body.sessionId))
    } catch (error) {
      failure(res, error)
    }
  })

  add('/regenerate', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      const body = await readJson(req)
      let sessionId
      if (Object.hasOwn(body, 'sessionId')) {
        if (typeof body.sessionId !== 'string' || body.sessionId === '') {
          sendJson(res, 400, { ok: false, error: 'sessionId must be a non-empty string when provided' })
          return
        }
        sessionId = body.sessionId
      }
      if (body.predictionId !== undefined && (!sessionId || typeof body.predictionId !== 'string' || !body.predictionId)) {
        return sendJson(res, 400, { ok: false, error: 'sessionId and predictionId are required for targeted regeneration' })
      }
      sendJson(res, 200, await service.regenerate(sessionId, body.predictionId))
    } catch (error) {
      failure(res, error)
    }
  })

  add('/accept', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      const body = await readJson(req)
      if (typeof body.sessionId !== 'string' || body.sessionId === '' || typeof body.predictionId !== 'string' || body.predictionId === '') {
        sendJson(res, 400, { ok: false, error: 'sessionId and predictionId are required' })
        return
      }
      sendJson(res, 200, service.accept(body.sessionId, body.predictionId))
    } catch (error) {
      failure(res, error)
    }
  })

  add('/dismiss', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      const body = await readJson(req)
      if (typeof body.sessionId !== 'string' || body.sessionId === '') {
        sendJson(res, 400, { ok: false, error: 'sessionId is required' })
        return
      }
      const predictionId = typeof body.predictionId === 'string' && body.predictionId !== '' ? body.predictionId : undefined
      sendJson(res, 200, service.dismiss(body.sessionId, predictionId))
    } catch (error) {
      failure(res, error)
    }
  })

  return routes
}
