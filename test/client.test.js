import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const flush = () => new Promise(resolve => setImmediate(resolve))

// Exercise the shipped browser entry point through its DSH slots. Synchronous
// hooks stand in for the initial render and one state refresh per controller.
async function mount({ empty = false, hidden = false, preview = false, finalText, accept = () => ({ ok: true }) } = {}) {
  const registrations = {}, slots = {}, drafts = [], requests = [], keys = [], effects = [], timers = new Set()
  const cards = {}, editors = {}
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
      const state = empty ? { enabled:true, status:'idle', prediction:null }
        : { enabled:true, status:'ready', prediction:{ id, text:'draft-' + id } }
      if (preview && url.searchParams.has('preview')) state.status = 'preview'
      if (finalText && url.searchParams.has('wait')) state.prediction.text = finalText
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
    effects.shift()()
    effects.length = 0
    await flush()
    render(props)
    effects.shift()
    slots['conversation.input.placeholder']?.(props)
    for (const effect of effects.splice(0)) effect()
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
  return { key, requests, drafts, editors, cards, timers, registrations, slots }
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
  for (const timer of [...ui.timers]) if (timer.delay === 80) timer.fn()
  await flush()
  assert.equal(ui.requests.filter(([type]) => type === 'ensure').length, 2)
  assert.deepEqual((await mount({empty:true, hidden:true})).requests, [])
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
