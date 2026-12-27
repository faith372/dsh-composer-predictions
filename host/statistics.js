// Process-local timing window. No conversation, draft or suggestion text.
function timings(rows, key) {
  const xs = rows.map(row => row[key]).filter(Number.isFinite).sort((a,b) => a - b)
  const n = xs.length
  if (!n) return { count: 0, median: null, average: null, p90: null }
  return {
    count: n,
    median: (xs[Math.floor((n - 1) / 2)] + xs[Math.floor(n / 2)]) / 2,
    average: xs.reduce((sum, x) => sum + x, 0) / n,
    p90: xs[Math.ceil(n * .9) - 1],
  }
}

export class PredictionStatistics {
  constructor(limit = 300) {
    this.limit = limit
    this.rows = new Map()
  }

  clear() { this.rows.clear() }

  begin(entry) {
    if (entry.manual || entry.cached) return
    this.rows.set(entry.id, { start: entry.createdAt, status: entry.outcome })
    if (this.rows.size > this.limit) this.rows.delete(this.rows.keys().next().value)
  }

  update(entry) {
    const row = this.rows.get(entry.id)
    if (!row) return
    row.status = entry.outcome
    if (entry.outcome === 'ready') {
      row.ready = Math.max(0, entry.completedAt - row.start)
      row.local = !!entry.localReason
      if (Number.isFinite(entry.firstTextAt)) row.first = Math.max(0, entry.firstTextAt - row.start)
    }
  }

  shown(entry, at) {
    const row = this.rows.get(entry.id)
    if (!row || row.draw != null || (!entry.text && !entry.preview)) return false
    const now = Date.now()
    const observed = Number.isSafeInteger(at) && at >= row.start && at <= now ? at : now
    row.draw = Math.max(0, observed - row.start)
    return true
  }

  summary() {
    const finished = [...this.rows.values()].filter(r => r.status !== 'pending')
    // Count only completed model results. A reply can finish before the
    // composer is visible, so draw and generation have independent samples.
    const model = finished.filter(r => r.ready != null && !r.local)
    return {
      limit: this.limit, finished: finished.length,
      timings: {
        draw: timings(model, 'draw'),
        first: timings(model, 'first'),
        ready: timings(model, 'ready'),
      },
    }
  }
}
