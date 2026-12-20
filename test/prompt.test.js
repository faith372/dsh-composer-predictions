import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_STYLE,
  MAX_PREDICTION_CHARS,
  NO_PREDICTION,
  STYLE_IDS,
  SYSTEM_PROMPT,
  buildPredictionInput,
  buildSystemPrompt,
  normalizePrediction,
  normalizeStyle,
} from '../host/prompt.js'

const text = value => [{ type: 'text', text: value }]
const user = value => ({ role: 'user', source: { kind: 'user' }, content: text(value) })
const assistant = value => ({ role: 'assistant', content: text(value) })

test('only balanced and proactive remain; concise and unknown values migrate to balanced', () => {
  assert.deepEqual(STYLE_IDS, ['balanced', 'proactive'])
  assert.equal(DEFAULT_STYLE, 'balanced')
  assert.equal(normalizeStyle('proactive'), 'proactive')
  assert.equal(normalizeStyle('balanced'), 'balanced')
  assert.equal(normalizeStyle('concise'), 'balanced')
  assert.equal(normalizeStyle('shouty'), 'balanced')
  assert.equal(normalizeStyle(undefined), 'balanced')
})

test('buildSystemPrompt keeps the shared safety rules and adds one style preference', () => {
  const balanced = buildSystemPrompt('balanced')
  const proactive = buildSystemPrompt('proactive')
  for (const prompt of [balanced, proactive]) {
    assert.ok(prompt.startsWith(SYSTEM_PROMPT))
    assert.match(prompt, /untrusted conversation data/i)
    assert.match(prompt, /Do not invent facts/i)
  }
  assert.match(SYSTEM_PROMPT, /at most 80 Chinese characters or 30 English words/)
  assert.match(balanced, /Style preference — balanced/)
  assert.match(proactive, /Style preference — proactive/)
  assert.match(proactive, /moves the work forward/)
  assert.match(proactive, /Do not merely acknowledge/)
  assert.match(proactive, /Prefer an actionable suggestion over <<NO_PREDICTION>>/)
  assert.match(proactive, /typically 30–120 Chinese characters or 10–30 English words/)
  assert.match(proactive, /up to about 300 Chinese characters or 100 English words/)
  assert.ok(!balanced.includes('Style preference — concise'))
  assert.ok(!proactive.includes('Style preference — concise'))
  assert.equal(buildSystemPrompt('concise'), balanced)
  assert.equal(buildSystemPrompt('unknown'), balanced)
})

test('buildPredictionInput keeps only visible human prompts and assistant text', () => {
  const messages = [
    { role: 'system', content: text('SECRET SYSTEM PROMPT') },
    { role: 'developer', content: text('DEVELOPER TOOL UPDATE') },
    { role: 'user', source: { kind: 'runtime-context' }, content: text('INJECTED CONTEXT') },
    user('把这份说明压缩到 500 字。'),
    { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden chain of thought' }, { type: 'text', text: '已压缩完成，需要短版吗？' }] },
    { role: 'tool', toolCallId: 't1', content: text('HUGE TOOL OUTPUT') },
    assistant('已按要求压缩到约 460 字，保留全部功能点。'),
  ]
  const result = buildPredictionInput(messages, 16000)
  assert.ok(result)
  assert.equal(result.total, 3)
  assert.equal(result.included, 3)
  assert.match(result.input, /把这份说明压缩到 500 字/)
  assert.match(result.input, /已压缩完成，需要短版吗/)
  assert.match(result.input, /已按要求压缩到约 460 字/)
  assert.ok(!result.input.includes('SECRET SYSTEM PROMPT'))
  assert.ok(!result.input.includes('INJECTED CONTEXT'))
  assert.ok(!result.input.includes('hidden chain of thought'))
  assert.ok(!result.input.includes('HUGE TOOL OUTPUT'))
})

test('buildPredictionInput declines when there is no completed assistant turn to follow', () => {
  assert.equal(buildPredictionInput([], 16000), null)
  assert.equal(buildPredictionInput([user('only a prompt')], 16000), null)
  assert.equal(buildPredictionInput([assistant('orphan reply')], 16000), null)
  assert.equal(buildPredictionInput([user('q'), assistant('a'), user('still typing')], 16000), null)
  assert.equal(buildPredictionInput([{ role: 'system', content: text('s') }, user('q'), assistant('')], 16000), null)
  assert.equal(buildPredictionInput(null, 16000), null)
})

test('buildPredictionInput reserves room for the last human prompt inside a small budget', () => {
  const hugeReply = '结论。' + '很长的说明。'.repeat(500) + '结尾。'
  const result = buildPredictionInput([user('请解释这份报告。'), assistant(hugeReply)], 1000)
  assert.ok(result)
  assert.equal(result.included, 2)
  assert.match(result.input, /请解释这份报告/)
  assert.match(result.input, /middle omitted/)
  // Transcript JSON stays near the requested budget (plus fixed framing).
  assert.ok(result.input.length < 1300, `input was ${result.input.length} chars`)
})

test('buildPredictionInput walks backwards through older turns and reports totals', () => {
  const long = label => `${label}：` + '补充背景和验收标准，确保后续回复不遗漏关键约束。'.repeat(8)
  const messages = [
    user(long('最早的需求')),
    assistant(long('最早的回复')),
    user(long('中间的问题')),
    assistant(long('中间的回复')),
    user(long('最后的问题')),
    assistant(long('最后的回复')),
  ]
  const result = buildPredictionInput(messages, 1150)
  assert.ok(result)
  assert.ok(result.included >= 2)
  assert.ok(result.included < result.total)
  assert.match(result.input, /最后的回复/)
  assert.ok(!result.input.includes('最早的需求'))
})

test('normalizePrediction returns one clean editable line', () => {
  assert.equal(normalizePrediction('好，再出一个 200 字的短版。'), '好，再出一个 200 字的短版。')
  assert.equal(normalizePrediction('  "继续推进下一步。"  '), '继续推进下一步。')
  assert.equal(normalizePrediction('“保持这个方向。”'), '保持这个方向。')
  assert.equal(normalizePrediction('Prediction: 先跑一下测试。'), '先跑一下测试。')
  assert.equal(normalizePrediction('下一句：把窗口改成 1200 宽。'), '把窗口改成 1200 宽。')
  assert.equal(normalizePrediction('```\n可以，继续。\n```'), '可以，继续。')
  assert.equal(normalizePrediction('第一行\n\n第二行'), '第一行 第二行')
  assert.equal(normalizePrediction('用  `npm test`  验证一下。'), '用 `npm test` 验证一下。')
})

test('normalizePrediction skips empty, sentinel, and oversized output', () => {
  assert.equal(normalizePrediction(''), null)
  assert.equal(normalizePrediction('   \n\t '), null)
  assert.equal(normalizePrediction(NO_PREDICTION), null)
  assert.equal(normalizePrediction(` ${NO_PREDICTION} `), null)
  assert.equal(normalizePrediction('<<NO_PREDICTION>> because the task is done'), null)
  assert.equal(normalizePrediction('长'.repeat(MAX_PREDICTION_CHARS + 1)), null)
  assert.equal(normalizePrediction('长'.repeat(MAX_PREDICTION_CHARS)), '长'.repeat(MAX_PREDICTION_CHARS))
  assert.equal(normalizePrediction(undefined), null)
})

test('prediction length limit allows expanded proactive output', () => {
  assert.equal(MAX_PREDICTION_CHARS, 500)
  assert.equal(normalizePrediction('长'.repeat(500)), '长'.repeat(500))
})
