import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import React, { act, createElement as h } from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { build } from 'esbuild'
import { headerNavigation, installHeaderNavigation } from '../src/client/header-navigation.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/header.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const effects = []
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, URL, URLSearchParams, setTimeout, clearTimeout,
  require: (name) => {
    const platform = {
      react: { Component: class {}, createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx }, useContext: ctx => ctx.value, useId: () => 'dv-id', useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }), useState: initial => [initial, () => {}], useEffect: fn => { effects.push(fn) }, useRef: current => ({ current }), useLayoutEffect: () => {}, useMemo: make => make(), useCallback: fn => fn, Fragment: 'fragment' },
      'react-dom': { createPortal: node => node },
      '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
    }
    if (!(name in platform)) throw new Error(`no platform module ${name}`)
    return platform[name]
  },
})
const { HeaderPill } = module.exports

const roster = { byId: { a: { id: 'a', name: 'Chief', sessionId: 'a' } }, roomsById: {}, bots: [], exchangeTurns: {}, questions: {} }
const hook = value => select => select(value)
const header = (actions, navigation = {}) => HeaderPill({
  sessionId: 'a',
  useRoster: hook(roster),
  useSessions: hook({ byId: {} }),
  useSessionStatus: hook(new Map()),
  useSession: hook({}),
  useActivity: hook({}),
  useMemoryNews: hook({}),
  useTurnClock: hook({}),
  useUi: hook({}),
  useLive: hook({}),
  actions,
  ...navigation,
})
const sideButton = (node) => {
  if (node === null || typeof node !== 'object') return null
  if (node.props?.['data-bt-right-sidebar'] !== undefined) return node
  for (const child of node.children ?? []) {
    const found = sideButton(child)
    if (found) return found
  }
  return null
}

// 公开#456: the Bot header carries no right-sidebar toggle — the drawer and the
// column never share the window, and the way in sits in the drawer instead.
test('the Bot header has no right sidebar button', () => {
  assert.equal(sideButton(header({ hasRightSidebar: () => true, toggleRightSidebar: () => {} })), null)
  assert.equal(sideButton(header({})), null)
})

test('a Bot in another Conversation View can return to chat without changing its draft', () => {
  const state = { view: 'study-workspace', draft: 'Keep this draft', viewRequest: null }
  const views = [{ id: 'chat' }, { id: 'study-workspace' }]
  let details = 0
  const navigation = {
    useStore: hook(state), useConversationViews: hook(views),
    selectView: view => { state.view = view },
  }
  const actions = { toggleDetails: () => { details += 1 } }
  const pill = header(actions, navigation).children[0]
  assert.equal(pill.props['aria-label'], 'Back to chat')
  assert.equal(pill.props['aria-expanded'], undefined)
  assert.equal(pill.props.title, 'Chief')
  pill.props.onClick()
  assert.equal(state.view, 'chat')
  assert.equal(state.draft, 'Keep this draft')
  assert.equal(details, 0)
  const restored = header(actions, navigation).children[0]
  assert.equal(restored.props['aria-label'], 'View conversation details')
  restored.props.onClick()
  assert.equal(details, 1)
})

test('a missing View or navigation face keeps the ordinary Bot header', () => {
  const views = [{ id: 'chat' }, { id: 'trajectory' }]
  for (const view of [null, 'chat', 'uninstalled-plugin']) {
    const pill = header({}, { useStore: hook({ view }), useConversationViews: hook(views), selectView() {} }).children[0]
    assert.equal(pill.props['aria-label'], 'View conversation details')
  }
  assert.equal(header({}).children[0].props['aria-label'], 'View conversation details')
})

test('仅在 DSH 聊天视图的干净换段后提供一个历史弹窗入口', () => {
  const oldBot = { id: 'a', name: 'Chief', sessionId: 'latest', parts: ['a', 'clean'], cleanParts: ['a'] }
  const room = { id: 'room-old', name: 'Team', members: [], sessionId: 'room-clean', ownParts: ['room-old'], cleanParts: ['other-member', 'room-old'] }
  const indexed = {
    ...roster,
    byId: { a: oldBot, clean: oldBot, latest: oldBot, task: oldBot },
    roomsById: { 'room-old': room, 'room-clean': room },
  }
  const treeFor = (sessionId, more = {}, actions = { earlier() {} }) => header(actions, {
    sessionId, useRoster: hook(indexed), showCleanHistory: true, ...more,
  })
  const history = (sessionId, more = {}, actions = { earlier() {} }) => treeFor(sessionId, more, actions).children[1]
  assert.equal(history('clean').type.name, 'CleanPartHistory')
  assert.equal(history('clean').props.sessionId, 'clean')
  assert.equal(history('clean').props.key, 'clean-history:clean')
  assert.equal(history('room-clean').props.sessionId, 'room-clean')
  assert.equal(history('room-clean').props.key, 'clean-history:room-clean')
  // 与新消息提示分开使用键，避免连续换段时堆叠按钮（#3436）。
  const newPills = treeFor('clean').children.find(child => child?.type?.name === 'NewMessagePills')
  assert.notEqual(history('clean').props.key, newPills?.props?.key)
  for (const id of ['a', 'latest', 'task', 'room-old', 'not-a-bot']) assert.equal(history(id), null)
  assert.equal(history('clean', { showCleanHistory: false }), null)
  assert.equal(history('clean', { useStore: hook({ view: 'other' }), useConversationViews: hook([{ id: 'other' }]), selectView() {} }), null)
  assert.equal(history('clean', {}, {}), null)
  assert.equal(history('clean', { useRoster: hook(roster) }), null)
})

test('干净换段后按需加载历史，弹窗独立翻页、重试，关闭或切换会话后不影响正文', async (t) => {
  const dom = new JSDOM(`<!doctype html><html><head><style>.bt-dialog-log{overflow-y:auto}</style></head><body data-bt-effects="off">
    <div data-bt-center>
      <div id="head-mount"></div>
      <div id="active-scroll" data-bt-scroll style="overflow-y: auto">
        <div data-bt-column><div data-bt-flow>Current part</div></div>
      </div>
    </div>
  </body></html>`, { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const intersectionObservers = []
  win.IntersectionObserver = class {
    constructor(cb, options = {}) {
      this.cb = cb
      this.root = options.root ?? null
      this.targets = []
      this.disconnected = false
      intersectionObservers.push(this)
    }
    observe(target) { this.targets.push(target) }
    unobserve(target) { this.targets = this.targets.filter(t => t !== target) }
    disconnect() { this.disconnected = true; this.targets = [] }
    trigger(isIntersecting = true) {
      if (this.disconnected) return
      this.cb(this.targets.map(target => ({ target, isIntersecting })))
    }
  }
  const rafTimers = new Set()
  win.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { rafTimers.delete(id); fn(performance.now()) }, 0)
    rafTimers.add(id)
    return id
  }
  win.cancelAnimationFrame = (id) => { rafTimers.delete(id); clearTimeout(id) }

  const globalKeys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'Event', 'MouseEvent', 'KeyboardEvent',
    'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const installed = {
    window: win,
    document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver,
    IntersectionObserver: win.IntersectionObserver,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  let root = null
  t.after(async () => {
    if (root) {
      await act(async () => { root.unmount() })
    }
    for (const id of rafTimers) clearTimeout(id)
    rafTimers.clear()
    for (const [k, desc] of saved) {
      if (desc === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, desc)
    }
    dom.window.close()
  })

  const localMod = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module: localMod,
    exports: localMod.exports,
    window: win,
    document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver,
    IntersectionObserver: win.IntersectionObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    performance,
    Promise,
    console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') {
        return { MarkdownText: ({ children, text }) => h('span', null, children ?? text ?? '') }
      }
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { HeaderPill: RealHeaderPill } = localMod.exports

  const bot = { id: 'bot-a', name: 'Chief', sessionId: 'p4', parts: ['p1', 'p2', 'p3'], cleanParts: ['p1', 'p2', 'p3'] }
  const other = { id: 'bot-b', name: 'Scout', sessionId: 'other-bot', parts: [], cleanParts: [] }
  const room = { id: 'room-old', name: 'Team', members: ['bot-a'], sessionId: 'room-clean', ownParts: ['room-old'], cleanParts: ['room-old'] }
  const testRoster = {
    byId: { 'bot-a': bot, p1: bot, p2: bot, p3: bot, p4: bot, 'bot-b': other, 'other-bot': other },
    roomsById: { 'room-old': room, 'room-clean': room },
    bots: [bot, other],
    exchangeTurns: {},
    questions: {},
  }
  const openingAt = Date.now() - 60_000
  const sessionsState = {
    byId: {
      p2: { projectionValues: { turnOutline: [{ turn: 1 }] } },
      p3: { projectionValues: { turnOutline: [{ turn: 1 }] } },
      p4: { projectionValues: { turnOutline: [{ turn: 1 }] } },
      'other-bot': { projectionValues: { turnOutline: [{ turn: 1 }] } },
    },
  }
  const clockState = {
    p2: { 1: { start: openingAt, first: openingAt + 1000 } },
    p3: { 1: { start: openingAt, first: openingAt + 1000 } },
    p4: { 1: { start: openingAt, first: openingAt + 1000 } },
    'other-bot': { 1: { start: openingAt, first: openingAt + 1000 } },
  }

  const activeScroll = document.getElementById('active-scroll')
  activeScroll.scrollTop = 200
  const deferred = new Map()
  const earlierCalls = []
  const searches = []
  const actions = {
    openGroupSearch: id => searches.push(id),
    beginVisit() {},
    endVisit() {},
    clearLive() {},
    earlier: (sid, cursor) => {
      const key = cursor ? `${sid}:${cursor.beforeSeq}` : sid
      earlierCalls.push(key)
      return new Promise((resolve, reject) => { deferred.set(key, { resolve, reject }) })
    },
  }

  const flush = async () => {
    await act(async () => { await delay(25) })
  }
  const renderSession = async (sessionId) => {
    await act(async () => {
      root.render(h(RealHeaderPill, {
        sessionId,
        useRoster: hook(testRoster),
        useSessions: hook(sessionsState),
        useSessionStatus: hook(new Map()),
        useSession: hook({}),
        useActivity: hook({}),
        useMemoryNews: hook({}),
        useTurnClock: hook(clockState),
        useUi: hook({}),
        useLive: hook({}),
        actions,
        showCleanHistory: true,
      }))
    })
  }

  const headMount = document.getElementById('head-mount')
  root = createRoot(headMount)
  const button = () => headMount.querySelector('button[aria-haspopup="dialog"]')
  const dialog = () => document.querySelector('[role="dialog"][data-bt-history]')
  const click = async node => { await act(async () => { node.focus(); node.click() }) }
  const checkCurrent = () => {
    assert.equal(activeScroll.textContent.trim(), 'Current part')
    assert.equal(activeScroll.scrollTop, 200)
    assert.equal(activeScroll.querySelector('.bt-earlier, [data-bt-clean-earlier]'), null)
    assert.notEqual(document.body.style.getPropertyValue('--bt-first-sep'), '')
  }

  await renderSession('p2')
  await flush()
  assert.equal(button().textContent, 'Earlier messages')
  assert.equal(button().getAttribute('aria-expanded'), 'false')
  assert.equal(dialog(), null)
  assert.deepEqual(earlierCalls, [])
  checkCurrent()

  await click(button())
  assert.deepEqual(earlierCalls, ['p2'])
  assert.equal(button().getAttribute('aria-expanded'), 'true')
  assert.equal(dialog().getAttribute('aria-modal'), 'true')
  assert.ok(dialog().querySelector('[data-bt-history-popups]'))
  assert.equal(headMount.contains(dialog()), false)
  const log = dialog().querySelector('.bt-dialog-log')
  Object.defineProperty(log, 'scrollHeight', {
    configurable: true,
    get: () => 400 + log.querySelectorAll('.bt-urow, .bt-bubble').length * 120,
  })
  await act(async () => {
    deferred.get('p2').resolve({
      items: [
        { kind: 'user', seq: 1, text: 'Earlier question from p1', time: openingAt - 120_000 },
        { kind: 'bot', seq: 2, text: 'Earlier answer from p1', time: openingAt - 110_000 },
      ],
      cursor: { part: 0, beforeSeq: 1 },
      startedAt: openingAt,
    })
  })
  assert.match(log.textContent, /Earlier question from p1/)
  assert.match(log.textContent, /Earlier answer from p1/)
  assert.equal(log.querySelector('.bt-part-line'), null, '弹窗末尾不应出现当前段的分隔线')
  assert.ok(log.scrollTop > 0)
  const observer = intersectionObservers.find(entry => entry.root === log)
  assert.ok(observer)
  log.scrollTop = 30
  const fromEnd = log.scrollHeight - log.scrollTop
  await act(async () => { observer.trigger() })
  assert.deepEqual(earlierCalls, ['p2', 'p2:1'])
  await act(async () => {
    deferred.get('p2:1').resolve({
      items: [{ kind: 'user', seq: 0, text: 'Older page message', time: openingAt - 240_000 }],
      cursor: null,
    })
  })
  assert.match(log.textContent, /Older page message/)
  assert.equal(log.scrollHeight - log.scrollTop, fromEnd)
  assert.equal(observer.disconnected, true)
  checkCurrent()

  await act(async () => { document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  await flush()
  assert.equal(dialog(), null)
  assert.equal(document.activeElement, button())
  checkCurrent()

  await renderSession('p3')
  await click(button())
  await renderSession('p4')
  assert.equal(dialog(), null)
  assert.equal(headMount.querySelectorAll('button[aria-haspopup="dialog"]').length, 1)
  assert.deepEqual(earlierCalls, ['p2', 'p2:1', 'p3'])
  await click(button())
  await act(async () => {
    deferred.get('p3').resolve({ items: [{ kind: 'user', text: 'Late p3 response' }], cursor: null })
    deferred.get('p4').reject(new Error('offline'))
  })
  assert.doesNotMatch(document.body.textContent, /Late p3 response/)
  const retry = dialog().querySelector('.bt-earlier-top button')
  assert.match(retry.textContent, /Retry/)
  await click(retry)
  assert.deepEqual(earlierCalls, ['p2', 'p2:1', 'p3', 'p4', 'p4'])
  await act(async () => { deferred.get('p4').resolve({ items: [], cursor: null }) })
  assert.match(dialog().textContent, /No messages yet/)
  await click(dialog().querySelector('.bt-ui-dialog-close'))
  await flush()
  assert.equal(dialog(), null)
  checkCurrent()

  await click(button())
  assert.deepEqual(earlierCalls, ['p2', 'p2:1', 'p3', 'p4', 'p4', 'p4'])
  assert.doesNotMatch(dialog().textContent, /No messages yet/)
  await renderSession('other-bot')
  assert.equal(button(), null)
  assert.equal(dialog(), null)
  await act(async () => { deferred.get('p4').resolve({ items: [{ kind: 'user', text: 'Late p4 response' }], cursor: null }) })
  assert.doesNotMatch(document.body.textContent, /Late p4 response/)

  await renderSession('room-clean')
  const search = headMount.querySelectorAll('.bt-head-search')
  assert.equal(search.length, 1)
  await click(search[0])
  assert.deepEqual(searches, ['room-old'])
  assert.equal(dialog(), null)
  assert.equal(earlierCalls.length, 6)
  await click(button())
  assert.equal(earlierCalls.at(-1), 'room-clean')
  await act(async () => { deferred.get('room-clean').resolve({ items: [{ kind: 'user', text: 'Earlier group message', seq: 1 }], cursor: null }) })
  assert.match(dialog().textContent, /Earlier group message/)
  assert.equal(activeScroll.textContent.trim(), 'Current part')
  await click(dialog().closest('[data-bt-dialog-mask]'))
  await flush()
  assert.equal(dialog(), null)
  assert.equal(button().getAttribute('aria-expanded'), 'false')

  document.documentElement.setAttribute('data-dsb-desktop', '')
  await renderSession('p3')
  assert.equal(button(), null)
  document.documentElement.removeAttribute('data-dsb-desktop')
  await renderSession('p4')
  await click(button())
  await act(async () => { root.unmount(); root = null })
  assert.equal(dialog(), null)
})

test('the replacement header shares DSH\'s store and navigation injection without declaring its children again', () => {
  const store = {}
  const views = { getSnapshot: () => [{ id: 'chat' }] }
  const roster = {}
  const picked = []
  const bound = { setView: view => picked.push(view) }
  const source = { options: {},
    store,
    children: { 'conversation.session.header.actions': { kind: 'list', scope: 'session' } },
    inject: (sessionId, actions) => ({ hooks: { conversationViews: views }, selectView: view => { assert.equal(sessionId, 'a'); actions.setView(view) } }),
  }
  const own = { actions: { openMemory() {} }, hooks: { roster } }
  const options = headerNavigation([{ options: {} }, source], () => own)
  assert.equal(options.store, store)
  assert.equal(options.children, undefined)
  const injected = options.inject('a', bound)
  assert.equal(injected.hooks.conversationViews, views)
  assert.equal(injected.hooks.roster, roster)
  assert.equal(injected.actions, own.actions)
  injected.selectView('chat')
  assert.deepEqual(picked, ['chat'])
  const absent = headerNavigation([], () => own)
  assert.equal(absent.store, undefined)
  assert.deepEqual(absent.inject('a'), own)
})

test('the Bot header follows a later host header registration and releases its subscription', () => {
  const entries = []
  const listeners = new Set()
  let registrations = 0
  const slots = {
    entries: () => entries,
    subscribe: (_name, listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    register: ({ priority, store, inject }, component) => {
      registrations += 1
      const entry = { options: { priority }, store, inject, component }
      entries.push(entry)
      return () => { const at = entries.indexOf(entry); if (at !== -1) entries.splice(at, 1) }
    },
  }
  const changed = () => { for (const listener of listeners) listener() }
  const own = { hooks: {}, actions: {} }
  const stop = installHeaderNavigation(slots, () => own, HeaderPill, -100)
  assert.equal(entries[0].store, undefined)
  const store = {}
  const host = { options: { priority: 0 }, component() {}, store, inject: () => ({ selectView() {} }) }
  entries.push(host)
  changed()
  assert.equal(entries.find(entry => entry.component === HeaderPill).store, store)
  assert.equal(registrations, 2)
  changed()
  assert.equal(registrations, 2, 'the replacement does not react to its own registration')
  entries.splice(entries.indexOf(host), 1)
  changed()
  assert.equal(entries[0].store, undefined, 'a removed host releases its old navigation face')
  stop()
  assert.equal(entries.length, 0)
  assert.equal(listeners.size, 0)
})

test('installHeaderNavigation guards synchronous re-entrancy and trips circuit breaker on competing-slot storms', async () => {
  // 1. Synchronous subscriber notification inside slots.register/dispose must not recurse or over-register.
  {
    const entries = []
    const listeners = new Set()
    let registrations = 0
    const notify = () => { for (const listener of listeners) listener() }
    const slots = {
      entries: () => entries,
      subscribe: (_name, listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      register: ({ priority, store, inject }, component) => {
        registrations += 1
        const entry = { options: { priority }, store, inject, component }
        entries.push(entry)
        notify()
        return () => {
          const at = entries.indexOf(entry)
          if (at !== -1) entries.splice(at, 1)
          notify()
        }
      },
    }
    const stop = installHeaderNavigation(slots, () => ({ hooks: {}, actions: {} }), HeaderPill, -100)
    assert.equal(registrations, 1, 'self-registration notification does not recurse or re-register')
    stop()
    assert.equal(entries.length, 0)
    assert.equal(listeners.size, 0)
  }

  // 2. Infinite slot-competition loop (microtask ping-pong) trips the sliding-window breaker without throwing.
  {
    const entries = []
    const listeners = new Set()
    const warnings = []
    let registrations = 0
    let rivalSeq = 0
    let clock = 1000
    const rivalComponent = function RivalHeader() {}
    const notify = () => { for (const listener of listeners) listener() }
    const slots = {
      entries: () => entries,
      subscribe: (_name, listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      register: ({ priority, store, inject }, component) => {
        registrations += 1
        const entry = { options: { priority }, store, inject, component }
        entries.push(entry)
        // Simulate a competing plugin replacing its navigation entry on every slot mutation via microtask.
        queueMicrotask(() => {
          const idx = entries.findIndex(item => item.component === rivalComponent)
          if (idx !== -1) entries.splice(idx, 1)
          rivalSeq += 1
          entries.push({
            options: { priority: -10 },
            component: rivalComponent,
            store: { seq: rivalSeq },
            inject: () => ({ selectView() {} }),
          })
          clock += 5
          notify()
        })
        return () => {
          const at = entries.indexOf(entry)
          if (at !== -1) entries.splice(at, 1)
        }
      },
    }
    const stop = installHeaderNavigation(slots, () => ({ hooks: {}, actions: {} }), HeaderPill, -100, {
      windowMs: 1000,
      maxRegistrations: 10,
      now: () => clock,
      warn: msg => warnings.push(msg),
    })
    for (let i = 0; i < 30; i += 1) await Promise.resolve()
    // 1 initial registration + 10 re-registrations within 1000ms; the 11th trips the breaker.
    assert.equal(registrations, 11, 'breaker stops infinite microtask storm after maxRegistrations')
    assert.equal(warnings.length, 1, 'breaker logs a single warning')
    assert.match(warnings[0], /circuit breaker tripped/)
    assert.ok(entries.some(entry => entry.component === HeaderPill), 'existing registration stays mounted')
    // Further notifications stay blocked while tripped.
    notify()
    assert.equal(registrations, 11)
    assert.equal(warnings.length, 1)
    stop()
    assert.equal(entries.some(entry => entry.component === HeaderPill), false, 'cleanup removes registration')
    assert.equal(listeners.size, 0)
  }

  // 3. Legitimate slow reloads outside the sliding window do not trip the breaker, and reinstall starts clean.
  {
    const entries = []
    const listeners = new Set()
    const warnings = []
    let registrations = 0
    let clock = 0
    const slots = {
      entries: () => entries,
      subscribe: (_name, listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      register: ({ priority, store, inject }, component) => {
        registrations += 1
        const entry = { options: { priority }, store, inject, component }
        entries.push(entry)
        return () => { const at = entries.indexOf(entry); if (at !== -1) entries.splice(at, 1) }
      },
    }
    const notify = () => { for (const listener of listeners) listener() }
    const stop = installHeaderNavigation(slots, () => ({ hooks: {}, actions: {} }), HeaderPill, -100, {
      windowMs: 1000,
      maxRegistrations: 3,
      now: () => clock,
      warn: msg => warnings.push(msg),
    })
    for (let i = 1; i <= 6; i += 1) {
      clock += 500
      entries.splice(0, entries.length, ...entries.filter(e => e.component === HeaderPill))
      entries.push({ options: { priority: 0 }, component() {}, store: { reload: i }, inject: () => ({}) })
      notify()
    }
    assert.equal(warnings.length, 0, 'slow reloads outside window never trip the breaker')
    assert.equal(registrations, 7)
    stop()
  }
})

test('a group chat header mounts the approval bar in the top island and answers tool and computer approvals in place (#1623)', () => {
  const room = { id: 'r1', name: 'Ops', members: ['a', 'b'] }
  const groupRoster = {
    byId: { a: { id: 'a', name: 'Chief', sessionId: 'a' }, b: { id: 'b', name: 'Scout', sessionId: 'b' } },
    roomsById: { r1: room },
    bots: [], exchangeTurns: {}, questions: {},
  }
  const work = {
    rooms: {},
    approvals: [{ id: 'ap1', botId: 'a', roomId: 'r1', answerable: true, tool: 'bash', reason: 'Run check', detail: { code: 'npm test' }, at: 100 }],
  }
  const computer = {
    asks: { ca1: { id: 'ca1', botId: 'b', roomId: 'r1', sessionId: 'r1-b', appName: 'Notes', at: 200 } },
  }
  const expand = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }))
    return { ...node, children: (node.children ?? []).map(expand) }
  }
  const findAll = (node, match, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach(item => findAll(item, match, out)); return out }
    if (match(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, match, out)
    return out
  }
  const calls = []
  const actions = {
    beginVisit() {}, endVisit() {},
    toggleApproval: id => calls.push(['toggleApproval', id]),
    answerApproval: (id, choice) => { calls.push(['answerApproval', id, choice]); return Promise.resolve() },
    computerAppAnswer: (id, choice) => { calls.push(['computerAppAnswer', id, choice]); return Promise.resolve() },
  }
  const renderRoom = (uiState) => expand(HeaderPill({
    sessionId: 'r1',
    useRoster: hook(groupRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook(uiState),
    useLive: hook({}),
    useWork: hook(work),
    useComputer: hook(computer),
    actions,
  }))

  // Closed island shows the approval bar even without a Goal.
  const closed = renderRoom({ approvalOpen: null })
  const bars = findAll(closed, node => node.props?.className === 'bt-apv-bar')
  assert.equal(bars.length, 1)
  bars[0].props.onClick()
  assert.deepEqual(calls, [['toggleApproval', 'r1']])

  // Open island renders both the DSH tool approval card and the computer-use consent card in place.
  calls.length = 0
  const opened = renderRoom({ approvalOpen: 'r1' })
  const panels = findAll(opened, node => node.props?.className === 'bt-apv-panel')
  assert.equal(panels.length, 1)
  const btnText = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(btnText).join('')
    return btnText(node.children ?? node.props?.children)
  }
  const btns = findAll(panels[0], node => node.type === 'button')
  const byLabel = text => btns.find(btn => btnText(btn) === text)
  byLabel('Allow once').props.onClick()
  byLabel('This time').props.onClick()
  assert.deepEqual(calls, [
    ['answerApproval', 'ap1', 'allow'],
    ['computerAppAnswer', 'ca1', 'once'],
  ])

  // When all approvals finish while approvalOpen is still set, HeaderPill closes approvalOpen.
  const closedCalls = []
  const emptyWork = { rooms: {}, approvals: [] }
  const emptyComputer = { asks: {} }
  effects.length = 0
  expand(HeaderPill({
    sessionId: 'r1',
    useRoster: hook(groupRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook({ approvalOpen: 'r1' }),
    useLive: hook({}),
    useWork: hook(emptyWork),
    useComputer: hook(emptyComputer),
    actions: { ...actions, closeApproval: () => closedCalls.push('closeApproval') },
  }))
  const cleanups = []
  for (const run of effects) {
    try {
      const clean = run()
      if (typeof clean === 'function') cleanups.push(clean)
    } catch { /* DOM-only effects are ignored in this node harness */ }
  }
  for (const clean of cleanups) { try { clean() } catch {} }
  assert.deepEqual(closedCalls, ['closeApproval'])

  // A Bot's own chat header also mounts the approval island for background-task approvals (#783).
  calls.length = 0
  const taskWork = {
    rooms: {},
    approvals: [{ id: 'ap-task', botId: 'a', taskId: 'k_1', taskTitle: 'Deploy check', tool: 'bash', reason: 'Run deploy script', answerable: true, at: 100 }],
  }
  const renderBot = (uiState) => expand(HeaderPill({
    sessionId: 'a',
    useRoster: hook(groupRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook(uiState),
    useLive: hook({}),
    useWork: hook(taskWork),
    useComputer: hook(emptyComputer),
    actions,
  }))
  const botClosed = renderBot({ approvalOpen: null })
  const botBars = findAll(botClosed, node => node.props?.className === 'bt-apv-bar')
  assert.equal(botBars.length, 1)
  botBars[0].props.onClick()
  assert.deepEqual(calls, [['toggleApproval', 'a']])

  calls.length = 0
  const botOpened = renderBot({ approvalOpen: 'a' })
  const botPanels = findAll(botOpened, node => node.props?.className === 'bt-apv-panel')
  assert.equal(botPanels.length, 1)
  const botBtns = findAll(botPanels[0], node => node.type === 'button')
  botBtns.find(btn => btnText(btn) === 'Allow once').props.onClick()
  // One answer at a time per card: a fresh card answers the next choice.
  const againBtns = findAll(findAll(renderBot({ approvalOpen: 'a' }), node => node.props?.className === 'bt-apv-panel')[0], node => node.type === 'button')
  againBtns.find(btn => btnText(btn) === 'Reject').props.onClick()
  assert.deepEqual(calls, [
    ['answerApproval', 'ap-task', 'allow'],
    ['answerApproval', 'ap-task', 'reject'],
  ])

  // A foreground model-review request has no task id. It stays visible both without
  // background work and alongside the active-task deck, without appearing in both.
  taskWork.approvals = [
    { id: 'ap-front', botId: 'a', sessionId: 'a', tool: 'bash', reason: 'Run check', answerable: true, at: 200 },
    { id: 'ap-group', botId: 'a', sessionId: 'g', roomId: 'r1', tool: 'bash', reason: 'Group action', answerable: true, at: 210 },
  ]
  const foregroundOnly = renderBot({ approvalOpen: 'a' })
  const foregroundPanels = findAll(foregroundOnly, node => node.props?.className === 'bt-apv-panel')
  assert.equal(foregroundPanels.length, 1)
  assert.equal(findAll(foregroundPanels[0], node => String(node.props?.className ?? '').split(' ').includes('bt-approval')).length, 1, 'the group request stays out of the direct chat')
  const foregroundButtons = findAll(foregroundPanels[0], node => node.type === 'button')
  assert.ok(foregroundButtons.some(btn => btnText(btn) === 'Allow once'))

  // When a foreground approval is already drawn inline in the transcript (including under
  // a rolled-over currentPart(bot)), HeaderPill stays quiet so plugin/mobile mode never
  // shows the same approval twice.
  const rolledRoster = {
    ...groupRoster,
    byId: {
      ...groupRoster.byId,
      a: { ...groupRoster.byId.a, sessionId: 'a-part-2' },
    },
  }
  const inlineHidden = expand(HeaderPill({
    sessionId: 'a',
    useRoster: hook(rolledRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook({ approvalOpen: 'a' }),
    useLive: hook({}),
    useWork: hook(taskWork),
    useCards: hook({ 'a-part-2': { 'approval:id:ap-front': 1 } }),
    useBrowserHolds: hook({}),
    useComputer: hook(emptyComputer),
    actions,
  }))
  assert.equal(findAll(inlineHidden, node => node.props?.className === 'bt-apv-panel').length, 0)

  groupRoster.byId.a.tasks = [{ id: 'k_1', sessionId: 'task-a', title: 'Deploy check', status: 'running' }]
  taskWork.approvals.push({ id: 'ap-task', botId: 'a', taskId: 'k_1', taskTitle: 'Deploy check', tool: 'bash', answerable: true, at: 100 })
  const withBackground = renderBot({ approvalOpen: 'a' })
  assert.equal(findAll(withBackground, node => node.props?.className === 'bt-apv-bar').length, 1)
  const withBackgroundPanels = findAll(withBackground, node => node.props?.className === 'bt-apv-panel')
  assert.equal(withBackgroundPanels.length, 1)
  const labels = findAll(withBackgroundPanels[0], node => node.type === 'button').map(btn => btnText(btn))
  assert.ok(labels.includes('Allow once'))
  assert.ok(labels.includes('Reject'))
  const taskCards = findAll(withBackground, node => node.props?.className === 'bt-task-focus-card')
  assert.ok(taskCards.every(card => !JSON.stringify(card).includes('ap-front')), 'the foreground request is not duplicated in the task deck')
})

test('HeaderPill mounts MemberWorkIslandPod inside DynamicIsland for Bot away work and group members without duplicating approvals', () => {
  const expand = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') return expand(node.type({ ...(node.props ?? {}), children: node.children }))
    return { ...node, children: (node.children ?? []).map(expand) }
  }
  const findAll = (node, pred, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
    if (pred(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, pred, out)
    return out
  }
  const teamRoster = {
    byId: {
      a: { id: 'a', name: 'agy1', sessionId: 'a' },
      b: { id: 'b', name: 'Builder-3', sessionId: 'b' },
    },
    roomsById: {
      r1: { id: 'r1', name: '#日常缺陷池', members: ['a', 'b'] },
    },
    bots: [],
    exchangeTurns: {},
    questions: {},
  }
  const calls = []
  const actions = {
    beginVisit() {},
    endVisit() {},
    openSession: id => calls.push(['openSession', id]),
    openGroupActivity: (...args) => calls.push(['openGroupActivity', ...args]),
    showDetails: id => calls.push(['showDetails', id]),
    toggleApproval: id => calls.push(['toggleApproval', id]),
  }
  const render = (sessionId, work) => expand(HeaderPill({
    sessionId,
    useRoster: hook(teamRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook({}),
    useLive: hook({}),
    useWork: hook(work),
    useComputer: hook({ asks: {} }),
    actions,
  }))

  // 1. Bot DM: working in a group renders MemberWorkIslandPod inside DynamicIsland (no composer pill).
  const dmTree = render('a', {
    bots: { a: { since: 100, roomId: 'r1' } },
    rooms: { r1: [{ botId: 'a', since: 100 }] },
    approvals: [],
  })
  const dmBars = findAll(dmTree, node => String(node.props?.className ?? '').includes('bt-mw-island-bar'))
  assert.equal(dmBars.length, 1)
  assert.equal(dmBars[0].props['data-member-island'], 'dm')
  assert.equal(dmBars[0].props['aria-label'], 'in #日常缺陷池 · Thinking about it…')
  dmBars[0].props.onClick()
  assert.deepEqual(calls, [['openSession', 'r1']])

  // 2. Bot DM: running its own DM hides the away-work pod.
  const dmBusyTree = render('a', {
    bots: { a: { since: 200 } },
    rooms: { r1: [{ botId: 'a', since: 100 }] },
    approvals: [],
  })
  assert.equal(findAll(dmBusyTree, node => String(node.props?.className ?? '').includes('bt-mw-island-bar')).length, 0)

  // 3. Group chat: approval stays above member work in DynamicIsland and is never duplicated.
  calls.length = 0
  const roomTree = render('r1', {
    bots: {},
    rooms: { r1: [{ botId: 'b', since: 300, tool: 'edit' }] },
    approvals: [{ id: 'ap-1', botId: 'a', roomId: 'r1', tool: 'bash', answerable: true, at: 250 }],
  })
  const podBars = findAll(roomTree, node => {
    const cls = String(node.props?.className ?? '')
    return cls === 'bt-apv-bar' || cls.includes('bt-mw-island-bar')
  })
  assert.equal(podBars.length, 2)
  assert.equal(podBars[0].props.className, 'bt-apv-bar', 'approvals sit above member work in DynamicIsland')
  assert.ok(podBars[1].props.className.includes('bt-mw-island-bar'))
  assert.equal(podBars[1].props['aria-label'], 'Builder-3 · Writing changes…')
  podBars[1].props.onClick()
  assert.deepEqual(calls, [['openGroupActivity', 'r1', 'b', 300, false]])
})
