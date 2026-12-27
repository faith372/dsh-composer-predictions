// Process-local timing window. No conversation, draft or suggestion text.
function displayTimes(rows) {
  const xs = rows.filter(row => row.valid && row.draw != null).map(row => row.draw).sort((a,b) => a - b)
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
    this.rows.set(entry.id, { status: entry.outcome })
    if (this.rows.size > this.limit) this.rows.delete(this.rows.keys().next().value)
  }

  update(entry) {
    const row = this.rows.get(entry.id)
    if (!row) return
    row.status = entry.outcome
    // Preserve a validated sample when a user subsequently accepts or dismisses it.
    if (entry.outcome === 'ready') row.valid = !entry.localReason
  }

  shown(entry, at) {
    if (entry.displayMs != null || (!entry.text && !entry.preview)) return false
    const now = Date.now()
    const observed = Number.isSafeInteger(at) && at >= entry.createdAt && at <= now ? at : now
    // Keep the latest display time even if the run is outside the aggregate
    // window (manual regeneration, cache hit or already cleared statistics).
    entry.displayMs = Math.max(0, observed - entry.createdAt)
    const row = this.rows.get(entry.id)
    if (!row || row.draw != null) return false
    row.draw = entry.displayMs
    return true
  }

  summary() {
    const finished = [...this.rows.values()].filter(r => r.status !== 'pending')
    return {
      limit: this.limit, finished: finished.length,
      timings: { draw: displayTimes(finished) },
    }
  }
}
