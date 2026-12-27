import assert from 'node:assert/strict'
import test from 'node:test'
import { chooseAdaptiveEffort } from '../host/dynamic.js'

const route = (...texts) => chooseAdaptiveEffort(JSON.stringify({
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
  for (const [target, ...messages] of [
    ['high','开始测试','还有两项，仍需测横屏，尚未测竖屏。'],
    ['medium','规划行程','高铁还是飞机？'],
    ['high','做成白色','好','改为绿色','可以改。'],
    ['high','期限是三天','收到','按之前的要求继续','正在整理。'],
    ['max','请看一下','May I delete the folder?'],
    ['high','先列出方案','好的','继续','还需测试，仍需打包。'],
  ]) assert.equal(route(...messages).target, target)
})

test('do not locally discard supplied information, denials or qualified goodbyes', () => {
  assert.equal(route('预算 800 元','用途？','办公','你的预算是多少元？').clarify, undefined)
  assert.equal(route('错误码 0x2','你在屏幕上看到什么？').clarify, undefined)
  assert.equal(route('禁止删除','请授权永久删除？').clarify, undefined)
  assert.equal(route('先到这里，后面请你接着检查。','好的').skip, undefined)
  assert.equal(route('Show me the docs','I can explain what the button does. Continue?').skip, undefined)
})

test('retain standing multi-step rules without treating every old restriction as permanent', () => {
  assert.equal(route('以后收到材料都要登记并归档。','明白','这份也收到了。','要登记吗？').target, 'high')
  assert.equal(route('Always review and document every change.', 'Understood.', 'Fix the padding.', 'I found the problem.').target, 'high')
  assert.equal(route('上次不要改标题。','处理好了。','现在换一张照片。','需要换背景吗？').target, 'low')
})

test('unrelated counts do not establish a budget and read receipts can span paragraphs', () => {
  assert.equal(route('帮我比较 2 个方案','你的预算是多少元？').clarify,'personal-value')
  assert.equal(route('预算 2000','你的预算是多少元？').clarify,undefined)
  assert.equal(route('Compare 2 phones','What is your budget?').clarify,'personal-value')
  assert.equal(route('My budget is $180','What is your budget?').clarify,undefined)
  assert.equal(route('Check my inbox', 'Should I open the message? It will be marked as read.').clarify,'consent')
})

const dialogue = (...text) => ({ messages:text.map((text,i) => ({role:i%2?'assistant':'user',text})) })

test('adaptive uses four tiers and respects explicit closure and permission gates', () => {
  const route=(...text)=>chooseAdaptiveEffort(dialogue(...text))
  assert.equal(route('继续','还没测窄屏。').target,'low')
  assert.equal(route('帮我选','高铁还是飞机？').target,'medium')
  assert.equal(route('用白色','收到','改为蓝色','已修改。').target,'high')
  assert.equal(route('只要蓝色','收到','改为白色，其他不要动','还有哪些要改？').target,'max')
  assert.equal(route('先到这里','好的。').skip,'closed')
  assert.equal(route('帮我看看邮件','打开将标为已读。是否需要我点开？').clarify,'consent')
})

test('explanations distinguish the active rule within an effort tier', () => {
  for (const [detail,target,...messages] of [
    ['oneGap','low','检查安装包','还没测卸载。'],
    ['question','low','检查字体','字号需要调大吗？'],
    ['tasks','high','帮我看看','还需测横屏，尚未测竖屏。'],
    ['alternatives','medium','规划行程','高铁还是飞机？'],
    ['reference','high','期限是三天','收到','按之前的要求继续','正在整理。'],
    ['correction','high','做成白色','好','改为绿色','可以改。'],
    ['standing','high','以后都要用中文','好的','继续','下一步可以检查格式。'],
    ['constraints','high','只要标题','好的','不要表格','已经处理了。'],
    ['conflict','max','只要白色','收到','改为蓝色，其他不要动','好的。'],
  ]) {
    const result=route(...messages)
    assert.deepEqual([result.detail,result.target],[detail,target],detail)
  }
})
