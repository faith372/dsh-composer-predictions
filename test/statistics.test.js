import assert from 'node:assert/strict'
import test from 'node:test'
import { PredictionStatistics } from '../host/statistics.js'

function ready(stats, id, ms, local = false) {
  const entry = {
    id, sessionId: id, text: '只在诊断里显示', outcome: 'ready',
    createdAt: Date.now() - 1200, resolvedReasoningEffort: 'medium',
    localReason: local ? 'timeout' : null, error: local ? 'provider unavailable' : null,
  }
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
  assert.deepEqual(Object.keys(r.timings), ['draw'])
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
  const b = { id:'b', createdAt:entry.createdAt, outcome:'pending', preview:'再看看' }
  stats.begin(b)
  stats.shown(b,b.createdAt+300)
  b.outcome = 'ready'
  b.completedAt = b.createdAt+500
  stats.update(b)
  assert.deepEqual(stats.summary().timings.draw,{count:1,median:300,average:300,p90:300})
  assert.equal(b.displayMs,300)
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
  assert.deepEqual(stats.summary().timings.draw,{count:1,median:700,average:700,p90:700})
})

test('latest retains the first display time after reset and ignores duplicate acknowledgements', () => {
  const stats = new PredictionStatistics()
  const e = ready(stats,'fresh',200)
  assert.equal(e.displayMs,200)
  stats.clear()
  assert.equal(stats.shown(e,Date.now()),false)
  assert.equal(e.displayMs,200)
  assert.equal(stats.summary().timings.draw.count,0)
})

test('manual, cached and local display times stay out of automatic model statistics', () => {
  const stats = new PredictionStatistics()
  for (const kind of ['manual','cached','localReason']) {
    const entry = { id:kind, outcome:'ready', createdAt:Date.now()-200, text:'yes', [kind]:true }
    stats.begin(entry)
    stats.update(entry)
    stats.shown(entry,entry.createdAt+12)
    assert.equal(entry.displayMs,12)
  }
  assert.equal(stats.summary().timings.draw.count,0)
})
