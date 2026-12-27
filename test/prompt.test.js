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
  predictionRejectionReason,
  sentencePreview,
} from '../host/prompt.js'

const text = value => [{ type: 'text', text: value }]
const user = value => ({ role: 'user', source: { kind: 'user' }, content: text(value) })
const assistant = value => ({ role: 'assistant', content: text(value) })

test('natural, balanced and proactive; concise and unknown values migrate to balanced', () => {
  assert.deepEqual(STYLE_IDS, ['natural', 'balanced', 'proactive'])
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
  assert.match(SYSTEM_PROMPT, /Never imply consent/)
  assert.match(SYSTEM_PROMPT, /NO_PREDICTION/)
  assert.match(buildSystemPrompt('natural'), /Mirror the user/)
  assert.match(balanced, /Style preference — balanced/)
  assert.match(proactive, /Style preference — proactive/)
  assert.match(proactive, /unresolved request/)
  assert.ok(!balanced.includes('concrete next action'))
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

test('buildPredictionInput adds an unfinished goal as bounded data ahead of the transcript', () => {
  const messages = [user('把旧对话的下一步也补上。'), assistant('已经补上，要我顺便跑一下回归测试吗？')]
  const plain = buildPredictionInput(messages, 16000)
  assert.ok(plain)
  assert.equal(JSON.parse(plain.input).goal, undefined)

  const withGoal = buildPredictionInput(messages, 16000, {
    goal: { objective: '完成旧对话按需预测，并验证设置页重新生成。', phase: 'paused' },
  })
  assert.ok(withGoal)
  const parsed = JSON.parse(withGoal.input)
  assert.equal(parsed.goal.phase, 'paused')
  assert.equal(parsed.goal.objective, '完成旧对话按需预测，并验证设置页重新生成。')
  assert.ok(withGoal.input.includes('把旧对话的下一步也补上。'))

  const clipped = buildPredictionInput(messages, 16000, { goal: { objective: '目标'.repeat(1000), phase: 'bogus' } })
  assert.ok(clipped)
  assert.match(clipped.input, /"phase":"active"/)
  assert.match(clipped.input, /middle omitted/)
  assert.ok(clipped.input.length < 4000)
  assert.equal(buildPredictionInput(messages, 16000, { goal: { objective: '   ' } }).input, plain.input)
})

test('predictionRejectionReason explains skipped outputs for diagnostics', () => {
  assert.equal(predictionRejectionReason(' 好的，继续。 '), null)
  assert.equal(predictionRejectionReason(''), 'empty-output')
  assert.equal(predictionRejectionReason('   \n '), 'empty-output')
  assert.equal(predictionRejectionReason(NO_PREDICTION), 'declined')
  assert.equal(predictionRejectionReason('<<NO_PREDICTION>> because done'), 'declined')
  assert.equal(predictionRejectionReason('长'.repeat(MAX_PREDICTION_CHARS + 1)), 'too-long')
  assert.equal(predictionRejectionReason(undefined), 'unusable-output')
  assert.equal(normalizePrediction('长'.repeat(MAX_PREDICTION_CHARS + 1)), null)
})

test('multiple long assistant steps cannot crowd out the actual request', () => {
  for (const budget of [1000,8000,16000]) {
    const result = buildPredictionInput([user('请保留我的要求'), assistant('a'.repeat(6000)),
      assistant('b'.repeat(6000)), assistant('c'.repeat(6000) + '最后结论')], budget)
    assert.match(result.input, /请保留我的要求/)
    assert.match(result.input, /最后结论/)
    assert.ok(result.input.length <= budget)
  }
  assert.equal(buildPredictionInput([assistant('step'), assistant('done')], 8000), null)
})

test('encoded JSON including goal and escapes fits the configured character cap', () => {
  const noisy = ('"\n\t😀').repeat(4000)
  const result = buildPredictionInput([user('intent'+noisy), assistant(noisy+'result')], 1000,
    {goal:{objective:noisy}})
  assert.ok(result.input.length <= 1000)
  assert.match(result.input, /intent/)
  assert.match(result.input, /result/)
})

test('retain mid-message requirements and earlier corrections when they fit', () => {
  const messages = [user('只做本地测试，暂时不要发布'), assistant('好的')]
  for (let i = 0; i < 7; i++) messages.push(user('调整第' + i + '项'), assistant('已调整'))
  const long = '背景'.repeat(2300) + '这里必须保留旧格式' + '补充'.repeat(2300)
  messages.push(user(long), assistant('改动完成，是否发布？'))
  const result = buildPredictionInput(messages)
  assert.equal(result.included, messages.length)
  assert.match(result.input, /暂时不要发布/)
  assert.equal(JSON.parse(result.input).messages.at(-2).text, long)
  assert.match(buildSystemPrompt('proactive'), /later correction overrides/)
})

test('an oversized transcript preserves the preceding exchange and the final answer', () => {
  const result = buildPredictionInput([user('旧背景'.repeat(10000)), assistant('已完成'),
    user('保留中文注释'), assistant('建议先检查兼容性'), user('继续'),
    assistant('过程'.repeat(9000)), assistant('很长'.repeat(25000) + '最后还缺 Windows 验证')])
  assert.match(result.input, /保留中文注释/)
  assert.match(result.input, /建议先检查兼容性/)
  assert.match(result.input, /继续/)
  assert.match(result.input, /最后还缺 Windows 验证/)
  assert.ok(result.input.length <= 24000)
})

test('only clean sentence-shaped text can appear before finish', () => {
  assert.equal(sentencePreview(' 先检查一下。 '), '先检查一下。')
  assert.equal(sentencePreview('Test again?'), 'Test again?')
  for (const raw of ['还没写完', '<<NO_PREDICTION>>', 'NO_PREDICTION.', '建议：继续。', 'one\ntwo.',
    '“继续做吧。', 'Step 2.', 'Example...', '### Test.', '<tag>内容。', 'x'.repeat(500) + '.']) {
    assert.equal(sentencePreview(raw), null, raw)
  }
})

test('recognize a stable unpunctuated Chinese question but keep fragments and labels hidden', () => {
  assert.equal(sentencePreview('这两个版本还能再对比一下吗'),'这两个版本还能再对比一下吗')
  for (const x of ['这个呢','这两个版本的差别','预测：可以帮我看看吗','<tag>你能继续处理吗','测试中，','这两个版本还能再对比一下吗，']) {
    assert.equal(sentencePreview(x),null)
  }
})
