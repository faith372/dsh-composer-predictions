import assert from 'node:assert/strict'
import test from 'node:test'
import { chooseDynamicEffort } from '../host/dynamic.js'

const route = (...texts) => chooseDynamicEffort(JSON.stringify({
  messages: texts.map((text,i) => ({role:i % 2 ? 'assistant' : 'user', text})),
}))

test('a single gap, resolved choice or isolated restriction does not inflate effort', () => {
  for (const messages of [
    ['请验收','字距还没测，下一步会检查字距。'],
    ['用简体中文','收到','继续','仅剩标题未验证。'],
    ['不要更换颜色','明白','加一点留白','还需检查小屏显示。'],
    ['帮我选一种','黑还是白？','最终选白色。','要黑色还是白色？'],
    ['Check the links. No deployment.', 'One URL is untested. Should I deploy?'],
  ]) assert.equal(route(...messages).target, 'low')
})

test('retain effort for actual choices, user corrections and dependencies', () => {
  for (const messages of [
    ['开始测试','还有两项，仍需测横屏，尚未测竖屏。'],
    ['规划行程','高铁还是飞机？'],
    ['做成白色','好','改为绿色','可以改。'],
    ['期限是三天','收到','按之前的要求继续','正在整理。'],
    ['请看一下','May I delete the folder?'],
    ['先列出方案','好的','继续','还需测试，仍需打包。'],
  ]) assert.equal(route(...messages).target, 'max')
})

test('do not locally discard supplied information, denials or qualified goodbyes', () => {
  assert.equal(route('预算 800 元','用途？','办公','你的预算是多少元？').clarify, undefined)
  assert.equal(route('错误码 0x2','你在屏幕上看到什么？').clarify, undefined)
  assert.equal(route('禁止删除','请授权永久删除？').clarify, undefined)
  assert.equal(route('先到这里，后面请你接着检查。','好的').skip, undefined)
  assert.equal(route('Show me the docs','I can explain what the button does. Continue?').skip, undefined)
})

test('retain standing multi-step rules without treating every old restriction as permanent', () => {
  assert.equal(route('以后收到材料都要登记并归档。','明白','这份也收到了。','要登记吗？').target, 'max')
  assert.equal(route('Always review and document every change.', 'Understood.', 'Fix the padding.', 'I found the problem.').target, 'max')
  assert.equal(route('上次不要改标题。','处理好了。','现在换一张照片。','需要换背景吗？').target, 'low')
})

test('unrelated counts do not establish a budget and read receipts can span paragraphs', () => {
  assert.equal(route('帮我比较 2 个方案','你的预算是多少元？').clarify,'personal-value')
  assert.equal(route('预算 2000','你的预算是多少元？').clarify,undefined)
  assert.equal(route('Compare 2 phones','What is your budget?').clarify,'personal-value')
  assert.equal(route('My budget is $180','What is your budget?').clarify,undefined)
  assert.equal(route('Check my inbox', 'Should I open the message? It will be marked as read.').clarify,'consent')
})
