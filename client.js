/**
 * Composer predictions — browser half.
 *
 * The suggestion is rendered through the built-in composer's own slots:
 *  - conversation.input.placeholder paints the ghost text inside the empty,
 *    editable Lexical input (host typography, multi-line preview);
 *  - conversation.composer.dock hosts a headless controller (no visible row)
 *    that binds Tab/Esc, watches running/draft state, and renders only a
 *    visually hidden live region;
 *  - settings.section provides an independent Composer predictions page.
 *
 * The placeholder chain entry is registered only while a suggestion is
 * actually visible: chain selectors are pure functions of the owner props and
 * run on the owner's renders, so a registration change is what makes the
 * composer re-elect the entry at the moment a prediction becomes ready.
 */
window.__ModuleLoader__.load({
  id: 'dsh-composer-predictions',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useSyncExternalStore } = React

    const API = '/api/dsh-composer-predictions'
    const NS = 'composer-predictions'
    const SECTION_ID = 'composer-predictions'
    const STYLE_ATTR = 'data-dsh-composer-predictions'
    const IDLE_SESSION = Object.freeze({ loaded: false, enabled: true, status: 'idle', prediction: null, error: null })
    const STYLE_OPTIONS = Object.freeze(['natural', 'balanced', 'proactive'])
    const normalizeStyle = value => STYLE_OPTIONS.includes(value) ? value : 'balanced'
    const REASONING_EFFORT_OPTIONS = Object.freeze(['auto', 'adaptive', 'low', 'medium', 'high', 'max'])
    const normalizeEffort = value => value === 'dynamic' ? 'adaptive' : REASONING_EFFORT_OPTIONS.includes(value) ? value : 'auto'
    const SETTINGS_INITIAL = Object.freeze({ predictionRoute: null, loaded: false, enabled: true, predictHistory: true, style: 'balanced', reasoningEffort: 'auto', saving: false, error: false })
    const DIAGNOSTICS_INITIAL = Object.freeze({ stats: null, loaded: false, latest: null, error: false, regenerating: false, actionError: false })
    const DICT = {
      zh: {
        'settings.group': '输入框预测',
        'settings.effort.adaptive': '动态 2.0',
        'settings.effort.adaptive.hint': '直接跟进用低档，普通选择用中档，多项任务或纠正用高档，授权或复杂冲突保留最高档',
        'effort.adaptive': '动态 2.0',
        'usage.title': '使用统计', 'usage.reset': '清空统计', 'usage.confirm': '确认清空',
        'usage.stage': '耗时', 'usage.median': '中位数', 'usage.average': '平均', 'usage.p90': 'P90', 'usage.count': '样本',
        'usage.draw': '灰字出现', 'usage.first': '模型首字', 'usage.ready': '预测定稿',
        'usage.draw.hint': '从预测开始到灰字首次可见，含等待输入框空闲的时间',
        'usage.first.hint': '从预测开始到模型返回首段正文',
        'usage.ready.hint': '从预测开始到模型输出通过检查，可以填入',
        'usage.p90.hint': '90% 的样本耗时不超过这个值',
        'usage.hint': '本次运行最近 300 次自动预测，仅统计成功的模型结果',
        'usage.nodata': '暂无模型耗时数据',
        'settings.title': '启用输入框预测',
        'model.label': '预测模型', 'model.follow': '跟随当前对话',
        'model.hint': '可见上下文会发送给所选服务商，聊天模型保持不变',
        'model.missing': '未在列表中', 'model.loading': '正在读取模型…',
        'model.partial': '部分模型未能加载', 'model.empty': '未找到可选模型',
        'model.failed': '切换失败，已保留原设置。',
        'settings.description': 'Tab 填入，Esc 忽略。预测会消耗额外额度。',
        'settings.style.label': '预测风格',
        'settings.style.balanced': '均衡',
        'settings.style.proactive': '主动',
        'settings.style.balanced.hint': '顺应对话自然给出确认、追问或下一步',
        'settings.style.proactive.hint': '优先给出具体的下一步动作，而不是只确认“试了/好的”',
        'settings.effort.label': '预测推理档位',
        'settings.effort.auto': '自动',
        'settings.effort.low': '低',
        'settings.effort.medium': '中',
        'settings.effort.high': '高',
        'settings.effort.max': '最高',
        'settings.effort.auto.hint': '最低可用档位（默认）',
        'settings.effort.low.hint': '偏低推理强度',
        'settings.effort.medium.hint': '中等推理强度',
        'settings.effort.high.hint': '较高推理强度',
        'settings.effort.max.hint': '模型支持的最高档',
        'settings.error': '设置读取或保存失败。',
        'settings.retry': '重试',
        'diag.title': '最近一次预测',
        'diag.regenerate': '重新生成',
        'diag.regenerating': '重新生成中…',
        'diag.pending': '生成中…',
        'diag.regenerateError': '重新生成失败：会话可能仍在运行、暂时读不到历史，或功能已关闭。请稍后重试。',
        'diag.loadError': '诊断信息读取失败。',
        'diag.loading': '正在读取诊断…',
        'diag.retry': '重试',
        'diag.empty': '还没有预测记录。助手完成回复后会在这里显示状态、耗时和 token 用量。',
        'diag.status.label': '状态',
        'diag.time.label': '耗时',
        'diag.tokens.label': 'Token',
        'diag.status.pending': '生成中…',
        'diag.status.ready': '已就绪',
        'diag.status.accepted': '已采用',
        'diag.status.dismissed': '已忽略',
        'diag.status.superseded': '已被新回合取代',
        'diag.status.cancelled': '已取消',
        'diag.status.skipped': '已跳过',
        'diag.status.error': '失败',
        'diag.status.timeout': '超时',
        'diag.skip.no-visible-reply': '最近回复没有可用的可见文本',
        'diag.skip.declined': '模型判断没有合适的下一句',
        'diag.skip.empty-output': '模型返回了空内容',
        'diag.skip.too-long': '预测超过 500 字上限',
        'diag.skip.unusable-output': '模型输出无法整理成可用建议',
        'diag.skip.length': '输出达到 token 上限而被截断',
        'diag.skip.finish': '生成被中断（{kind}）',
        'diag.skip.other': '{reason}',
        'diag.tokens.total': '{total} tokens',
        'diag.tokens.breakdown': '输入 {input} · 输出 {output}',
        'diag.tokens.unavailable': '未上报',
        'diag.errorDetail': '错误：{message}',
        'diag.preview': '上条建议：{text}',
        'diag.meta.model': '模型：{provider} / {model}',
        'diag.meta.effort': '推理：{effort}',
        'diag.meta.style': '风格：{style}',
        'diag.effortResolved': '{resolved}（选择：{requested}）',
        'effort.auto': '自动',
        'effort.low': '低',
        'effort.medium': '中',
        'effort.high': '高',
        'effort.xhigh': '超高',
        'effort.max': '最高',
        'effort.minimal': '极低',
        'effort.off': '关闭',
        'effort.none': '关闭',
        'effort.disabled': '关闭',
        'announce.prediction': '预测：{text}（按 Tab 接受，按 Esc 忽略）',
        'settings.style.natural': '自然',
        'settings.style.natural.hint': '模仿近期用语，给出简短回应或追问',
        'settings.history': '打开旧对话时预测',
        'diag.context': '上下文 {count} 字符',
        'diag.cached': '已复用',
        'diag.local': '本地建议',
        'diag.local.consent': '需本人授权，未调用模型',
        'diag.local.observation': '需提供观察结果，未调用模型',
        'diag.local.personal-value': '需确认预算，未调用模型',
        'diag.local.clarification': '改用本地追问，保留你的决定权',
        'diag.local.error': '模型不可用',
        'diag.local.timeout': '模型超时',
        'diag.skip.closed': '用户已明确结束对话，未调用模型',
        'diag.dynamic.direct': '直接跟进',
        'diag.dynamic.approval': '涉及操作授权',
        'diag.dynamic.personal': '需要用户提供信息',
        'diag.dynamic.goal': '目标暂停或受阻',
        'diag.dynamic.context': '多轮约束或指代',
        'diag.dynamic.choices': '多个待办或选项',
        'diag.dynamic.long': '长消息与约束',
        'diag.dynamic.route': '动态目标 {target}，原因是{reason}',
        'diag.dynamic.default': '模型默认档位',
      },
      en: {
        'settings.group': 'Composer predictions',
        'settings.effort.adaptive': 'Dynamic 2.0',
        'settings.effort.adaptive.hint': 'Low for direct replies, Medium for simple choices, High for revisions, Max for conflicts or approvals',
        'effort.adaptive': 'Dynamic 2.0',
        'usage.title': 'Usage', 'usage.reset': 'Clear stats', 'usage.confirm': 'Confirm reset',
        'usage.stage': 'Latency', 'usage.median': 'Median', 'usage.average': 'Mean', 'usage.p90': 'P90', 'usage.count': 'Samples',
        'usage.draw': 'First display', 'usage.first': 'First text', 'usage.ready': 'Final text',
        'usage.draw.hint': 'Time to visible text, including time waiting for an idle composer',
        'usage.first.hint': 'Time to the first text from the model',
        'usage.ready.hint': 'Time to a validated suggestion ready to insert',
        'usage.p90.hint': '90% of the samples took this long or less',
        'usage.hint': 'Successful model results in the last 300 automatic predictions this run',
        'usage.nodata': 'No model timings yet',
        'settings.title': 'Enable composer predictions',
        'model.label': 'Prediction model', 'model.follow': 'Follow conversation',
        'model.hint': 'Sends visible context to this provider. The chat model stays unchanged.',
        'model.missing': 'Not listed', 'model.loading': 'Loading models…',
        'model.partial': 'Some models could not be loaded', 'model.empty': 'No models listed',
        'model.failed': 'Could not switch models. Previous setting kept.',
        'settings.description': 'Tab inserts, Esc dismisses. Predictions use extra model credits.',
        'settings.style.label': 'Prediction style',
        'settings.style.balanced': 'Balanced',
        'settings.style.proactive': 'Proactive',
        'settings.style.balanced.hint': 'A natural confirmation, follow-up question, or next step in tune with the exchange',
        'settings.style.proactive.hint': 'Lead with a concrete next action instead of a bare acknowledgement',
        'settings.effort.label': 'Prediction reasoning effort',
        'settings.effort.auto': 'Auto',
        'settings.effort.low': 'Low',
        'settings.effort.medium': 'Medium',
        'settings.effort.high': 'High',
        'settings.effort.max': 'Max',
        'settings.effort.auto.hint': 'Least expensive supported level (default)',
        'settings.effort.low.hint': 'Light reasoning effort',
        'settings.effort.medium.hint': 'Moderate reasoning effort',
        'settings.effort.high.hint': 'High reasoning effort',
        'settings.effort.max.hint': 'Highest effort supported by the model',
        'settings.error': 'Could not load or save this setting.',
        'settings.retry': 'Try again',
        'diag.title': 'Latest prediction',
        'diag.regenerate': 'Regenerate',
        'diag.regenerating': 'Regenerating…',
        'diag.pending': 'Generating…',
        'diag.regenerateError': 'Could not regenerate: the session may still be running, its history may be unavailable, or the feature may be off. Try again shortly.',
        'diag.loadError': 'Could not read diagnostics.',
        'diag.loading': 'Loading diagnostics…',
        'diag.retry': 'Try again',
        'diag.empty': 'No prediction yet. After the assistant finishes a reply, its status, elapsed time, and token usage will appear here.',
        'diag.status.label': 'Status',
        'diag.time.label': 'Elapsed',
        'diag.tokens.label': 'Tokens',
        'diag.status.pending': 'Generating…',
        'diag.status.ready': 'Ready',
        'diag.status.accepted': 'Accepted',
        'diag.status.dismissed': 'Dismissed',
        'diag.status.superseded': 'Replaced by a newer turn',
        'diag.status.cancelled': 'Cancelled',
        'diag.status.skipped': 'Skipped',
        'diag.status.error': 'Failed',
        'diag.status.timeout': 'Timed out',
        'diag.skip.no-visible-reply': 'The latest reply has no visible text to follow',
        'diag.skip.declined': 'The model judged that no next message is suitable',
        'diag.skip.empty-output': 'The model returned an empty response',
        'diag.skip.too-long': 'The prediction exceeded the 500-character cap',
        'diag.skip.unusable-output': 'The model output could not be cleaned into a usable suggestion',
        'diag.skip.length': 'Output hit the token limit and was truncated',
        'diag.skip.finish': 'Generation was interrupted ({kind})',
        'diag.skip.other': '{reason}',
        'diag.tokens.total': '{total} tokens',
        'diag.tokens.breakdown': 'input {input} · output {output}',
        'diag.tokens.unavailable': 'Not reported',
        'diag.errorDetail': 'Error: {message}',
        'diag.preview': 'Last suggestion: {text}',
        'diag.meta.model': 'Model: {provider} / {model}',
        'diag.meta.effort': 'Reasoning: {effort}',
        'diag.meta.style': 'Style: {style}',
        'diag.effortResolved': '{resolved} (selected: {requested})',
        'effort.auto': 'Auto',
        'effort.low': 'Low',
        'effort.medium': 'Medium',
        'effort.high': 'High',
        'effort.xhigh': 'Extra high',
        'effort.max': 'Max',
        'effort.minimal': 'Minimal',
        'effort.off': 'Off',
        'effort.none': 'Off',
        'effort.disabled': 'Off',
        'announce.prediction': 'Prediction: {text} (press Tab to accept, press Esc to dismiss)',
        'settings.style.natural': 'Natural',
        'settings.style.natural.hint': 'Match recent phrasing with a short reply or question',
        'settings.history': 'Predict in older conversations',
        'diag.context': 'Context {count} chars',
        'diag.cached': 'Reused',
        'diag.local': 'Local suggestion',
        'diag.local.consent': 'Needs your consent. No model call.',
        'diag.local.observation': 'Needs your observation. No model call.',
        'diag.local.personal-value': 'Needs your budget. No model call.',
        'diag.local.clarification': 'Used a local question to leave the decision to you.',
        'diag.local.error': 'Model unavailable',
        'diag.local.timeout': 'Model timed out',
        'diag.skip.closed': 'User ended the conversation. No model call.',
        'diag.dynamic.direct': 'Direct follow-up',
        'diag.dynamic.approval': 'Action approval',
        'diag.dynamic.personal': 'User input needed',
        'diag.dynamic.goal': 'Paused or blocked goal',
        'diag.dynamic.context': 'Earlier context needed',
        'diag.dynamic.choices': 'Multiple tasks or options',
        'diag.dynamic.long': 'Long message or constraints',
        'diag.dynamic.route': 'Dynamic target {target} · {reason}',
        'diag.dynamic.default': 'Model default',
      },
    }

    const CSS = `
.dcp-ghost{font:inherit;line-height:inherit;letter-spacing:inherit;color:inherit;white-space:pre-wrap}
.dcp-model{box-sizing:border-box;min-width:0;max-width:72%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-2));border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,8px);font:inherit;font-size:13px;height:32px;padding:0 9px;cursor:pointer}
.dcp-model option{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}
.dcp-model:disabled{opacity:.6;cursor:default}
@container (max-width:480px){.dcp-set-row:has(.dcp-model){flex-direction:column;align-items:stretch;gap:8px}.dcp-model{max-width:100%}}
.dcp-times{overflow-x:auto}
.dcp-usage{border-collapse:collapse;width:100%;font-size:14px;font-variant-numeric:tabular-nums;line-height:1.5;color:var(--dsw-alias-label-primary)}
.dcp-usage th,.dcp-usage td{text-align:right;padding:10px 6px;white-space:nowrap;font-weight:400}
.dcp-usage th:first-child{text-align:left}
.dcp-usage thead th{color:var(--dsw-alias-label-secondary);font-size:13px;padding-top:2px}
.dcp-usage tbody tr{border-top:1px solid var(--dsw-alias-border-l2)}
.dcp-usage tbody tr:first-child>*{font-weight:600}
.dcp-usage tbody tr:last-child>*{padding-bottom:2px}
@container (max-width:410px){.dcp-usage{font-size:13px}.dcp-usage th,.dcp-usage td{padding:8px 3px}}

/* The host placeholder is single-line, absolute, and pointer-transparent for
   the default hint. While our ghost is inside it, turn it into a flow box
   layered over the empty editor with the same top pad and line rhythm: its
   height then grows the composer (up to the host's 14-line scroll cap).
   At rest show a 3-line wrapped summary; hovering the input scrollport or
   focusing anywhere in the composer expands the complete prediction. */
[data-composer-placeholder]:has(.dcp-ghost){pointer-events:none;user-select:none;position:relative;inset:auto;box-sizing:border-box;margin:-36px 8px 0 14px;min-height:36px;padding:4px 0 0;white-space:normal;overflow-wrap:anywhere;word-break:break-word;text-overflow:clip;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;line-clamp:3}
[data-input-scroll]:hover [data-composer-placeholder]:has(.dcp-ghost),[data-composer-card]:focus-within [data-composer-placeholder]:has(.dcp-ghost){display:block;-webkit-line-clamp:unset;line-clamp:unset;overflow:visible}
.dcp-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.dcp-settings{box-sizing:border-box;container-type:inline-size;display:flex;flex-direction:column;gap:18px;width:100%;min-width:0;padding:8px 0;color:var(--dsw-alias-label-primary)}
.dcp-settings h2{margin:0;font-size:18px;line-height:28px;font-weight:500}
.dcp-card{min-width:0;padding:0 16px;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,transparent)}
.dcp-set-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0}
.dcp-set-row + .dcp-set-row{border-top:0.5px solid var(--dsw-alias-border-l2)}
.dcp-set-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.dcp-set-title{font-size:14px;font-weight:400;line-height:22px;color:var(--dsw-alias-label-primary)}
.dcp-set-desc{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}
.dcp-set-error{display:flex;align-items:center;gap:8px;padding:0 0 14px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.dcp-retry{padding:2px 8px;border:1px solid currentColor;border-radius:var(--dsw-radius-sm,4px);background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}
.dcp-style-group{box-sizing:border-box;display:inline-flex;max-width:100%;flex-wrap:wrap;flex:none;align-items:center;gap:2px;padding:2px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-2))}
.dcp-style-option{box-sizing:border-box;height:28px;padding:0 10px;border:0;border-radius:calc(var(--dsw-radius-md,8px) - 2px);background:transparent;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));font:inherit;font-size:13px;line-height:20px;white-space:nowrap;cursor:pointer}
.dcp-style-option:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.dcp-style-option[aria-pressed='true']{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 0 0 0.5px var(--dsw-alias-border-l2)}
.dcp-style-option:disabled{cursor:default;opacity:0.5}
.dcp-style-option:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)));outline-offset:1px}
@container (max-width:600px){.dcp-set-row:has(.dcp-style-group){flex-direction:column;align-items:flex-start;gap:10px}.dcp-set-row{gap:12px}}
.dcp-effort-group .dcp-style-option{padding:0 9px}
.dcp-diag{padding:16px;display:flex;flex-direction:column;gap:10px}
.dcp-diag-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap}
.dcp-regen{box-sizing:border-box;height:28px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;white-space:nowrap;cursor:pointer;flex:none}
.dcp-regen:hover:not(:disabled){background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-2))}
.dcp-regen:disabled{cursor:default;opacity:0.5}
.dcp-regen:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)));outline-offset:1px}
.dcp-diag-grid{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,.85fr) minmax(0,1.2fr);gap:8px}
.dcp-diag-cell{display:flex;flex-direction:column;gap:3px;min-width:0;padding:9px 10px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-2))}
.dcp-diag-label{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}
.dcp-diag-value{display:flex;align-items:center;gap:6px;font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;min-width:0;overflow-wrap:anywhere}
.dcp-diag-note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dcp-diag-note-error{color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-secondary))}
.dcp-diag-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}
.dcp-diag[data-status='active'] .dcp-diag-dot{background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}
.dcp-diag[data-status='success'] .dcp-diag-dot{background:var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary))}
.dcp-diag[data-status='warning'] .dcp-diag-dot{background:var(--dsw-alias-state-warning-primary,var(--dsw-alias-brand-primary))}
.dcp-diag[data-status='error'] .dcp-diag-dot{background:var(--dsw-alias-state-error-primary,var(--dsw-alias-brand-primary))}
.dcp-diag-preview{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2}
.dcp-diag-meta{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));overflow-wrap:anywhere}
.dcp-diag-empty{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
@container (max-width:380px){.dcp-diag-grid{grid-template-columns:1fr}.dcp-regen{align-self:flex-start}}
.dcp-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));cursor:pointer}
.dcp-switch[aria-checked='true']{background:var(--dsw-alias-brand-primary)}
.dcp-switch:disabled{cursor:default;opacity:0.5}
.dcp-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)));outline-offset:2px}
.dcp-switch-thumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-primary-foreground);transition:transform 120ms ease}
.dcp-switch[aria-checked='false'] .dcp-switch-thumb{background:var(--dsw-alias-switch-thumb,var(--dsw-alias-label-primary-foreground))}
.dcp-switch[aria-checked='true'] .dcp-switch-thumb{transform:translateX(16px)}
@media (prefers-reduced-motion:reduce){.dcp-switch-thumb{transition:none}}
`

    /**
     * Small external store shared by the three slot entries. One stable
     * snapshot object per Session and for the settings keeps React's
     * useSyncExternalStore checks cheap and predictable.
     */
    class PredictionsRuntime {
      constructor() {
        this.states = new Map()
        this.listeners = new Set()
        this.settings = { ...SETTINGS_INITIAL }
        this.diagnostics = DIAGNOSTICS_INITIAL
        this.watchers = new Map()
        this.running = new Map()
        this.planActive = new Map()
        this.cards = new Map()
        this.suppressed = new Map()
        this.ensuring = new Set()
        this.ensureWarned = new Set()
        this.composing = new WeakSet()
        this.imeStart = e => this.composing.add(e.target)
        this.imeEnd = e => this.composing.delete(e.target)
        if (typeof document !== 'undefined') {
          document.addEventListener('compositionstart', this.imeStart, true)
          document.addEventListener('compositionend', this.imeEnd, true)
        }
        this.reported = new Set()
        this.ghostKey = ''
        this.onGhostsChanged = null
        this.disposed = false
        this.settingsLoading = false
        this.diagnosticsLoading = false
        this.diagnosticsQueued = false
        this.lastFailedPatch = null
        this.subscribe = (listener) => {
          this.listeners.add(listener)
          return () => { this.listeners.delete(listener) }
        }
        this.onVisibility = () => {
          if (typeof document !== 'undefined' && !document.hidden) {
            for (const sessionId of this.watchers.keys()) this.nudge(sessionId)
          }
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility)
      }

      notify() {
        for (const listener of [...this.listeners]) {
          try { listener() } catch (error) { console.error('[composer-predictions] listener failed', error) }
        }
      }

      getSettings = () => this.settings

      setSettings(patch) {
        const next = Object.freeze({ ...this.settings, ...patch })
        if (next.loaded === this.settings.loaded && next.enabled === this.settings.enabled
          && next.predictionRoute === this.settings.predictionRoute
          && next.predictHistory === this.settings.predictHistory
          && next.style === this.settings.style && next.reasoningEffort === this.settings.reasoningEffort
          && next.saving === this.settings.saving
          && next.error === this.settings.error) return
        this.settings = next
        this.notify()
      }

      getDiagnostics = () => this.diagnostics

      setDiagnostics(patch) {
        const next = Object.freeze({ ...this.diagnostics, ...patch })
        if (next.loaded === this.diagnostics.loaded && next.latest === this.diagnostics.latest && next.stats === this.diagnostics.stats
          && next.error === this.diagnostics.error && next.regenerating === this.diagnostics.regenerating
          && next.actionError === this.diagnostics.actionError) return
        this.diagnostics = next
        this.notify()
      }

      getSession = (sessionId) => this.states.get(sessionId) ?? IDLE_SESSION

      patchSession(sessionId, patch) {
        const prev = this.states.get(sessionId) ?? IDLE_SESSION
        let prediction = Object.prototype.hasOwnProperty.call(patch, 'prediction') ? patch.prediction : prev.prediction
        // Keep the previous object identity while the suggestion is unchanged so
        // callers depending on it do not re-render on every poll.
        if (prediction !== null && prediction !== undefined && prev.prediction !== null && prev.prediction !== undefined
          && prediction.id === prev.prediction.id && prediction.text === prev.prediction.text) {
          prediction = prev.prediction
        }
        const next = Object.freeze({ ...prev, ...patch, prediction })
        const keys = ['loaded', 'enabled', 'status', 'prediction', 'error']
        if (keys.every(key => next[key] === prev[key])) {
          if (next.prediction) this.refreshGhostRegistration()
          return
        }
        this.states.set(sessionId, next)
        this.notify()
        this.refreshGhostRegistration()
      }

      /** Record the composer card element so Tab and Esc only fire from inside it. */
      setCard(sessionId, card) {
        if (typeof sessionId === 'string' && card !== null) this.cards.set(sessionId, card)
      }

      clearCard(sessionId, card) {
        if (this.cards.get(sessionId) === card) this.cards.delete(sessionId)
      }

      /** Whether the empty composer of this Session should show a suggestion. */
      isGhostSession(sessionId) {
        const state = this.states.get(sessionId)
        if (state === undefined || state.enabled === false || (state.status !== 'ready' && state.status !== 'preview')) return false
        if (state.prediction === null) return false
        if (this.running.get(sessionId) === true) return false
        if (this.planActive.get(sessionId) === true) return false
        return true
      }

      /**
       * Re-register the placeholder chain entry whenever the set of visible
       * suggestions changes. The registration mutation is what re-runs the
       * chain selectors in the composer owner; without it a suggestion that
       * becomes ready would not repaint an idle composer.
       */
      refreshGhostRegistration() {
        if (this.disposed) return
        const sessions = []
        for (const sessionId of this.states.keys()) {
          if (this.isGhostSession(sessionId)) sessions.push(sessionId)
        }
        const key = sessions.join('\n')
        if (key === this.ghostKey) return
        try {
          if (typeof this.onGhostsChanged === 'function') this.onGhostsChanged(key !== '')
          this.ghostKey = key
        } catch (error) {
          console.error('[composer-predictions] placeholder registration failed', error)
        }
      }

      /** Plan mode owns the composer placeholder; the prediction must yield. */
      setPlanActive(sessionId, active) {
        if (typeof sessionId !== 'string' || sessionId === '') return
        const previous = this.planActive.get(sessionId)
        if (previous === active) return
        if (active) this.planActive.set(sessionId, true)
        else this.planActive.delete(sessionId)
        this.refreshGhostRegistration()
      }

      async request(path, options = {}) {
        const headers = { accept: 'application/json', ...(options.body === undefined ? {} : { 'content-type': 'application/json' }) }
        const response = await fetch(API + path, { ...options, headers: { ...headers, ...(options.headers ?? {}) }, cache: 'no-store' })
        let value = null
        try { value = await response.json() } catch { /* non-JSON error body */ }
        if (!response.ok) {
          const error = new Error(value && typeof value.error === 'string' ? value.error : `HTTP ${response.status}`)
          error.status = response.status
          throw error
        }
        return value
      }

      /**
       * Suppression window after a local accept/dismiss so an in-flight poll
       * cannot resurrect the same suggestion. A null id suppresses any ready
       * state briefly (used when cancelling an unnamed pending generation).
       */
      isSuppressed(sessionId, predictionId) {
        const entry = this.suppressed.get(sessionId)
        if (entry === undefined) return false
        if (entry.until <= Date.now()) {
          this.suppressed.delete(sessionId)
          return false
        }
        return entry.id === null || entry.id === predictionId
      }

      applyServerState(sessionId, data) {
        if (this.disposed || data === null || typeof data !== 'object') return
        const enabled = data.enabled !== false
        const ready = enabled && (data.status === 'ready' || data.status === 'preview') && data.prediction !== null
          && typeof data.prediction === 'object' && typeof data.prediction.text === 'string' && data.prediction.text !== ''
          && !this.isSuppressed(sessionId, String(data.prediction.id ?? ''))
        const prediction = ready ? Object.freeze({
          id: String(data.prediction.id ?? ''),
          text: data.prediction.text,
          turn: data.prediction.turn ?? null,
          createdAt: data.prediction.createdAt ?? null,
        }) : null
        // A suppressed or malformed suggestion must not block future idle checks.
        const status = !enabled ? 'disabled' : ready ? data.status
          : ['pending', 'error', 'disabled'].includes(data.status) ? data.status : 'idle'
        this.patchSession(sessionId, { loaded: true, enabled, status, prediction, error: null })
        if (!this.settings.saving && !this.settings.loaded) {
          // Reflect the feature's live enabled state without claiming the full
          // preference snapshot (which includes style) has been loaded yet.
          this.setSettings({ enabled })
        } else if (!this.settings.saving && this.settings.enabled !== enabled) {
          this.setSettings({ enabled })
        }
      }

      /** Report one readable network failure instead of spamming the console. */
      warnNetworkOnce(sessionId, message) {
        const state = this.getSession(sessionId)
        if (state.error === 'network') return
        this.patchSession(sessionId, { error: 'network', loaded: true })
        console.warn('[composer-predictions] ' + message)
      }

      async refresh(sessionId, watcher) {
        if (this.disposed || watcher.stopped) return
        if (watcher.abort !== null) watcher.abort.abort()
        const controller = new AbortController()
        watcher.abort = controller
        const timer = setTimeout(() => controller.abort(), 6000)
        try {
          const status = this.getSession(sessionId).status
          const preview = status !== 'preview'
          const pending = status === 'pending' || status === 'preview'
          const wait = (preview ? '&preview=1' : '') + (pending ? '&wait=1' : '')
          const data = await this.request('/state?sessionId=' + encodeURIComponent(sessionId) + wait, { signal: controller.signal })
          if (!this.disposed && !watcher.stopped && !controller.signal.aborted && watcher.abort === controller) this.applyServerState(sessionId, data)
        } catch (error) {
          if (!controller.signal.aborted && !this.disposed && !watcher.stopped) {
            this.warnNetworkOnce(sessionId, 'could not read prediction state: ' + (error instanceof Error ? error.message : String(error)))
            // A stale network error must not hide an already visible suggestion.
            if (this.getSession(sessionId).status === 'preview') this.patchSession(sessionId, { status: 'pending', prediction: null })
            else if (this.getSession(sessionId).prediction !== null) this.patchSession(sessionId, { error: null })
          }
        } finally {
          clearTimeout(timer)
          if (watcher.abort === controller) watcher.abort = null
        }
      }

      watch(sessionId) {
        const existing = this.watchers.get(sessionId)
        if (existing !== undefined) {
          existing.count += 1
          return () => { this.unwatch(sessionId, existing) }
        }
        const watcher = { count: 1, stopped: false, timer: null, abort: null, running: false, nudged: false, kick: null }
        this.watchers.set(sessionId, watcher)
        const run = async () => {
          if (watcher.stopped || this.disposed) return
          if (watcher.running) { watcher.nudged = true; return }
          if (watcher.timer !== null) { clearTimeout(watcher.timer); watcher.timer = null }
          watcher.running = true
          try {
            // A hidden window keeps the last known state and resumes at once on
            // visibility; no background traffic while the user is elsewhere.
            if (typeof document !== 'undefined' && document.hidden) {
              watcher.timer = setTimeout(() => { watcher.timer = null; void run() }, 3000)
              return
            }
            const started = Date.now()
            await this.refresh(sessionId, watcher)
            watcher.lastPollMs = Date.now() - started
          } finally {
            watcher.running = false
          }
          if (watcher.stopped || this.disposed) return
          const state = this.getSession(sessionId)
          // Idle is the common state: poll slowly there and react instantly to a
          // turn ending (setRunning nudges) or to a user action.
          let delay = 4000
          const idleRuns = watcher.idleRuns ?? 0
          if (state.status === 'pending') {
            // Reconnect a completed long poll immediately. Back off if a busy
            // host repeatedly answers pending without holding the connection.
            delay = state.error ? 1000 : watcher.wasPending && watcher.lastPollMs < 100 ? 100 : 0
            watcher.idleRuns = 0
          }
          else if (state.status === 'preview') { delay = 0; watcher.idleRuns = 0 }
          else if (state.status === 'ready') { delay = 2500; watcher.idleRuns = 0 }
          else if (state.status === 'disabled') { delay = 8000; watcher.idleRuns = 0 }
          else if (state.status === 'error' || state.error === 'network') { delay = 2500; watcher.idleRuns = 0 }
          else {
            // Long idle sessions back off to a slow heartbeat.
            watcher.idleRuns = idleRuns + 1
            delay = Math.min(30000, 4000 * Math.min(6, watcher.idleRuns))
          }
          watcher.wasPending = state.status === 'pending'
          if (this.running.get(sessionId) === true) delay = Math.min(delay, 2500)
          if (watcher.nudged) { watcher.nudged = false; delay = 0 }
          watcher.timer = setTimeout(() => { watcher.timer = null; void run() }, delay)
        }
        watcher.kick = () => {
          if (watcher.stopped || this.disposed) return
          if (watcher.running) { watcher.nudged = true; return }
          if (watcher.timer !== null) { clearTimeout(watcher.timer); watcher.timer = null }
          void run()
        }
        void run()
        return () => { this.unwatch(sessionId, watcher) }
      }

      unwatch(sessionId, watcher) {
        watcher.count -= 1
        if (watcher.count > 0) return
        watcher.stopped = true
        if (watcher.timer !== null) { clearTimeout(watcher.timer); watcher.timer = null }
        if (watcher.abort !== null) watcher.abort.abort()
        if (this.watchers.get(sessionId) !== watcher) return
        this.watchers.delete(sessionId)
        for (const map of [this.states, this.cards, this.planActive, this.running, this.suppressed, this.ensureWarned]) {
          map.delete(sessionId)
        }
        this.refreshGhostRegistration()
      }

      nudge(sessionId) {
        const watcher = this.watchers.get(sessionId)
        if (watcher !== undefined && typeof watcher.kick === 'function') watcher.kick()
      }

      /**
       * Ask the Host for a suggestion on a just-opened conversation when no
       * local state exists yet. The Host is idempotent: it only starts a call
       * for a settled reply that was not already attempted, dismissed, or
       * accepted in this app run.
       */
      async ensurePrediction(sessionId) {
        if (this.disposed || typeof sessionId !== 'string' || sessionId === '') return
        if (document.hidden || this.running.has(sessionId) || this.planActive.has(sessionId)) return
        const state = this.getSession(sessionId)
        if (!state.loaded || state.enabled === false || state.status !== 'idle' || state.error) return
        if (this.ensuring.has(sessionId)) return 'loading'
        this.ensuring.add(sessionId)
        try {
          const data = await this.request('/ensure', {
            method: 'POST', signal: AbortSignal.timeout(6000),
            body: JSON.stringify({ sessionId }),
          })
          if (this.disposed) return
          if (data?.ok !== true) return 'retry'
          this.ensureWarned.delete(sessionId)
          if (['started', 'existing', 'loading', 'busy'].includes(data.action)) this.nudge(sessionId)
          return data.action
        } catch (error) {
          if (!this.disposed && !this.ensureWarned.has(sessionId)) {
            this.ensureWarned.add(sessionId)
            console.warn('[composer-predictions] could not request an on-demand prediction: ' + (error instanceof Error ? error.message : String(error)))
          }
          if (!this.disposed) return 'retry'
        } finally {
          this.ensuring.delete(sessionId)
        }
      }

      /** A turn boundary changes whether a suggestion may be shown at all. */
      setRunning(sessionId, running) {
        const previous = this.running.get(sessionId)
        if (previous === running) return
        if (running) {
          this.running.set(sessionId, true)
          this.watchers.get(sessionId)?.abort?.abort()
          this.patchSession(sessionId, { loaded: false, status: 'idle', prediction: null, error: null })
        }
        else this.running.delete(sessionId)
        this.refreshGhostRegistration()
        if (!running) this.nudge(sessionId)
      }

      async loadSettings(force = false) {
        if (this.disposed || this.settingsLoading) return
        if (!force && this.settings.loaded && !this.settings.error) return
        this.settingsLoading = true
        try {
          const data = await this.request('/settings')
          if (this.disposed) return
          this.lastFailedPatch = null
          this.setSettings({
            loaded: true, enabled: data?.enabled !== false, predictHistory: data?.predictHistory !== false, style: normalizeStyle(data?.style),
            predictionRoute: data?.predictionRoute ?? null,
            reasoningEffort: normalizeEffort(data?.reasoningEffort),
            saving: false, error: false,
          })
        } catch {
          if (!this.disposed) this.setSettings({ loaded: true, saving: false, error: true })
        } finally {
          this.settingsLoading = false
        }
      }

      /** Commit a confirmed settings save into the shared snapshot and Session states. */
      applySettings(nextEnabled, nextStyle, nextReasoningEffort, predictHistory, predictionRoute) {
        this.setSettings({
          loaded: true, enabled: nextEnabled, predictHistory, predictionRoute: predictionRoute ?? null, style: normalizeStyle(nextStyle),
          reasoningEffort: normalizeEffort(nextReasoningEffort), saving: false, error: false,
        })
        for (const sessionId of [...this.states.keys()]) {
          this.watchers.get(sessionId)?.abort?.abort()
          this.patchSession(sessionId, {
            loaded: !nextEnabled, enabled: nextEnabled, status: nextEnabled ? 'idle' : 'disabled',
            prediction: null, error: null,
          })
        }
        this.refreshGhostRegistration()
        for (const sessionId of this.watchers.keys()) this.nudge(sessionId)
      }

      /** Save one preference patch. On failure the previous values stay in place. */
      async saveSettings(patch) {
        if (this.disposed || this.settings.saving) return false
        this.setSettings({ saving: true, error: false })
        try {
          const data = await this.request('/settings', { method: 'POST', body: JSON.stringify(patch) })
          if (this.disposed) return false
          if (data?.ok !== true) throw new Error(data?.error ?? 'settings were refused')
          this.lastFailedPatch = null
          this.applySettings(data.enabled !== false, data.style, data.reasoningEffort, data.predictHistory !== false, data.predictionRoute)
          void this.loadDiagnostics()
          return true
        } catch (error) {
          // A stale catalog should not lock the other controls or force a
          // retry of a route that no longer exists.
          if (Object.hasOwn(patch, 'predictionRoute')) {
            if (!this.disposed) this.setSettings({saving:false})
            return false
          }
          this.lastFailedPatch = patch
          if (!this.disposed) this.setSettings({ saving: false, error: true })
          console.warn('[composer-predictions] could not save the setting', error)
          return false
        }
      }
      reportShown(sessionId, predictionId) {
        if (!predictionId || this.disposed) return
        if (document.hidden || this.reported.has(predictionId)) return
        this.reported.add(predictionId)
        if (this.reported.size > 300) this.reported.delete(this.reported.values().next().value)
        void this.request('/feedback', {method:'POST', body:JSON.stringify({sessionId,predictionId,action:'shown',at:Date.now()})})
          .catch(() => {}) // Measurements must never block typing.
      }

      async setEnabled(next) {
        return this.saveSettings({ enabled: next })
      }

      async setStyle(next) {
        if (!STYLE_OPTIONS.includes(next)) return false
        if (this.settings.style === next) return true
        return this.saveSettings({ style: next })
      }

      async setReasoningEffort(next) {
        if (!REASONING_EFFORT_OPTIONS.includes(next)) return false
        if (this.settings.reasoningEffort === next) return true
        return this.saveSettings({ reasoningEffort: next })
      }

      /** Read the latest-run diagnostics while the Settings dialog is open. */
      async loadDiagnostics() {
        if (this.disposed) return
        if (this.diagnosticsLoading) {
          this.diagnosticsQueued = true
          return
        }
        this.diagnosticsLoading = true
        try {
          const data = await this.request('/diagnostics')
          if (this.disposed) return
          const latest = data !== null && typeof data === 'object' && data.latest !== null && typeof data.latest === 'object'
            ? data.latest : null
          this.setDiagnostics({ loaded: true, latest, stats: data?.stats ?? null, error: false })
        } catch {
          if (!this.disposed) this.setDiagnostics({ loaded: true, error: true })
        } finally {
          this.diagnosticsLoading = false
          if (this.diagnosticsQueued && !this.disposed) {
            this.diagnosticsQueued = false
            void this.loadDiagnostics()
          }
        }
      }

      /** Ask the Host to regenerate the latest suggestion; wake its watcher. */
      async regeneratePrediction() {
        if (this.disposed || this.diagnostics.regenerating) return false
        const latest = this.diagnostics.latest
        if (latest === null || typeof latest.sessionId !== 'string' || latest.sessionId === '') return false
        this.setDiagnostics({ regenerating: true, actionError: false })
        try {
          const data = await this.request('/regenerate', {
            method: 'POST',
            body: JSON.stringify({ sessionId: latest.sessionId }),
          })
          if (data?.ok !== true) throw new Error(typeof data?.reason === 'string' ? data.reason : 'regenerate refused')
          if (this.disposed) return false
          this.nudge(latest.sessionId)
          await this.loadDiagnostics()
          return true
        } catch (error) {
          if (!this.disposed) this.setDiagnostics({ regenerating: false, actionError: true })
          console.warn('[composer-predictions] could not regenerate the prediction: ' + (error instanceof Error ? error.message : String(error)))
          return false
        } finally {
          if (!this.disposed && this.diagnostics.regenerating) this.setDiagnostics({ regenerating: false })
        }
      }

      /** Retry the failed save when there was one; otherwise reload the settings. */
      async retrySettings() {
        if (this.settings.saving) return false
        const patch = this.lastFailedPatch
        if (patch !== null) return this.saveSettings(patch)
        await this.loadSettings(true)
        return !this.settings.error
      }

      /** Hide the consumed suggestion while older polls settle. */
      hide(sessionId, predictionId) {
        this.suppressed.set(sessionId, {
          id: typeof predictionId === 'string' && predictionId !== '' ? predictionId : null,
          until: Date.now() + 3000,
        })
        this.patchSession(sessionId, { loaded: true, status: 'idle', prediction: null, error: null })
      }

      dismiss(sessionId, predictionId) {
        this.hide(sessionId, predictionId)
        const payload = { sessionId, ...(typeof predictionId === 'string' && predictionId !== '' ? { predictionId } : {}) }
        try {
          fetch(API + '/dismiss', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            keepalive: true,
          }).catch(() => { /* the next turn or poll reconciles a lost request */ })
        } catch { /* a lost notification is reconciled by the next poll */ }
      }

      dispose() {
        if (this.disposed) return
        this.disposed = true
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility)
        for (const [sessionId, watcher] of [...this.watchers]) {
          watcher.stopped = true
          if (watcher.timer !== null) clearTimeout(watcher.timer)
          if (watcher.abort !== null) watcher.abort.abort()
          this.watchers.delete(sessionId)
        }
        this.listeners.clear()
        this.states.clear()
        this.running.clear()
        this.planActive.clear()
        this.cards.clear()
        this.suppressed.clear()
        if (typeof document !== 'undefined') {
          document.removeEventListener('compositionstart', this.imeStart, true)
          document.removeEventListener('compositionend', this.imeEnd, true)
        }
        this.reported.clear()
        this.ensuring.clear()
        this.ensureWarned.clear()
      }
    }

    function makeController(runtime) {
      return function PredictionController({ sessionId, useInput, useSession, useProjection, inputActions, t }) {
        const input = typeof useInput === 'function' ? useInput(snapshot => snapshot) : undefined
        const running = (typeof useSession === 'function' ? useSession(snapshot => snapshot.running) : false) ?? false
        const planActive = typeof useProjection === 'function'
          ? useProjection('plan', plan => plan !== undefined && (plan.pending ? !plan.active : plan.active))
          : false
        const state = useSyncExternalStore(runtime.subscribe, () => runtime.getSession(sessionId), () => runtime.getSession(sessionId))
        const latest = useRef({})
        const draft = input?.draft ?? ''
        const hasAttachments = (input?.attachmentIds?.length ?? 0) > 0
        const phase = input?.phase ?? 'plain'
        const visible = typeof sessionId === 'string' && sessionId !== ''
          && input !== undefined && inputActions !== undefined
          && (state.status === 'ready' || state.status === 'preview') && state.prediction !== null
          && !running && planActive !== true && draft === '' && !hasAttachments && phase === 'plain'
        latest.current = { visible, inputActions, state, sessionId, draft }
        const accepting = useRef(false)

        const accept = useCallback(async editor => {
          if (accepting.current) return
          const { state, sessionId } = latest.current
          const { id, text } = state.prediction
          accepting.current = true
          try {
            // Tab during a preview waits for the normal stop. If more text
            // arrives, leave the revised suggestion for a fresh key press.
            if (state.status === 'preview') {
              const final = await runtime.request('/state?sessionId=' + encodeURIComponent(sessionId) + '&wait=1', {
                signal: AbortSignal.timeout(2000),
              })
              if (final?.status !== 'ready' || final.prediction?.id !== id || final.prediction.text !== text
                || !latest.current.visible || latest.current.sessionId !== sessionId
                || document.activeElement !== editor || editor.textContent?.trim()
                || runtime.getSession(sessionId).prediction?.id !== id) return
            }
            const result = await runtime.request('/accept', {
              method: 'POST', body: JSON.stringify({ sessionId, predictionId: id }),
              signal: AbortSignal.timeout(4000),
            })
            const now = latest.current
            // A delayed acknowledgement must never replace typing, follow a
            // focus change, or insert an outdated suggestion from another tab.
            if (!result?.ok || !now.visible || now.sessionId !== sessionId || now.state.prediction?.text !== text
              || now.state.prediction?.id !== id || runtime.getSession(sessionId).prediction?.id !== id
              || document.activeElement !== editor || runtime.composing.has(editor) || now.draft !== ''
              || editor.textContent?.trim()
              || !runtime.cards.get(sessionId)?.contains(editor)
              || !runtime.cards.get(sessionId)?.querySelector('.dcp-ghost')) return
            const actions = now.inputActions
            const span = actions.captureInsertion()
            runtime.hide(sessionId, id)
            if (actions.insertText(text, span) !== true && !editor.textContent?.trim() && typeof actions.setDraft === 'function') {
              actions.setDraft(text)
            }
          } catch (error) {
            console.warn('[composer-predictions] could not accept suggestion', error)
          } finally {
            accepting.current = false
            runtime.nudge(sessionId)
          }
        }, [])

        const dismiss = useCallback(() => {
          const info = latest.current
          if (!info.visible || info.state.prediction === null) return
          info.visible = false
          runtime.dismiss(info.sessionId, info.state.prediction.id)
        }, [])

        useEffect(() => {
          if (typeof sessionId !== 'string' || sessionId === '') return undefined
          return runtime.watch(sessionId)
        }, [sessionId])

        // Debounce changes to the draft, visibility and preferences before
        // asking the Host. No draft content leaves the editor.
        useEffect(() => {
          if (!sessionId || !input || !inputActions || !state.loaded || !state.enabled || state.status !== 'idle' || state.error) return
          if (running || planActive || draft !== '' || hasAttachments || phase !== 'plain') return
          // The host can still be restoring history when the first idle
          // state arrives. Retry only the eligibility check, never a model call.
          const delays = [24, 200, 1380]
          let timer, epoch = 0
          const schedule = () => {
            clearTimeout(timer)
            const current = ++epoch
            if (document.hidden) return
            const attempt = async index => {
              if (current !== epoch || document.hidden) return
              const action = await runtime.ensurePrediction(sessionId)
              if (current !== epoch || document.hidden || index + 1 >= delays.length) return
              if (['busy', 'loading', 'none', 'retry'].includes(action)) {
                timer = setTimeout(() => { void attempt(index + 1) }, delays[index + 1])
              }
            }
            timer = setTimeout(() => { void attempt(0) }, delays[0])
          }
          schedule()
          document.addEventListener('visibilitychange', schedule)
          return () => {
            epoch++
            clearTimeout(timer)
            document.removeEventListener('visibilitychange', schedule)
          }
        }, [sessionId, !!input, !!inputActions, state.loaded, state.status, state.enabled, state.error, running, planActive, draft, hasAttachments, phase])

        useEffect(() => {
          if (typeof sessionId !== 'string' || sessionId === '') return
          runtime.setRunning(sessionId, running === true)
        }, [sessionId, running])

        useEffect(() => {
          if (typeof sessionId !== 'string' || sessionId === '') return
          runtime.setPlanActive(sessionId, planActive === true)
        }, [sessionId, planActive])

        // Tab accepts and Esc ignores, only from inside this Session's composer
        // card: keyboard navigation elsewhere keeps its default behavior.
        useEffect(() => {
          if (typeof sessionId !== 'string' || sessionId === '' || typeof window === 'undefined') return undefined
          const onKeyDown = (event) => {
            const info = latest.current
            if (!info.visible || (accepting.current && event.key !== 'Escape') || event.repeat) return
            const editor = document.activeElement
            const card = runtime.cards.get(sessionId)
            if (!card || !editor || editor.getAttribute('contenteditable') !== 'true'
              || editor.closest('[data-composer-card]') !== card || !card.querySelector('.dcp-ghost')
              || editor.textContent?.trim() || runtime.composing.has(editor)) return
            if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
            if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey) {
              event.preventDefault()
              event.stopPropagation()
              dismiss()
              return
            }
            if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
            event.preventDefault()
            event.stopPropagation()
            event.stopImmediatePropagation()
            void accept(editor)
          }
          window.addEventListener('keydown', onKeyDown, true)
          return () => window.removeEventListener('keydown', onKeyDown, true)
        }, [sessionId, accept, dismiss])

        if (!visible || state.status !== 'ready' || state.prediction === null) return null
        // Visually hidden live region only; the dock itself renders nothing
        // visible, so no keycap, label, dismiss button, or pending row appears.
        return h('span', { className: 'dcp-sr', role: 'status', 'aria-live': 'polite' },
          t('announce.prediction', { text: state.prediction.text }))
      }
    }

    function makeGhost(runtime) {
      return function PredictionGhost({ sessionId, useInput, useSession, useProjection }) {
        const input = typeof useInput === 'function' ? useInput(snapshot => snapshot) : undefined
        const running = (typeof useSession === 'function' ? useSession(snapshot => snapshot.running) : false) ?? false
        const planActive = typeof useProjection === 'function'
          ? useProjection('plan', plan => plan !== undefined && (plan.pending ? !plan.active : plan.active))
          : false
        const state = useSyncExternalStore(runtime.subscribe, () => runtime.getSession(sessionId), () => runtime.getSession(sessionId))
        const anchor = useRef(null)
        const draft = input?.draft ?? ''
        const attachments = input?.attachmentIds?.length ?? 0
        const phase = input?.phase ?? 'plain'
        const visible = (state.status === 'ready' || state.status === 'preview') && state.prediction !== null
          && !running && planActive !== true && draft === '' && attachments === 0 && phase === 'plain'
        // Attach the card before paint so Tab also works on the first visible frame.
        useLayoutEffect(() => {
          if (!visible) return undefined
          const element = anchor.current
          if (element === null) return undefined
          const card = element.closest('[data-composer-card]')
          if (card !== null) runtime.setCard(sessionId, card)
          const shown = () => {
            if (element.isConnected && element.getClientRects?.().length) runtime.reportShown(sessionId,state.prediction.id)
          }
          const frame = window.requestAnimationFrame?.(shown)
          document.addEventListener('visibilitychange',shown)
          return () => {
            window.cancelAnimationFrame?.(frame)
            document.removeEventListener('visibilitychange',shown)
            if (card !== null) runtime.clearCard(sessionId, card)
          }
        }, [visible, sessionId, state.prediction?.id])
        if (!visible || state.prediction === null) return null
        // The placeholder layer itself names the textbox, so the visible text
        // doubles as the accessible name while the controller's hidden live
        // region announces the ready prediction.
        return h(Fragment, null,
          h('span', { ref: anchor, className: 'dcp-ghost', 'data-status': state.status }, state.prediction.text),
        )
      }
    }

    function SettingsIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
      h('path', { d: 'M13 5H5a3 3 0 0 0-3 3v9a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3v-5M6 10h5M6 15h11' }),
      h('path', { d: 'M18 2q.4 4.6 4.5 5Q18.4 7.4 18 12q-.4-4.6-4.5-5Q17.6 6.6 18 2Z' }))
    }

    function makeSettings(runtime) {
      const EFFORT_KEYS = new Set(['auto', 'adaptive', 'low', 'medium', 'high', 'xhigh', 'max', 'minimal', 'off', 'none', 'disabled'])
      const LOCAL_KEYS = new Set(['consent', 'observation', 'personal-value', 'clarification', 'error', 'timeout'])
      const SKIP_KEYS = new Set(['closed', 'length', 'no-visible-reply', 'declined', 'empty-output', 'too-long', 'unusable-output'])
      const formatElapsed = value => {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
        if (value < 1000) return `${Math.round(value)} ms`
        const seconds = value / 1000
        return `${seconds.toFixed(seconds < 10 ? 2 : 1)} s`
      }
      const formatCount = value => typeof value === 'number' && Number.isFinite(value)
        ? Math.round(value).toLocaleString('en-US') : '0'
      const effortLabel = (value, t) => {
        if (typeof value !== 'string' || value === '') return '—'
        if (value === 'none') return t('effort.off')
        return EFFORT_KEYS.has(value) ? t('effort.' + value) : value
      }
      const skipReasonLabel = (reason, t) => {
        if (typeof reason !== 'string' || reason === '') return ''
        if (SKIP_KEYS.has(reason)) return t('diag.skip.' + reason)
        if (reason === 'finish:length') return t('diag.skip.length')
        if (reason.startsWith('finish:')) return t('diag.skip.finish', { kind: reason.slice(7) })
        return t('diag.skip.other', { reason })
      }
      const statusTone = status => status === 'pending' ? 'active'
        : status === 'ready' || status === 'accepted' ? 'success'
          : status === 'skipped' ? 'warning'
            : status === 'error' || status === 'timeout' ? 'error' : 'neutral'

      function PredictionModel({ t, current, disabled }) {
        const id = useId()
        const [catalog,setCatalog] = React.useState(null)
        const [attempt,reload] = React.useState(0)
        const [failed,setFailed] = React.useState(false)
        useEffect(() => {
          const controller = new AbortController()
          setCatalog(null)
          runtime.request('/models', { signal: controller.signal }).then(data => {
            if (!controller.signal.aborted) setCatalog(data)
          }).catch(() => {
            if (!controller.signal.aborted) setCatalog({models:[],partial:true})
          })
          return () => controller.abort()
        }, [attempt])
        const key = item => item ? JSON.stringify([item.provider,item.model]) : ''
        const label = item => item.model + ' · ' + item.provider
        const models = catalog?.models ?? []
        const missing = current && !models.some(item => key(item) === key(current))
        const change = async event => {
          const value = event.target.value
          const selected = value ? models.find(item => key(item) === value) : null
          if (selected === undefined || disabled) return
          setFailed(false)
          if (!await runtime.saveSettings({predictionRoute:selected})) setFailed(true)
        }
        const message = failed ? 'model.failed' : catalog?.partial ? 'model.partial'
          : catalog && !models.length ? 'model.empty' : null
        return h(Fragment,null,
          h('div',{className:'dcp-set-row'},
            h('label',{htmlFor:id,className:'dcp-set-title'},t('model.label')),
            h('select',{id,className:'dcp-model',value:key(current),disabled:disabled || (!current && !catalog),
              title:current ? label(current) + ' · ' + t('model.hint') : t('model.hint'),onChange:change},
              h('option',{value:''},t(!current && !catalog ? 'model.loading' : 'model.follow')),
              missing ? h('option',{value:key(current),disabled:true},
                label(current) + (catalog ? ' (' + t('model.missing') + ')' : '')) : null,
              models.map(item => h('option',{key:key(item),value:key(item)},label(item))))),
          message && h('div',{className:'dcp-set-error',role:'alert'},
            t(message),h('button',{type:'button',className:'dcp-retry',onClick:() => {
              setFailed(false)
              reload(n => n + 1)
            }},t('settings.retry'))))
      }

      function Usage({ stats, t }) {
        const [confirm, ask] = React.useState(false)
        const [failed, setFailed] = React.useState(false)
        useEffect(() => {
          if (!confirm) return
          const timer = setTimeout(() => ask(false), 4000)
          return () => clearTimeout(timer)
        }, [confirm])
        const reset = async () => {
          if (!confirm) return ask(true)
          ask(false)
          try {
            const ok = await runtime.request('/statistics/reset', {method:'POST',body:JSON.stringify({reset:true})})
            if (!ok?.ok) throw Error('reset failed')
            setFailed(false)
            await runtime.loadDiagnostics()
          } catch { setFailed(true) }
        }
        const rows = stats.timings
        const columns = ['stage','median','average','p90','count']
        return h('section',{className:'dcp-card dcp-diag', 'data-prediction-usage':true},
          h('div',{className:'dcp-diag-head'},
            h('div',{className:'dcp-set-title', title:t('usage.hint')},t('usage.title')),
            h('button',{type:'button',className:'dcp-regen',onClick:reset,disabled:!stats.finished},t(confirm ? 'usage.confirm' : 'usage.reset'))),
          failed && h('span',{role:'alert'},t('settings.error')),
          rows?.ready?.count ? h('div',{className:'dcp-times'},
            h('table',{className:'dcp-usage','aria-label':t('usage.hint')},
              h('thead',null,h('tr',null,columns.map(key =>
                h('th',{scope:'col',key,title:key === 'p90' ? t('usage.p90.hint') : undefined},t('usage.' + key))))),
              h('tbody',null,['draw','first','ready'].map(key => h('tr',{key},
                h('th',{scope:'row',title:t('usage.' + key + '.hint')},t('usage.' + key)),
                ...columns.slice(1).map(metric => h('td',{key:metric},
                  metric === 'count' ? rows[key].count : formatElapsed(rows[key][metric]))))))))
            : h('div',{className:'dcp-set-desc'},t('usage.nodata')))

      }

      return function PredictionSettings({ t }) {
        const settings = useSyncExternalStore(runtime.subscribe, runtime.getSettings, runtime.getSettings)
        const diagnostics = useSyncExternalStore(runtime.subscribe, runtime.getDiagnostics, runtime.getDiagnostics)
        const descriptionId = useId()
        useEffect(() => { runtime.loadSettings() }, [])
        // Diagnostics are only polled while this section is mounted, so an
        // idle app does no extra diagnostics traffic. 1.2s keeps a pending run
        // visibly transitioning to ready/failed without busy-looping.
        useEffect(() => {
          void runtime.loadDiagnostics()
          const timer = setInterval(() => { void runtime.loadDiagnostics() }, 1200)
          return () => clearInterval(timer)
        }, [])
        // While the persisted values are unknown or a write failed, controls are
        // locked: toggling without knowing the real state could invert intent.
        // Retry either re-loads or re-sends the failed patch.
        const disabled = settings.saving || !settings.loaded || settings.error === true
        const retry = () => { void runtime.retrySettings() }
        const latest = diagnostics.latest
        const status = latest !== null && typeof latest.status === 'string' ? latest.status : null
        const statusLabel = status === null ? '' : t('diag.status.' + status)
        const skipDetail = latest !== null && status === 'skipped' ? skipReasonLabel(latest.skipped, t) : ''
        const local = latest?.localReason
        const localDetail = !local ? '' : LOCAL_KEYS.has(local) ? t('diag.local.' + local) : skipReasonLabel(local, t)
        const errorDetail = latest !== null && (status === 'error' || status === 'timeout' || local)
          && typeof latest.error === 'string' && latest.error !== '' ? latest.error : null
        const tokens = latest !== null && latest.tokens !== null && typeof latest.tokens === 'object'
          && typeof latest.tokens.totalTokens === 'number' ? latest.tokens : null
        const requestedEffort = normalizeEffort(latest?.reasoningEffort)
        const resolvedEffort = typeof latest?.resolvedReasoningEffort === 'string' && latest.resolvedReasoningEffort !== ''
          ? latest.resolvedReasoningEffort : null
        const effortText = resolvedEffort === null
          ? requestedEffort === 'adaptive' && latest?.dynamicReason && latest?.status === 'ready'
            ? t('diag.dynamic.default') : effortLabel(requestedEffort, t)
          : requestedEffort !== 'auto' && resolvedEffort === requestedEffort
            ? effortLabel(resolvedEffort, t)
            : t('diag.effortResolved', { resolved: effortLabel(resolvedEffort, t), requested: effortLabel(requestedEffort, t) })
        const pending = status === 'pending'
        const canRegenerate = settings.enabled === true && settings.loaded && !settings.saving
          && settings.error !== true && diagnostics.loaded && diagnostics.error !== true
          && latest !== null && latest.canRegenerate === true && !pending && !diagnostics.regenerating
        const regenerateLabel = diagnostics.regenerating ? t('diag.regenerating')
          : pending ? t('diag.pending') : t('diag.regenerate')
        return h('div', { className: 'dcp-settings' },
          h('h2', null, t('settings.group')),
          h('div', { className: 'dcp-card' },
            h('div', { className: 'dcp-set-row' },
              h('div', { className: 'dcp-set-text' },
                h('div', { className: 'dcp-set-title' }, t('settings.title')),
                h('div', { className: 'dcp-set-desc', id: descriptionId }, t('settings.description')),
              ),
              h('button', {
                type: 'button', role: 'switch', 'aria-checked': settings.enabled === true,
                'aria-label': t('settings.title'), 'aria-describedby': descriptionId,
                className: 'dcp-switch', disabled,
                onClick: () => { void runtime.setEnabled(!settings.enabled) },
              }, h('span', { className: 'dcp-switch-thumb' })),
            ),
            h('div', { className: 'dcp-set-row' },
              h('div', { className: 'dcp-set-text' },
                h('div', { className: 'dcp-set-title' }, t('settings.history')),
              ),
              h('button', {
                type: 'button', role: 'switch', 'aria-checked': settings.predictHistory,
                'aria-label': t('settings.history'),
                className: 'dcp-switch', disabled: disabled || !settings.enabled,
                onClick: () => { void runtime.saveSettings({ predictHistory: !settings.predictHistory }) },
              }, h('span', { className: 'dcp-switch-thumb' })),
            ),
            h(PredictionModel, {t, current:settings.predictionRoute, disabled}),
            h('div', { className: 'dcp-set-row' },
              h('div', { className: 'dcp-set-text' },
                h('div', { className: 'dcp-set-title' }, t('settings.style.label')),
              ),
              h('div', {
                className: 'dcp-style-group', role: 'group',
                'aria-label': t('settings.style.label'),
              }, STYLE_OPTIONS.map(id => h('button', {
                key: id, type: 'button', className: 'dcp-style-option',
                'aria-pressed': settings.style === id, 'aria-label': t('settings.style.' + id),
                title: t('settings.style.' + id + '.hint'), disabled,
                onClick: () => { void runtime.setStyle(id) },
              }, t('settings.style.' + id)))),
            ),
            h('div', { className: 'dcp-set-row' },
              h('div', { className: 'dcp-set-text' },
                h('div', { className: 'dcp-set-title' }, t('settings.effort.label')),
              ),
              h('div', {
                className: 'dcp-style-group dcp-effort-group', role: 'group',
                'aria-label': t('settings.effort.label'),
              }, REASONING_EFFORT_OPTIONS.map(id => h('button', {
                key: id, type: 'button', className: 'dcp-style-option',
                'aria-pressed': settings.reasoningEffort === id, 'aria-label': t('settings.effort.' + id),
                title: t('settings.effort.' + id + '.hint'), disabled,
                onClick: () => { void runtime.setReasoningEffort(id) },
              }, t('settings.effort.' + id)))),
            ),
            settings.error
              ? h('div', { className: 'dcp-set-error', role: 'alert' },
                h('span', null, t('settings.error')),
                h('button', { type: 'button', className: 'dcp-retry', onClick: retry }, t('settings.retry')),
              )
              : null,
          ),
          diagnostics.stats && h(Usage,{stats:diagnostics.stats,t}),
          h('div', { className: 'dcp-card dcp-diag', 'data-status': diagnostics.error || errorDetail ? 'error' : statusTone(status) },
            h('div', { className: 'dcp-diag-head' },
              h('div', { className: 'dcp-set-text' },
                h('div', { className: 'dcp-set-title' }, t('diag.title')),
              ),
              h('button', {
                type: 'button', className: 'dcp-regen', disabled: !canRegenerate,
                onClick: () => { void runtime.regeneratePrediction() },
              }, regenerateLabel),
            ),
            diagnostics.actionError
              ? h('div', { className: 'dcp-diag-note dcp-diag-note-error', role: 'alert' }, t('diag.regenerateError'))
              : null,
            diagnostics.error
              ? h('div', { className: 'dcp-set-error', role: 'alert' },
                h('span', null, t('diag.loadError')),
                h('button', { type: 'button', className: 'dcp-retry', onClick: () => { void runtime.loadDiagnostics() } }, t('diag.retry')),
              )
              : latest === null
                ? h('div', { className: 'dcp-diag-empty' }, diagnostics.loaded ? t('diag.empty') : t('diag.loading'))
                : h(Fragment, null,
                  h('div', { className: 'dcp-diag-grid' },
                    h('div', { className: 'dcp-diag-cell' },
                      h('span', { className: 'dcp-diag-label' }, t('diag.status.label')),
                      h('span', { className: 'dcp-diag-value' },
                        h('span', { className: 'dcp-diag-dot', 'aria-hidden': 'true' }),
                        status === 'ready' && latest.cached ? t('diag.cached') : local && status === 'ready' ? t('diag.local') : statusLabel,
                      ),
                      localDetail !== '' ? h('span', { className: 'dcp-diag-note' },
                        status === 'ready' ? localDetail : t('diag.local') + ' · ' + localDetail) : null,
                      skipDetail !== '' ? h('span', { className: 'dcp-diag-note' }, skipDetail) : null,
                    ),
                    h('div', { className: 'dcp-diag-cell' },
                      h('span', { className: 'dcp-diag-label' }, t('diag.time.label')),
                      h('span', { className: 'dcp-diag-value' }, formatElapsed(latest.elapsedMs)),
                    ),
                    h('div', { className: 'dcp-diag-cell' },
                      h('span', { className: 'dcp-diag-label' }, t('diag.tokens.label')),
                      h('span', { className: 'dcp-diag-value' }, tokens === null
                        ? t('diag.tokens.unavailable')
                        : t('diag.tokens.total', { total: formatCount(tokens.totalTokens) })),
                      tokens === null ? null : h('span', { className: 'dcp-diag-note' }, t('diag.tokens.breakdown', {
                        input: formatCount(tokens.inputTokens), output: formatCount(tokens.outputTokens),
                      })),
                    ),
                  ),
                  errorDetail === null ? null : h('div', { className: 'dcp-diag-note dcp-diag-note-error' }, t('diag.errorDetail', { message: errorDetail })),
                  typeof latest.preview === 'string' && latest.preview !== ''
                    ? h('div', { className: 'dcp-diag-preview' }, t('diag.preview', { text: latest.preview }))
                    : null,
                  h('div', { className: 'dcp-diag-meta' },
                    typeof latest.provider === 'string' && latest.provider !== '' && typeof latest.model === 'string' && latest.model !== ''
                      ? h('span', null, t('diag.meta.model', { provider: latest.provider, model: latest.model }))
                      : null,
                    typeof latest.contextChars === 'number'
                      ? h('span', null, t('diag.context', { count: formatCount(latest.contextChars) }))
                      : null,
                    local && !latest.provider ? null : h('span', null, t('diag.meta.effort', { effort: effortText })),
                    latest.provider && latest.dynamicReason && latest.dynamicTarget
                      ? h('span', null, t('diag.dynamic.route', {
                        target: effortLabel(latest.dynamicTarget, t),
                        reason: t('diag.dynamic.' + latest.dynamicReason),
                      })) : null,
                    typeof latest.style === 'string' && latest.style !== ''
                      ? h('span', null, t('diag.meta.style', { style: t('settings.style.' + (STYLE_OPTIONS.includes(latest.style) ? latest.style : 'balanced')) }))
                      : null,
                  ),
                ),
          ),
        )
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const runtime = new PredictionsRuntime()
        let disposeGhostSlot = null
        const updateGhostSlot = (active) => {
          if (disposeGhostSlot !== null) {
            const dispose = disposeGhostSlot
            disposeGhostSlot = null
            dispose()
          }
          if (!active) return
          disposeGhostSlot = ctx.slots.register({
            name: 'conversation.input.placeholder',
            select: owner => (owner !== null && typeof owner === 'object' && runtime.isGhostSession(owner.sessionId))
              ? { sessionId: owner.sessionId } : null,
            locale: NS,
          }, Ghost)
        }

        ctx.effect(() => ctx.locale.register(NS, DICT), 'composer-predictions: dictionaries')
        ctx.effect(() => {
          if (typeof document === 'undefined') return undefined
          for (const old of [...document.querySelectorAll('style[' + STYLE_ATTR + ']')]) old.remove()
          const style = document.createElement('style')
          style.setAttribute(STYLE_ATTR, '')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'composer-predictions: styles')

        const t = ctx.locale.bind(NS)
        const Controller = makeController(runtime)
        const Ghost = makeGhost(runtime)
        const Settings = makeSettings(runtime)
        runtime.onGhostsChanged = updateGhostSlot
        ctx.effect(() => () => {
          runtime.onGhostsChanged = null
          if (disposeGhostSlot !== null) {
            const dispose = disposeGhostSlot
            disposeGhostSlot = null
            dispose()
          }
          runtime.dispose()
        }, 'composer-predictions: runtime')

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'composer-predictions-keys', order: 20, locale: NS,
        }, Controller))

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: SECTION_ID, order: 100, locale: NS,
          label: () => t('settings.group'),
        }, Settings))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: SECTION_ID,
        }, SettingsIcon))
      },
    }
  },
})
