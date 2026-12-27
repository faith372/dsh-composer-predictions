/**
 * Composer predictions — Host half.
 *
 * Watches completed top-level turns and asks the selected prediction model for
 * one plausible next human message. The suggestion lives only in Host memory
 * until the browser accepts or dismisses it. Browser UI lives in client.js.
 */
import { PredictionService, normalizeConfig } from './host/service.js'
import { registerRoutes } from './host/http.js'

export const name = 'dsh-composer-predictions'
export const inject = ['webServer', 'llm', 'sessionQuery']

/**
 * @param {any} ctx - Host plugin context.
 * @param {Record<string, unknown>} rawConfig - editor-owned row config.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const service = new PredictionService(ctx, config)
  let routes = []
  ctx.effect(() => {
    service.start()
    routes = registerRoutes(ctx, service)
    return () => {
      for (const off of routes.splice(0)) {
        try { off?.() } catch { /* contained */ }
      }
      service.dispose()
    }
  }, 'composer-predictions: service and routes')
}
