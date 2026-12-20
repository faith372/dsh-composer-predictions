import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyGoalChange,
  extractGoalFromEvents,
  reconstructTranscript,
} from '../host/history.js'

const text = value => [{ type: 'text', text: value }]

function makeLog() {
  let seq = 0
  const push = (type, data, extra = {}) => ({ type, seq: ++seq, time: seq, ...extra, data })
  const log = {
    push,
    header(provider = 'stored-p', model = 'stored-m') {
      return push('request/header', { header: { config: { provider, model } }, reason: 'initial' })
    },
    turnStart(turn) { return push('turn/start', { turn }) },
    user(value, extra = {}) {
      return push('user/message', { role: 'user', source: { kind: 'user' }, content: text(value) }, { surfaceOp: 'append', ...extra })
    },
    injected(value) {
      return push('user/message', { role: 'user', source: { kind: 'runtime-context' }, content: text(value) }, { surfaceOp: 'append' })
    },
    assistant(turn, value, extra = {}) {
      return push('assistant/message', {
        turn, step: 1, message: { role: 'assistant', content: text(value) }, stream: [],
      }, { surfaceOp: 'append', ...extra })
    },
    turnEnd(turn, kind = 'completed') {
      return push('turn/end', { turn, reason: { kind } })
    },
    goal(operation, objective, phase = 'active') {
      return push('goal/change', {
        kind: 'goal/change', version: 1, operation,
        goal: { id: 'goal-1', revision: 1, objective, phase, maxGoalRounds: 4 },
        roundsStarted: 0, createdAt: 1, updatedAt: 1,
      })
    },
  }
  return log
}

test('reconstructTranscript keeps only visible human and assistant text from the latest settled turn', () => {
  const log = makeLog()
  const events = [
    log.header('route-p', 'route-m'),
    { type: 'system/message', seq: 50, time: 50, surfaceOp: 'append', data: { turn: 1, step: 1, message: { role: 'system', content: text('SECRET SYSTEM') } } },
    log.turnStart(1),
    log.user('把预览图补上。'),
    log.injected('INJECTED CONTEXT'),
    log.assistant(1, '预览图已补上。'),
    log.turnEnd(1),
    log.turnStart(2),
    { type: 'tool/call', seq: 51, time: 51, data: { turn: 2, step: 1, callId: 'c1', name: 'fs', arguments: '{}' } },
    { type: 'tool/result', seq: 52, time: 52, surfaceOp: 'append', data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'c1', content: text('HUGE TOOL OUTPUT') } } },
    log.user('继续检查窄窗口。'),
    log.assistant(2, '窄窗口检查通过，还需要我发布吗？'),
    log.turnEnd(2),
  ]
  const history = reconstructTranscript(events)
  assert.ok(history)
  assert.equal(history.turn, 2)
  assert.deepEqual(history.route, { provider: 'route-p', model: 'route-m' })
  assert.equal(history.goal, null)
  assert.equal(history.seq, 53)
  assert.equal(history.messages.length, 4)
  assert.deepEqual(history.messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant'])
  assert.match(history.messages[2].content[0].text, /继续检查窄窗口/)
  assert.ok(!JSON.stringify(history.messages).includes('SECRET SYSTEM'))
  assert.ok(!JSON.stringify(history.messages).includes('INJECTED CONTEXT'))
  assert.ok(!JSON.stringify(history.messages).includes('HUGE TOOL OUTPUT'))
})

test('reconstructTranscript rebuilds visible messages after a compaction replacement', () => {
  const all = []
  let seq = 0
  const push = (type, data, extra = {}) => {
    const event = { type, seq: ++seq, time: seq, ...extra, data }
    all.push(event)
    return event
  }
  const user = (value, extra = {}) => push('user/message', {
    role: 'user', source: { kind: 'user' }, content: text(value),
  }, { surfaceOp: 'append', ...extra })
  const assistant = (turn, value) => push('assistant/message', {
    turn, step: 1, message: { role: 'assistant', content: text(value) }, stream: [],
  }, { surfaceOp: 'append' })
  const oldUser = user('旧问题')
  const oldAnswer = assistant(1, '旧回答')
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  push('turn/start', { turn: 2 })
  user('新问题')
  push('user/message', {
    role: 'user', source: { kind: 'runtime-context' }, content: text('COMPACTED SUMMARY'),
  }, { surfaceOp: { op: 'replace', startSeq: oldUser.seq, endSeq: oldAnswer.seq } })
  assistant(2, '新回答')
  push('turn/end', { turn: 2, reason: { kind: 'completed' } })

  const history = reconstructTranscript(all)
  assert.ok(history)
  assert.equal(history.turn, 2)
  const rendered = history.messages.map(message => message.content[0].text)
  assert.deepEqual(rendered, ['新问题', '新回答'])
  assert.ok(!rendered.includes('旧问题'))
  assert.ok(!rendered.includes('旧回答'))
  assert.ok(!rendered.includes('COMPACTED SUMMARY'))
})

test('reconstructTranscript refuses unsettled, failed, interrupted, or invisible tails', () => {
  const log = makeLog()
  const settled = [
    log.header(),
    log.turnStart(1), log.user('问题'), log.assistant(1, '回答'), log.turnEnd(1),
  ]
  assert.ok(reconstructTranscript(settled))

  // A running turn after the last completed one is unsettled.
  const started = [...settled, log.turnStart(2)].map((event, index) => ({ ...event, seq: index + 1 }))
  assert.equal(reconstructTranscript(started), null)

  // Waiting for the assistant with a human tail.
  const waiting = [
    ...settled,
    log.turnStart(2), log.user('还在等回复'),
  ].map((event, index) => ({ ...event, seq: index + 1 }))
  assert.equal(reconstructTranscript(waiting), null)

  // Latest turn ended cancelled or errored even if an assistant message exists.
  for (const kind of ['cancelled', 'error', 'interrupted']) {
    const failed = [
      ...settled,
      log.turnStart(2), log.user('问题二'), log.assistant(2, '半截回答'), log.turnEnd(2, kind),
    ].map((event, index) => ({ ...event, seq: index + 1 }))
    assert.equal(reconstructTranscript(failed), null, kind)
  }

  // Assistant reply with no visible text (reasoning/tool-call only) is not a suggestion anchor.
  const invisible = [
    log.header(), log.turnStart(1), log.user('问题'),
    log.push('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'tool-call', id: 't1', name: 'fs', arguments: '{}' }] },
      stream: [],
    }, { surfaceOp: 'append' }),
    log.turnEnd(1),
  ].map((event, index) => ({ ...event, seq: index + 1 }))
  assert.equal(reconstructTranscript(invisible), null)
  assert.equal(reconstructTranscript(null), null)
  assert.equal(reconstructTranscript([]), null)
})

test('goal extraction follows create/edit/complete/clear and ignores completed goals', () => {
  const log = makeLog()
  const created = log.goal('create', '把旧对话预测补上并发布')
  assert.deepEqual(extractGoalFromEvents([created]), { objective: '把旧对话预测补上并发布', phase: 'active' })
  const paused = log.goal('edit', '把旧对话预测补上并发布', 'paused')
  assert.deepEqual(extractGoalFromEvents([created, paused]), { objective: '把旧对话预测补上并发布', phase: 'paused' })
  const blocked = log.goal('edit', '把旧对话预测补上并发布', 'blocked')
  assert.deepEqual(extractGoalFromEvents([created, paused, blocked]), { objective: '把旧对话预测补上并发布', phase: 'blocked' })
  const completed = log.goal('complete', '把旧对话预测补上并发布', 'complete')
  assert.equal(extractGoalFromEvents([created, paused, blocked, completed]), null)
  const cleared = log.push('goal/change', {
    kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'goal-1', revision: 5 }, clearedAt: 5,
  })
  assert.equal(extractGoalFromEvents([created, cleared]), null)
  assert.equal(extractGoalFromEvents(null), null)
  assert.deepEqual(applyGoalChange(null, { operation: 'clear' }), null)
  assert.deepEqual(applyGoalChange(null, 'junk'), null)

  // The reconstruction carries the current unfinished goal alongside messages.
  const log2 = makeLog()
  const history = reconstructTranscript([
    log2.goal('create', '补上旧对话预测'),
    log2.turnStart(1), log2.user('旧问题'), log2.assistant(1, '已处理'), log2.turnEnd(1),
  ])
  assert.ok(history)
  assert.deepEqual(history.goal, { objective: '补上旧对话预测', phase: 'active' })
})

test('reconstructTranscript falls back when no usable route was recorded', () => {
  const log = makeLog()
  const history = reconstructTranscript([
    log.turnStart(1), log.user('旧问题'), log.assistant(1, '旧回答'), log.turnEnd(1),
  ])
  assert.ok(history)
  assert.equal(history.route, null)
})
