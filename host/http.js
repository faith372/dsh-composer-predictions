/** Loopback-authenticated JSON routes consumed by the browser half. */
import { STYLE_IDS } from './prompt.js'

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
    sendJson(res, 200, service.stateFor(url.searchParams.get('sessionId') ?? ''))
  })

  add('/settings', async (req, res) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendJson(res, 200, { enabled: service.enabled, style: service.style })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      const body = await readJson(req)
      const patch = {}
      if (Object.hasOwn(body, 'enabled')) {
        if (typeof body.enabled !== 'boolean') throw Object.assign(new Error('enabled must be a boolean'), { status: 400 })
        patch.enabled = body.enabled
      }
      if (Object.hasOwn(body, 'style')) {
        if (!STYLE_IDS.includes(body.style)) throw Object.assign(new Error('style must be one of: ' + STYLE_IDS.join(', ')), { status: 400 })
        patch.style = body.style
      }
      if (Object.keys(patch).length === 0) throw Object.assign(new Error('nothing to update'), { status: 400 })
      if (patch.style !== undefined) await service.setStyle(patch.style)
      if (patch.enabled !== undefined) await service.setEnabled(patch.enabled)
      sendJson(res, 200, { ok: true, enabled: service.enabled, style: service.style })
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
