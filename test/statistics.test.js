import assert from 'node:assert/strict'
import test from 'node:test'
import { PredictionStatistics } from '../host/statistics.js'

function ready(stats, id, ms, local = false) {
  const entry = {
    id, sessionId: id, text: '只在诊断里显示', outcome: 'ready',
    createdAt: Date.now() - 1200, resolvedReasoningEffort: 'medium',
    localReason: local ? 'timeout' : null, error: local ? 'provider unavailable' : null,
  }
  entry.firstTextAt = entry.createdAt + ms / 2
  entry.completedAt = entry.createdAt + ms
  stats.begin(entry)
  stats.update(entry)
  stats.shown(entry,entry.createdAt+ms)
  return entry
}

test('bounded model-only window computes medians, means and nearest-rank P90', () => {
  const stats = new PredictionStatistics(11)
  ready(stats, 'expired', 1200)
  for (let i=1; i<=10; i++) ready(stats, String(i), 100*i)
  ready(stats, 'local', 5, true)
  stats.begin({ id:'manual', manual:true, outcome:'ready' })
  stats.begin({ id:'cache', cached:true, outcome:'ready' })
  const r = stats.summary()
  assert.equal(r.finished,11)
  assert.equal(stats.rows.has('expired'),false)
  assert.deepEqual(r.timings.draw,{ count:10, median:550, average:550, p90:900 })
  assert.deepEqual(r.timings.first,{ count:10, median:275, average:275, p90:450 })
  assert.deepEqual(r.timings.ready,r.timings.draw)
  assert.doesNotMatch(JSON.stringify([...stats.rows.values()]),/只在诊断|unavailable/)
  stats.clear()
  assert.equal(stats.summary().timings.draw.median,null)
})

test('a preview counts once after validation, never after error or reset', () => {
  const stats = new PredictionStatistics()
  const entry = { id:'a', createdAt:Date.now()-900, outcome:'pending', preview:'看看' }
  stats.begin(entry)
  assert.equal(stats.shown(entry,entry.createdAt+220),true)
  assert.equal(stats.shown(entry,entry.createdAt+240),false)
  assert.equal(stats.summary().timings.draw.count,0)
  entry.outcome = 'error'
  stats.update(entry)
  assert.equal(stats.summary().timings.draw.count,0)
  const b = { ...entry, id:'b', outcome:'pending' }
  stats.begin(b)
  stats.shown(b,b.createdAt+300)
  b.outcome = 'ready'
  b.completedAt = b.createdAt+500
  stats.update(b)
  const {draw,first,ready} = stats.summary().timings
  assert.deepEqual([draw.median,first.median,ready.median],[300,null,500])
  stats.clear()
  stats.update(b)
  assert.equal(stats.shown(b),false)
  assert.equal(stats.summary().finished,0)
})

test('unseen completions and slow display do not dilute each other', () => {
  const stats = new PredictionStatistics()
  for (const id of ['a','b']) {
    const entry = { id, text:'test', createdAt:Date.now()-900, outcome:'ready' }
    entry.completedAt = entry.createdAt+100
    stats.begin(entry)
    stats.update(entry)
    if (id === 'b') stats.shown(entry,entry.createdAt+700)
  }
  const {draw,ready} = stats.summary().timings
  assert.deepEqual([draw.count,draw.median,ready.count,ready.median],[1,700,2,100])
})
