import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const flush = () => new Promise(resolve => setImmediate(resolve))

// Exercise the shipped browser entry point through its DSH slots. Synchronous
// hooks stand in for the initial render and one state refresh per controller.
async function mount({ options = [], empty = false, hidden = false, preview = false, finalText, ensure = () => ({ ok: true, action: 'handled' }), accept = () => ({ ok: true }) } = {}) {
  const registrations = {}, slots = {}, drafts = [], requests = [], keys = [], effects = [], timers = new Set()
  const cards = {}, editors = {}, cleanups = [], traffic = []
  let plugin, current
  const document = { hidden, addEventListener() {}, removeEventListener() {},
    querySelectorAll: () => [], createElement: () => ({ setAttribute() {} }), head: { appendChild() {} } }
  const react = {
    useRef: current => ({ current }), useCallback: f => f, useEffect: f => effects.push(f), useLayoutEffect: f => effects.push(f),
    useSyncExternalStore: (_, read) => read(),
    createElement(_, props) {
      if (props?.ref) props.ref.current = { closest: () => cards[current] }
    },
  }
  const window = {
    localStorage: { getItem: key => options.includes(key) ? '1' : null },
    __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => react) } },
    addEventListener(type, fn) { if (type === 'keydown') keys.push(fn) },
    removeEventListener() {},
  }
  runInNewContext(source, { window, document, console, AbortController, AbortSignal,
    setTimeout(fn, delay) { const timer = { fn, delay }; timers.add(timer); return timer },
    clearTimeout(timer) { timers.delete(timer) },
    async fetch(path, options) {
      const url = new URL(path, 'http://localhost')
      const id = url.searchParams.get('sessionId') ?? JSON.parse(options.body).sessionId
      const action = url.pathname.split('/').pop()
      requests.push([action, id])
      traffic.push({ action, path, body: options.body && JSON.parse(options.body) })
      const state = empty ? { enabled:true, status:'idle', prediction:null }
        : { enabled:true, status:'ready', prediction:{ id, text:'draft-' + id } }
      if (preview && url.searchParams.has('preview')) state.status = 'preview'
      if (finalText && url.searchParams.has('wait')) state.prediction.text = finalText
      if (action === 'ensure') {
        const result = await ensure(id)
        return { ok: true, json: async () => result }
      }
      return { ok:true, json: async () => action === 'state' ? state : action === 'accept' ? accept() : { ok:true } }
    },
  })
  plugin.apply({ effect: f => f(), locale: { register() {}, bind: () => key => key },
    slots: { inject: (_, f) => f(), register(meta, component) { const {name} = meta; registrations[name] = meta; slots[name] = component; return () => {} } } })
  for (const id of ['A', 'B']) {
    current = id
    editors[id] = { getAttribute: () => 'true', closest: () => cards[id], textContent: '' }
    cards[id] = { contains: node => node === editors[id], querySelector: () => true }
    const props = { sessionId: id, useInput: () => ({ draft: '' }), t: key => key,
      inputActions: { captureInsertion: () => 0, insertText(text) { drafts.push([id, text]); return true } } }
    const render = slots['conversation.composer.dock']
    render(props)
    // First mount only the watcher. Then render again with the fetched state.
    cleanups.push(effects.shift()())
    effects.length = 0
    await flush()
    render(props)
    effects.shift()
    slots['conversation.input.placeholder']?.(props)
    for (const effect of effects.splice(0)) cleanups.push(effect())
    await flush()
  }
  document.activeElement = editors.B
  function key(key, modifiers = {}) {
    let blocked = false
    for (const listener of keys) {
      listener({ key, ...modifiers, preventDefault() { blocked = true }, stopPropagation() {}, stopImmediatePropagation() {} })
      if (blocked) break
    }
    return blocked
  }
  async function tick(delay) {
    for (const timer of [...timers]) if (timer.delay === delay) {
      timers.delete(timer)
      timer.fn()
    }
    await flush()
  }
  function unmount() { for (const fn of cleanups) fn?.() }
  return { key, requests, traffic, drafts, editors, cards, timers, registrations, slots, tick, unmount }
}

test('Tab and Escape are scoped to the focused composer with a rendered ghost', async () => {
  const ui = await mount()
  assert.equal(ui.key('Tab', { isComposing: true }), false)
  assert.equal(ui.key('Tab', { shiftKey: true }), false)
  assert.equal(ui.key('Tab'), true)
  await flush()
  assert.deepEqual(ui.drafts, [['B','draft-B']])
  const second = await mount()
  second.cards.B.querySelector = () => null
  assert.equal(second.key('Tab'), false)
  second.cards.B.querySelector = () => true
  assert.equal(second.key('Escape'), true)
  assert.deepEqual(second.requests.filter(([type]) => type === 'dismiss'), [['dismiss', 'B']])
})

test('stale acceptance and typing during a delayed acknowledgement never write a draft', async () => {
  const ui = await mount({ accept: () => ({ok:false, reason:'stale'}) })
  ui.key('Tab')
  await flush()
  assert.deepEqual(ui.drafts, [])
  const delayed = await mount()
  delayed.key('Tab')
  delayed.editors.B.textContent = 'typed while waiting'
  await flush()
  assert.deepEqual(delayed.drafts, [])
})

test('idle demand is delayed and hidden documents issue no requests', async () => {
  const ui = await mount({empty:true})
  assert.equal(ui.requests.some(([type]) => type === 'ensure'), false)
  for (const timer of [...ui.timers]) if (timer.delay === 24) timer.fn()
  await flush()
  assert.equal(ui.requests.filter(([type]) => type === 'ensure').length, 2)
  assert.deepEqual((await mount({empty:true, hidden:true})).requests, [])
})

test('idle checks retry transient responses, stop after success and respect dismissal', async () => {
  const calls = []
  const actions = { A: ['busy', 'loading', 'started'], B: ['handled'] }
  const ui = await mount({ empty: true, ensure(id) {
    calls.push(id)
    return { ok: true, action: actions[id].shift() }
  } })
  for (const delay of [24, 200, 1380, 1380]) await ui.tick(delay)
  assert.deepEqual(calls, ['A', 'B', 'A', 'A'])
})

test('unsettled history and lost acknowledgements have a bounded retry window', async () => {
  const calls = []
  const ui = await mount({ empty: true, ensure(id) {
    calls.push(id)
    if (id === 'A') return { ok: true, action: 'none' }
    return calls.length === 2 ? null : { ok: true, action: 'existing' }
  } })
  for (const delay of [24, 200, 1380, 1380]) await ui.tick(delay)
  assert.deepEqual(calls, ['A', 'B', 'A', 'B', 'A'])
  assert.ok([...ui.timers].every(t => t.delay > 1200))
})

test('leaving the composer during an idle check cancels later retries', async () => {
  let resolve
  const pending = new Promise(r => { resolve = r })
  const ui = await mount({ empty: true, ensure: () => pending })
  await ui.tick(24)
  ui.unmount()
  resolve({ ok: true, action: 'none' })
  await flush()
  assert.equal(ui.timers.size, 0)
})

test('Tab rechecks a preview and never accepts an unseen revision', async () => {
  const ui = await mount({preview:true})
  assert.equal(ui.key('Tab'), true)
  await flush()
  assert.deepEqual(ui.drafts, [['B', 'draft-B']])
  const revised = await mount({preview:true, finalText:'draft-B plus more'})
  assert.equal(revised.key('Tab'), true)
  await flush()
  assert.deepEqual(revised.drafts, [])
  assert.equal(revised.requests.some(([type]) => type === 'accept'), false)
  const typed = await mount({preview:true})
  typed.key('Tab')
  typed.editors.B.textContent = 'started typing'
  await flush()
  assert.deepEqual(typed.drafts, [])
  assert.equal(typed.requests.some(([type]) => type === 'accept'), false)
  const cancelled = await mount({preview:true})
  assert.equal(cancelled.key('Escape'), true)
  assert.deepEqual(cancelled.requests.at(-1), ['dismiss', 'B'])
})

test('settings have a dedicated section with a matching navigation icon and no General row', async () => {
  const { registrations, slots } = await mount()
  const section = registrations['settings.section']
  assert.equal(section.id,'composer-predictions')
  assert.equal(section.label(),'settings.group')
  assert.equal(registrations['settings.section.icon'].id,section.id)
  assert.equal(typeof slots['settings.section'],'function')
  assert.equal(typeof slots['settings.section.icon'],'function')
  assert.equal(slots['settings.general.group'],undefined)
})

test('retired local switches do not intercept Alt+] or suppress previews', async () => {
  const ui = await mount({preview:true,options:['composer-predictions.steady','composer-predictions.suffix','composer-predictions.shortcut']})
  assert.ok(ui.traffic.some(x => x.path.includes('preview=')))
  assert.equal(ui.key(']', {altKey:true}),false)
  assert.equal(ui.key('Tab'),true)
  await flush()
  assert.equal(ui.traffic.some(x => x.action === 'regenerate' || x.body?.action === 'inserted'),false)
  assert.deepEqual(ui.drafts,[['B','draft-B']])
})

test('Alt+] leaves a ready suggestion untouched even with a legacy switch', async () => {
  const ui = await mount({ options:['composer-predictions.shortcut'] })
  assert.equal(ui.key(']', {altKey:true}), false)
  await flush()
  assert.deepEqual(ui.traffic.filter(x => x.action === 'regenerate'),[])
  assert.deepEqual(ui.drafts,[])
})
