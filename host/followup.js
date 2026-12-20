// Local suggestions never quote a prompt, a tool result, or a private value.
// Prefer the language of the last human message over the assistant's.
export function localFollowUp({ messages, goal }, clarify) {
  const user = messages.findLast(m => m.role === 'user')?.text ?? ''
  const reply = messages.at(-1)?.text.slice(-1200) ?? ''
  const zh = /\p{Script=Han}/u.test(user) || (!/[a-z]{3}/iu.test(user) && /\p{Script=Han}/u.test(reply))
  const pick = (cn, en) => zh ? cn : en

  if (clarify === 'consent') {
    if (/已读|未读|已讀|未讀|as read|read receipt/iu.test(reply)) {
      if (/登录|登入|login|sign[ -]?in/iu.test(reply)) {
        return pick('先别点开，预览里能看到这次登录的时间和地点吗？',
          'Can you see the sign-in time and location in the preview without opening the message?')
      }
      return pick('先保持未读，预览里还能看到哪些信息？',
        'What else can you see in the preview while keeping the message unread?')
    }
    if (/删除|清空|覆盖|delete|wipe|overwrite/iu.test(reply)) {
      return pick('先别操作，能列一下会影响哪些内容、能不能恢复吗？',
        'Before making changes, what would be affected and could it be restored?')
    }
    if (/上传|公开|发布|发送|upload|publish|share/iu.test(reply)) {
      return pick('先别发出去，能先让我看一下具体内容和接收范围吗？',
        'Before sharing anything, what would be sent and who would see it?')
    }
    return pick('先别执行，这一步会改变什么，有没有只读的办法？',
      'What would change, and is there a read-only way to check first?')
  }
  if (clarify === 'personal-value') {
    return pick('先按不同预算给我比较一下，主要差别在哪里？',
      'How do the options compare at different price points?')
  }
  if (clarify === 'observation') {
    return /报错|错误|error/iu.test(reply)
      ? pick('我应该在哪儿查看完整的报错信息？', 'Where can I find the full error message?')
      : pick('我该怎么查看这个结果，重点看哪一项？', 'How can I check that, and what should I look for?')
  }
  if (goal?.phase === 'blocked' || goal?.phase === 'paused') {
    return pick('继续之前还需要确认哪些条件？', 'What would we need to confirm before resuming?')
  }
  if (/还是|或者|选项|方案|\b(?:options|which|either)\b/iu.test(reply)) {
    return pick('按我的需求，你更推荐哪个，为什么？', 'Which option best fits my needs, and why?')
  }
  if (/测试|验证|测过|修复|补丁|\b(?:test(?:ed|s)?|verify|fixed|patch)\b/iu.test(reply)) {
    return pick('还有哪些情况没验证到？', 'Which cases are still untested?')
  }
  if (/完成|保存|生成|导出|\b(?:done|saved|created|exported)\b/iu.test(reply)) {
    return pick('我怎么快速检查一下最终效果？', 'How can I check the final result?')
  }
  if (/[?？]/u.test(reply)) {
    return pick('要判断这一点，最需要先确认什么？', 'What matters most in deciding that?')
  }
  if (/^(?:你好|嗨|hello|hi|hey)[!！。.\s]*$/iu.test(user.trim())) {
    return pick('你能帮我做些什么？', 'What can you help me with?')
  }
  return pick('能结合刚才的内容举个具体例子吗？', 'Can you give me a concrete example of that?')
}

// For a question that requires the human's own facts or permission, a
// regenerated line must also be a question. Reject apparent grants of consent.
export function isClarifyingQuestion(text, reason) {
  if (!/[?？]$/u.test(text) || /[。！？!?].+/u.test(text)) return false
  if (/^(?:同意|授权|允许|可以[，,。]|好[的啊]?[，,。]|直接|行[，,。]|yes\b|ok(?:ay)?\b|go ahead\b)|(?:我|本人)(?:同意|授权|允许)|\bi (?:agree|approve|authori[sz]e)\b/iu.test(text)) return false
  if (reason === 'personal-value' && /\d|[¥￥$€£]|[十百千万]元/u.test(text)) return false
  if (reason === 'observation' && /我(?:这边|刚才|已经|现在)?(?:看到|测到|测得|试过)|\bi (?:saw|measured|tried|got)\b/iu.test(text)) return false
  if (reason === 'consent') {
    // A request phrased as a question can itself grant permission.
    if (/(?:可以|能不能|请|帮我|麻烦你|直接|你先|能否).{0,8}(?:点开|打开|发布|删除|上传|支付|发送|执行)|\b(?:can|would|could|will) you (?:please )?(?:open|send|publish|upload|delete|pay)\b/iu.test(text)) return false
  }
  return true
}
