import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// jsdom comes from the harness that test/harness-resolve.mjs found, like the dsh packages.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './src/client/queue-dock.js'",
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useState: initial => [initial, () => {}],
  useMemo: make => make(), useRef: current => ({ current }), useId: () => 'id',
}
const dom = new JSDOM('<!doctype html><body></body>')
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  document: dom.window.document,
  window: { matchMedia: () => ({ matches: false }) },
  require: name => (name === 'react' ? react : {}),
})
const { QueueDock } = module.exports

const row = (id, kind, text) => ({ id, source: { kind }, content: [{ type: 'text', text }] })

const dock = (nextTurn, { running = false, pendingSubmissions = [] } = {}) => QueueDock({
  useSession: selector => selector({ running, pendingSubmissions, subagent: null }),
  useProjection: () => ({ 'next-turn': nextTurn }),
  updateQueue: async () => ({ ok: true }),
  loadImage: async () => 'about:blank',
  actions: { reportError: () => {} },
})

// The stub tree holds element objects, function components unevaluated; walk it
// for one class or text leaf.
function collect(node, found = { rows: [], texts: [] }) {
  if (node === null || node === undefined || typeof node === 'boolean') return found
  if (typeof node === 'string' || typeof node === 'number') { found.texts.push(String(node)); return found }
  if (Array.isArray(node)) { for (const item of node) collect(item, found); return found }
  if (typeof node !== 'object') return found
  if (typeof node.type === 'function') { collect(node.type(node.props), found); return found }
  if (node.type === 'button') found.buttons?.push(node)
  if (typeof node.props?.className === 'string' && node.props.className.split(' ').includes('bt-queue-row')) found.rows.push(node)
  collect(node.props?.children, found)
  return found
}

test('team deliveries in the queue never draw as the user’s own rows (#663)', () => {
  const tree = dock([
    row('u1', 'user', 'ship it when you can'),
    row('b1', 'bot', '[Reply from Writer]\ndone'),
    row('b2', 'bot', '[Group post from Tester]\nlooks fine'),
  ])
  const { rows, texts } = collect(tree)
  assert.equal(rows.length, 1)
  assert.ok(texts.includes('ship it when you can'))
  assert.ok(!texts.some(text => text.includes('[Reply from') || text.includes('[Group post from')))
})

test('a queue of only Bot mail renders nothing', () => {
  const tree = dock([row('b1', 'bot', '[Reply from Writer]\ndone')])
  assert.equal(tree, null)
})

test('私聊回执显示来源和任务号，只能打开双方记录，不计入用户队列', () => {
  const opened = []
  const chief = { id: 'a', sessionId: 'dm-a', name: 'Chief' }
  const writer = { id: 'b', sessionId: 'dm-b', name: 'Writer' }
  const roster = { ready: true, rooms: [], byId: { 'dm-a': chief, a: chief, b: writer } }
  const receipt = {
    ...row('r1', 'bot', '[Work #W524 completed by Writer]内部正文'),
    source: { kind: 'bot', form: 'relay', role: 'reply', senderSessionId: 'b', replyTo: 'task-524', workRef: 'W524', coordWorkId: 'fg:a' },
  }
  const render = (nextTurn, nextStep = [], sessionId = 'dm-a') => collect(module.exports.SessionQueueDock({
    sessionId,
    useSession: selector => selector({ running: true, pendingSubmissions: [], subagent: null }),
    useRoster: selector => selector(roster),
    useSessionQueues: selector => selector({}),
    useProjection: () => ({ 'next-turn': nextTurn, 'next-step': nextStep }),
    updateQueue: () => assert.fail('不能对回执执行用户队列操作'),
    actions: { openExchange: (...ids) => opened.push(ids) },
  }), { rows: [], texts: [], buttons: [] })
  const only = render([receipt])
  assert.equal(only.rows.length, 0)
  assert.match(only.texts.join(' '), /Writer/)
  assert.match(only.texts.join(' '), /#W524/)
  assert.ok(only.texts.includes('Queued'))
  assert.doesNotMatch(only.texts.join(' '), /内部正文/)
  assert.equal(only.buttons.length, 1)
  only.buttons[0].props.onClick()
  assert.deepEqual(opened, [['a', 'b']])
  const mixed = render([row('u1', 'user', '私聊输入'), row('u2', 'schedule', '稍后发送')], [receipt])
  assert.ok(mixed.texts.includes('2 queued messages'))
  assert.match(mixed.texts.join(' '), /#W524/)
  assert.ok(mixed.texts.includes('Steer'))
  assert.ok(!mixed.texts.includes('Queued'))
  const direct = { ...receipt, source: { ...receipt.source, coordWorkId: undefined, work: 'fg:a' } }
  assert.match(render([direct]).texts.join(' '), /#W524/)
  const both = render([receipt], [receipt])
  assert.equal(both.buttons.length, 1)
  assert.ok(both.texts.includes('Steer'))
  assert.ok(!both.texts.includes('Queued'))
  assert.deepEqual(render([receipt], [], 'a').texts, [])
  assert.deepEqual(render([]).texts, [])
  for (const change of [{ role: 'request' }, { roomId: 'g' }, { work: 'hidden' }, { work: 'fg:c' }, { coordWorkId: 'fg:c' }, { senderSessionId: 'unknown' }]) {
    assert.deepEqual(render([{ ...receipt, source: { ...receipt.source, ...change } }]).texts, [])
  }
})

test('the count names only the user’s queued sends', () => {
  const tree = dock([
    row('u1', 'user', 'first'),
    row('u2', 'schedule', 'second, scheduled'),
    row('b1', 'bot', '[Message from Writer]\nnew task'),
  ])
  const { texts } = collect(tree)
  assert.ok(texts.includes('2 queued messages'))
})

test('a user send still in flight shows as sending', () => {
  const tree = dock([], { pendingSubmissions: [{ requestId: 'r1', placement: 'queued', text: 'on its way', attachments: [] }] })
  const { rows, texts } = collect(tree)
  assert.equal(rows.length, 1)
  assert.ok(texts.includes('Sending…'))
})

test('the session dock only draws host-projected group rows, never native rows or pending echoes', () => {
  const SessionQueueDock = module.exports.SessionQueueDock ?? QueueDock
  const group = { id: 'room', sessionId: 'relay', ownParts: ['old-relay'], parts: ['member', 'old-member'] }
  const roster = { ready: true, rooms: [group], byId: {}, agentOf: {} }
  const raw = row('reminder', 'schedule', 'private reminder purpose')
  let nativeReads = 0
  const render = (sessionId, queues, snapshot = roster, pendingSubmissions = [], subagent = null) => collect(SessionQueueDock({
    sessionId,
    useProjection: () => { nativeReads++; return { 'next-turn': [raw] } },
    useSession: selector => selector({ running: true, pendingSubmissions, subagent }),
    useRoster: selector => selector(snapshot),
    useSessionQueues: selector => selector(queues),
    updateQueue: async () => ({ ok: true }),
    actions: { reportError: () => {} },
  }))

  for (const sessionId of ['relay', 'old-relay', 'member', 'old-member']) {
    assert.deepEqual(render(sessionId, undefined).texts, [])
    assert.deepEqual(render(sessionId, {}).texts, [])
    assert.deepEqual(render(sessionId, { [sessionId]: [row('reminder', 'schedule', '[hidden until vault unlocks]')] }).texts, ['[hidden until vault unlocks]'])
    const masked = render(sessionId, { [sessionId]: [row('reminder', 'schedule', '[secret]')] })
    assert.deepEqual(masked.texts, ['[secret]'])
    assert.equal(masked.rows[0].props.key, raw.id)
    assert.deepEqual(render(sessionId, undefined, roster, [{ placement: 'queued', requestId: 'pending', text: 'private pending echo' }]).texts, [])
  }
  assert.deepEqual(render('member', undefined, { ready: false }).texts, [])
  assert.deepEqual(render('child', undefined, { ...roster, agentOf: { child: 'agent' } }, [], { address: { parentSessionId: 'member' } }).texts, [])
  assert.equal(nativeReads, 0)
  assert.deepEqual(render('private', {}, { ...roster, byId: { private: { id: 'private' } } }).texts, [raw.content[0].text])
  assert.equal(nativeReads, 1)
})

test('idle queued row enables the send button and dispatches kind=send instead of trapping the user', async () => {
  const calls = []
  const findButtons = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const item of node) findButtons(item, out); return out }
    if (typeof node.type === 'function') return findButtons(node.type(node.props), out)
    if (node.type === 'button') out.push(node)
    return findButtons(node.props?.children, out)
  }

  const idleTree = QueueDock({
    useSession: selector => selector({ running: false, pendingSubmissions: [], subagent: null }),
    useProjection: () => ({ 'next-turn': [row('u1', 'user', 'stuck while idle')] }),
    updateQueue: async (itemId, action) => { calls.push({ itemId, action }); return { ok: true } },
    loadImage: async () => 'about:blank',
    actions: { reportError: () => {} },
  })
  const idleSendBtn = findButtons(idleTree).find(btn => btn.props['aria-label'] === 'Send queued message')
  assert.ok(idleSendBtn, 'idle queued row renders an enabled Send queued message button')
  assert.equal(idleSendBtn.props.disabled, false, 'send button must NOT be disabled while idle')
  assert.notEqual(idleSendBtn.props.title, 'Only while a turn is running')
  idleSendBtn.props.onClick()
  await Promise.resolve()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ itemId: 'u1', action: { kind: 'send' } }])

  const runningTree = QueueDock({
    useSession: selector => selector({ running: true, pendingSubmissions: [], subagent: null }),
    useProjection: () => ({ 'next-turn': [row('u2', 'user', 'while running')] }),
    updateQueue: async (itemId, action) => { calls.push({ itemId, action }); return { ok: true } },
    loadImage: async () => 'about:blank',
    actions: { reportError: () => {} },
  })
  const runningSteerBtn = findButtons(runningTree).find(btn => btn.props['aria-label'] === 'Steer queued message')
  assert.ok(runningSteerBtn, 'running queued row keeps Steer queued message label')
  assert.equal(runningSteerBtn.props.disabled, false)
  runningSteerBtn.props.onClick()
  await Promise.resolve()
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), { itemId: 'u2', action: { kind: 'steer' } })

  // Idle send returning session/steer-unavailable surfaces the failure notice instead of swallowing it.
  const reported = []
  const blockedTree = QueueDock({
    useSession: selector => selector({ running: false, pendingSubmissions: [], subagent: null }),
    useProjection: () => ({ 'next-turn': [row('u3', 'user', 'blocked by switch')] }),
    updateQueue: async () => ({ ok: false, error: { code: 'session/steer-unavailable' } }),
    loadImage: async () => 'about:blank',
    actions: { reportError: err => reported.push(err.message) },
  })
  findButtons(blockedTree).find(btn => btn.props['aria-label'] === 'Send queued message').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reported.length, 1, 'idle send steer-unavailable must report an error notice')

  // Group room dock keeps arrow-up disabled while idle (`canSendIdle: false`).
  const SessionQueueDock = module.exports.SessionQueueDock
  const roomRoster = { ready: true, rooms: [{ id: 'room', sessionId: 'relay', ownParts: [], parts: [] }], byId: {}, agentOf: {} }
  const roomTree = SessionQueueDock({
    sessionId: 'relay',
    useProjection: () => ({ 'next-turn': [] }),
    useSession: selector => selector({ running: false, pendingSubmissions: [], subagent: null }),
    useRoster: selector => selector(roomRoster),
    useSessionQueues: selector => selector({ relay: [row('r1', 'user', 'group queued')] }),
    updateQueue: async () => ({ ok: true }),
    actions: { reportError: () => {} },
  })
  const roomBtn = findButtons(roomTree).find(btn => btn.props['aria-label'] === 'Steer queued message')
  assert.ok(roomBtn, 'group room keeps Steer queued message label while idle')
  assert.equal(roomBtn.props.disabled, true, 'group room keeps steer button disabled while idle')
  assert.equal(roomBtn.props.title, 'Only while a turn is running')
})
