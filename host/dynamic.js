/**
 * Local effort selection over the same bounded, visible JSON that will be
 * sent to the model. No drafts, user profile or extra request.
 * Patterns are hints for allocating reasoning, never permission to act.
 */
const QUESTION = /[?？]|请(?:提供|告诉|确认|选择|决定)|能否|是否|\b(?:please (?:share|provide|confirm)|let me know)\b/iu
const APPROVAL = /授权|永久|删除|覆盖|清空|付款|支付|转账|下单|上传|发布|推送|部署|公开|发送给|\b(?:authori[sz]e|delete|wipe|overwrite|publish|pay|purchase|upload|deploy|push|share publicly)\b/iu
const PERSONAL = /多少|哪(?:个|条|种|一)|什么|报错|显示|看到|截图|预算|偏好|你的|你那边|实测|测得|实际结果|联系方式|\b(?:your|did you|do you see|what happened|how much|which|screenshot|error message|budget)\b/iu
const REVISION = /改主意|改成|改为|不再|换成|取消之前|以.+?为准|最终用|纠正|说错|重新选|不是.+?而是|\b(?:instead|actually|changed my mind|correction|ignore my previous)\b/iu
const LIMIT = /只能|只要|只做|只看|只读|先不|不要|别动|不用改|保持|不得|必须|禁止|不允许|仅限|仅需|\b(?:only|without|never|must|do not|don't|keep|no deployment)\b/iu
// A standing instruction can contain a second required action that is absent
// from a short follow-up (for example, review AND document every change).
const STANDING = /(?:以后|每当|每次|今后|从现在起|接下来都|一律|始终|务必|\b(?:always|whenever|every time|from now on)\b)/iu
const REFERENCE = /^(?:继续|照做|就这个|按之前的|按你说的|好|可以|下一步|go ahead|continue|that one|do it|yes|ok)[。.!！\s]*$/iu
const OPEN = /待办|仍需|还需|尚未|未完成|还没|有待|待确认|待处理|待补|未验证|\b(?:pending|todo|remaining|not yet|still need|untested|unverified)\b/iu
const ALTERNATIVES = /还是|或者|二选一|\bor\b/iu
const FIRM_CHOICE = /(?:最终|确定|决定|就)(?:选|用|按|采用)|\b(?:my final choice|i(?:'ve| have) decided|go with)\b/iu
const STOP = /(?:不(?:用|需要|要)再?(?:给我)?(?:提供|给出)?(?:后续)?(?:建议|推荐|跟进|追问)|(?:先到这里|到此为止)(?:[，,。.!！]\s*(?:剩下|后面|接下来|其余).{0,30}(?:自己|我来).*)?|no (?:more |further )?(?:suggestions|follow[- ]?ups))[\s。.!！]*$/iu
const OBSERVATION = /(?:你|您|现场|设备|屏幕).{0,45}(?:看到|显示|出现|弹出|测得|测到|报了).{0,18}(?:什么|多少|哪|几|如何)|(?:什么|哪条|哪个).{0,18}(?:错误|报错|提示).{0,18}(?:看到|显示|出现)|\bwhat (?:error |message |value )?(?:do|did|can) you (?:see|get|measure)\b/iu
const AMOUNT = /(?:你|您|预算|上限|最多|愿意|能付|能接受).{0,32}(?:多少(?:元|钱|美元)|预算是多少|多少钱)|\b(?:what(?:'s| is) your budget|how much (?:can|would|will) you)\b/iu
const CONSENT = /(?:你|您).{0,10}(?:授权|批准|同意|确认执行)|(?:请|需要).{0,10}(?:授权|批准)|\b(?:do you authori[sz]e|which .{0,24}do you approve)\b/iu
// Read receipts change state too. Prompts about them often put the
// consequence and the request for permission in separate sentences.
const READ_RECEIPT = /(?:标(?:记)?(?:成|为)?(?:已读|已讀)|保持未读|变成已读|mark.{0,28}as read|read receipt)/iu
const PERMISSION = /(?:需要|等|请).{0,12}(?:同意|授权|允许|确认)|(?:要我|需要我|能否|可以).{0,30}(?:打开|点开|查阅|读取)|\b(?:may i|should i|do you want me to|permission|consent)\b/iu
const BUDGET_GIVEN = /(?:预算|上限|最多|能接受|愿意(?:花|付)|\bbudget\b|\bup to\b)\s*(?:是|为|约|大概|在|is|of|:|：)?\s*[¥￥$€£]?\s*\d|[¥￥$€£]\s*\d|(?:\d|[一二三四五六七八九十百千万])\s*(?:[万千百]?元|块钱|美元|人民币|dollars?\b|usd\b)/iu
const RESTRICTED = /只读|禁止|别动|不要(?:直接)?(?:改|修改|写|删|发|传|推|部署)|先别(?:删|发|改|写)|\b(?:read.only|no (?:deployment|publishing|changes|upload)|do not (?:deploy|push|publish|delete|change))\b/iu

// Count distinct clauses reporting unfinished work. A suggested next step
// after one gap is not a second gap. Completed list items are not gaps.
function multipleOpenItems(reply) {
  const parts = reply.split(/[，,。；;！!？?\n]+|[.]\s+/u)
  let open = 0
  for (const part of parts) {
    if (OPEN.test(part) && ++open >= 2) return true
  }
  return open > 0 && /(?:待办|未完成|待处理|remaining|todo)\s*[:：]/iu.test(reply)
    && (reply.match(/^[ \t]*(?:[-*•]|\d+[.)、])\s+/gmu) ?? []).length >= 2
}

// Mark questions that cannot be answered on the user's behalf. Dynamic can
// supply a local question immediately. Regenerate can still ask the model.
function clarification(last, tail, question, recent) {
  if (READ_RECEIPT.test(tail) && PERMISSION.test(tail)) return 'consent'
  if (!question || FIRM_CHOICE.test(last) || RESTRICTED.test(last)) return null
  const evidence = recent.map(m => m.text.slice(-1200)).join('\n')
  if (CONSENT.test(question) && APPROVAL.test(tail)) return 'consent'
  if (OBSERVATION.test(question) && !/(?:报错|错误码|显示|看到了|error|i see)[：: ]?\s*[A-Za-z0-9\u4e00-\u9fff]/iu.test(evidence)) return 'observation'
  if (AMOUNT.test(question) && !BUDGET_GIVEN.test(evidence)) return 'personal-value'
  return null
}

export function chooseAdaptiveEffort(input) {
  const { messages, goal } = typeof input === 'string' ? JSON.parse(input) : input
  const recent = messages.filter(m => m.role === 'user').slice(-3)
  const last = recent.at(-1)?.text.trim() ?? ''
  const reply = messages.at(-1)?.text ?? ''
  const tail = reply.slice(-800)
  const question = tail.split(/[。！!\n]|[.]\s+/u).findLast(part => QUESTION.test(part)) ?? ''
  if (STOP.test(last.slice(-240))) return { target: 'max', reason: 'context', skip: 'closed' }
  const clarify = clarification(last, tail, question, recent)
  if (clarify) return { target: 'max', reason: clarify === 'consent' ? 'approval' : 'personal', clarify }
  if (goal?.phase === 'blocked' || goal?.phase === 'paused') return { target: 'max', reason: 'goal', detail: goal.phase }
  const needsApproval = question && (APPROVAL.test(question) || CONSENT.test(question))
  const personal = question && PERSONAL.test(question)
  const multiple = multipleOpenItems(reply)
  const oneGap = !multiple && OPEN.test(tail)
  const choice = question && ALTERNATIVES.test(question)

  if (needsApproval && !(oneGap && RESTRICTED.test(last))) return { target: 'max', reason: 'approval' }

  // Evaluate the four tiers once over the same bounded context as the model.
  const ask = last.slice(-1600)
  const ending = reply.slice(-1000)
  const limits = recent.filter(m => LIMIT.test(m.text)).length
  const correction = REVISION.test(ask)
  const carry = recent.slice(0,-1).some(m => STANDING.test(m.text))
  const conflict = (limits >= 2 && (correction || multiple || REFERENCE.test(ask))) ||
    (carry && (correction || multiple)) || (multiple && APPROVAL.test(ending))
  if (conflict) return { target: 'max', reason: 'context', detail: 'conflict' }

  const personalQuestion = personal && !needsApproval
  const alternatives = choice && !FIRM_CHOICE.test(last)
  const long = last.length > 1200 || (reply.length > 4000 && (question || LIMIT.test(last)))
  const dependent = recent.length > 1 && !personalQuestion && !multiple && !alternatives && !long &&
    (/按(?:上次|之前|前面|原来)|前提|沿用|在此基础上|as before|previous (?:instructions|constraints)/iu.test(last)
      || (REFERENCE.test(last) && !oneGap))
  if (carry || correction || limits >= 2 || dependent) {
    const detail = correction ? 'correction' : carry ? 'standing' : limits >= 2 ? 'constraints' : 'reference'
    return { target: 'high', reason: 'context', detail }
  }
  if (multiple) return { target: 'high', reason: 'choices', detail: 'tasks' }
  if (personalQuestion) {
    const target = AMOUNT.test(ending) || OBSERVATION.test(ending) ? 'high' : 'medium'
    return { target, reason: 'personal' }
  }
  if (alternatives) return { target: 'medium', reason: 'choices', detail: 'alternatives' }
  if (long || reply.length > 3200 || ask.length > 700) return { target: 'medium', reason: 'long' }
  if (recent.length > 1 && /(?:同上|刚才的|上一个|第二个|那几项|继续之前|earlier|previous one)/iu.test(ask)) {
    return { target: 'medium', reason: 'context', detail: 'reference' }
  }
  const detail = oneGap ? 'oneGap' : question ? 'question' : null
  return { target: 'low', reason: 'direct', ...(detail ? { detail } : {}) }
}
