import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { format } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { LocalJobRegistry } from '@deepseek-ai/dsh-jobs-local'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { answerSender } from '../src/host/turns.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installLedger, bookFile, parseBook } from '../src/host/ledger.js'
import weixin from '../src/host/im/platforms/weixin.js'
import { fakeContext } from './fake-ctx.js'

const tempHomes = []
after(() => {
  for (const dir of tempHomes) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})
const tempHome = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempHomes.push(dir)
  return dir
}

const textOf = content => (Array.isArray(content) ? content.map(block => block?.text ?? '').join('\n') : String(content ?? ''))
const textBlock = text => [{ type: 'text', text }]
const assistantText = text => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } })

const settle = async (check, ms = 4000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(10)
  assert.ok(check(), label)
}

function makeTeam(over = {}) {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
      c: { id: 'c', name: 'Reviewer', role: 'QA', sessionId: 'dm-c', createdAt: 3 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: {},
    questions: {},
    prefs: {},
    revision: 0,
    ...over,
  }
}

async function startHost(t, { home: existingHome, team, logs = new Map(), flushImpl, archiveCalls = [] } = {}) {
  const ownsHome = existingHome === undefined
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-durability-'))
  const workDir = join(home, 'workspace')
  mkdirSync(workDir, { recursive: true })
  if (team !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const ctx = fakeContext()
  const agents = new Map()
  let seq = 0
  let nextCreated = 0

  const makeAgent = (id) => {
    const calls = []
    const events = []
    const session = {
      id,
      get seq() { return events.length },
      header: { cwd: workDir },
      requestHeader: () => ({ cwd: workDir, config: { provider: 'mock', model: 'mock-1' } }),
      snapshotEvents: () => [...events],
    }
    const inbox = {
      nextStep: [],
      nextTurn: [],
      prepend(queue, msg) {
        if (msg?.id !== undefined && [...this.nextStep, ...this.nextTurn].some(item => item?.id === msg.id)) {
          throw new Error(`message "${msg.id}" is already pending`)
        }
        ;(queue === 'next-step' ? this.nextStep : this.nextTurn).unshift(msg)
      },
      append(queue, msg) {
        if (msg?.id !== undefined && [...this.nextStep, ...this.nextTurn].some(item => item?.id === msg.id)) {
          throw new Error(`message "${msg.id}" is already pending`)
        }
        ;(queue === 'next-step' ? this.nextStep : this.nextTurn).push(msg)
      },
      remove(msgId) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(item => item?.id === msgId)
          if (at !== -1) {
            const [removed] = list.splice(at, 1)
            for (const listener of ctx.listeners.get('agent/inbox/discarded') ?? []) listener({ agent, message: removed })
            return true
          }
        }
        return false
      },
    }
    const agent = {
      id,
      session,
      status: 'idle',
      calls,
      inbox,
      send(message, target = 'next-turn', wake = true) {
        calls.push([wake ? (target === 'next-step' ? 'steer' : 'followup') : 'inject', message])
        inbox.append(target, message)
      },
      followup(message) {
        calls.push(['followup', message])
        inbox.append('next-turn', message)
      },
      steer(message) {
        calls.push(['steer', message])
        inbox.append('next-step', message)
      },
      inject(message) {
        calls.push(['inject', message])
        inbox.append('next-step', message)
      },
      cancel(cause) { calls.push(['cancel', cause]) },
      async whenIdle() {},
      async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
    }
    agents.set(id, agent)
    return agent
  }

  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      resolveByPath: async () => ({ id: 'w1', path: workDir }),
      create: async path => ({ id: 'w1', path }),
      archiveSession: async (sid, opts) => { archiveCalls.push({ sid, opts }) },
    },
    sessionController: {
      create: async () => {
        const sid = `created-${++nextCreated}`
        makeAgent(sid)
        return { sessionId: sid }
      },
      fork: async () => {
        const sid = `fork-${++nextCreated}`
        makeAgent(sid)
        return { sessionId: sid }
      },
      resolveAgent: async sessionId => ({ agent: agents.get(sessionId) ?? makeAgent(sessionId) }),
      selectModel: async () => {},
      page: async ({ address }) => {
        const sid = address?.sessionId ?? address?.childSessionId
        const list = logs.get(sid) ?? agents.get(sid)?.session?.snapshotEvents?.() ?? []
        return { records: list.map((event, idx) => ({ event: { seq: idx + 1, ...event } })), hasMore: false }
      },
      inspect: async sessionId => ({ events: logs.get(sessionId) ?? agents.get(sessionId)?.session?.snapshotEvents?.() ?? [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async session => (flushImpl ? flushImpl(session) : undefined),
      get: id => (agents.get(id) ?? makeAgent(id)).session,
    },
  })
  ctx.get = key => (key === 'agents' ? agents : undefined)

  const rt = createRuntime(ctx, { home })
  const stop = async () => {
    await ctx.dispose()
    if (ownsHome) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  t.after(stop)

  const emit = (id, type, data) => {
    const agent = agents.get(id) ?? makeAgent(id)
    const event = { type, seq: ++seq, time: Date.now(), data }
    agent.session.snapshotEvents = ((prev, ev) => () => [...prev(), ev])(agent.session.snapshotEvents, event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(agent.session, event)
    }
  }
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const call = async (endpoint, payload) => (await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  await rt.load()
  return { home, workDir, ctx, rt, agents, makeAgent, emit, tool, call, routes, stop }
}

// Real DSH ReactLoopAgent rig for testing agent/pre-step deterministic ordering.
async function createRealAgentRig(t, { streamHandler, team = makeTeam(), hasDshClock = false, mainProvider = 'test' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-durability-real-'))
  const workDir = join(home, 'workspace')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const root = new Context()
  await mountAgentLoopTestDependencies(root)

  class TestAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      yield* streamHandler(options)
    }
  }

  root.llm.registerAdapter(mainProvider === 'test' ? ['test'] : ['test', mainProvider], new TestAdapter())
  await mountAgentLoopTestHarness(root)
  // Participate in DSH `sessions.flush()` durability checkpoints so persisted note acks complete on the real ReactLoopAgent rig.
  root.on('session/flush', () => {})

  const agents = new Map()
  let nextCreated = 0
  const registerSession = async (sid) => {
    const agent = await root.agentLoop.create(SessionId(sid), {
      provider: sid === 'dm-a' ? mainProvider : 'test',
      model: 'mock',
      cwd: workDir,
    })
    agents.set(sid, agent)
    return agent
  }
  for (const bot of Object.values(team.bots)) await registerSession(bot.sessionId ?? bot.id)

  const ctx = fakeContext({
    services: {
      agents: root.agents,
      llm: root.llm,
      sessions: root.sessions,
      tools: root.tools,
      workspaceRegistry: {
        get: () => ({ id: 'w1', path: workDir }),
        list: () => [{ id: 'w1', path: workDir }],
        resolveByPath: async () => ({ id: 'w1', path: workDir }),
        create: async path => ({ id: 'w1', path }),
        archiveSession: async () => {},
      },
      sessionController: {
        create: async () => {
          const sid = `created-${++nextCreated}`
          await registerSession(sid)
          return { sessionId: sid }
        },
        fork: async () => {
          const sid = `fork-${++nextCreated}`
          await registerSession(sid)
          return { sessionId: sid }
        },
        resolveAgent: async sid => ({ agent: agents.get(sid) ?? root.agents.get(sid) ?? await registerSession(sid) }),
        selectModel: async () => {},
        page: async () => ({ records: [], hasMore: false }),
        inspect: async sid => ({ events: (agents.get(sid) ?? root.agents.get(sid))?.session?.snapshotEvents?.() ?? [] }),
      },
      sessionTitle: { rename: async () => {} },
      ...(hasDshClock ? { sessionProjections: { stateOf: (_session, key) => (key === 'timeContext' ? {} : undefined) } } : {}),
    },
  })
  Object.assign(ctx, {
    agents: root.agents,
    llm: root.llm,
    sessions: root.sessions,
    tools: root.tools,
    workspaceRegistry: ctx.get('workspaceRegistry'),
    sessionController: ctx.get('sessionController'),
    sessionTitle: ctx.get('sessionTitle'),
  })

  root.on('session/event', (session, event) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, event)
    }
  })
  for (const evName of ['agent/inbox/inserted', 'agent/inbox/claimed', 'agent/inbox/discarded']) {
    root.on(evName, (payload) => {
      for (const listener of ctx.listeners.get(evName) ?? []) listener(payload)
    })
  }
  root.on('agent/pre-step', async (payload, next) => {
    const chain = ctx.listeners.get('agent/pre-step') ?? []
    const run = index => (index < chain.length ? chain[index](payload, () => run(index + 1)) : next())
    return run(0)
  })

  const rt = createRuntime(ctx, { home })
  for (const def of rt.teamTools) root.tools.register(def)

  t.after(async () => {
    await ctx.dispose()
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  await rt.load()

  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: agents.get(sessionId) })
  return { home, root, ctx, rt, agents, registerSession, tool }
}

async function createReplyRig(t, { mainProvider, writerGate } = {}) {
  const steps = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()]
  const calls = []
  const rig = await createRealAgentRig(t, {
    mainProvider,
    async *streamHandler(options) {
      if (options.sessionId === 'dm-a') {
        const index = calls.length
        calls.push(options.messages.filter(m => m.role === 'user').map(m => textOf(m.content)).join('\n'))
        if (steps[index]) await steps[index].promise
        if (index < 2) {
          const delegate = index === 0 && writerGate !== undefined
          const name = delegate ? 'delegate_work' : 'list_bots'
          const args = delegate ? { to: 'Writer', goal: '核对清单', request_id: 'check-list' } : {}
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `check-${index}`, name, arguments: JSON.stringify(args) } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
      }
      if (options.sessionId === 'dm-b' && writerGate) await writerGate.promise
      const text = options.sessionId === 'dm-b' ? 'WRITER_RESULT' : '已核对'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  return { ...rig, steps, calls }
}

for (const staleCli of [false, true]) {
  test(`${staleCli ? '本地 CLI 切回模型' : '普通模型'}调用 delegate_work 后默认当轮读取回执，用户排队输入留到下一轮`, async (t) => {
    const writerGate = Promise.withResolvers()
    const { rt, agents, steps, calls } = await createReplyRig(t, { writerGate })
    const main = agents.get('dm-a')
    const db = rt.coordDb
    if (staleCli) {
      const { workId } = rt.ensureForegroundWorkForBot('a')
      db.rebindSession(workId, 'previous-cli', { executionKind: 'local_cli' })
      db.rebindSession(workId, main.id)
    }
    assert.equal(rt.extraView().defaults.botReplyMode, 'steer')
    const send = id => main.followup({ id, role: 'user', content: textBlock(id), source: { kind: 'user' } })
    try {
      send('START')
      steps[0].resolve()
      await settle(() => calls.length === 2)
      assert.equal(db.getForegroundWork('a').executionKind, staleCli ? 'local_cli' : 'dsh')
      assert.equal(rt.localAgentCapability('a').executionKind, 'dsh')
      assert.doesNotMatch(calls[1], /WRITER_RESULT/)
      send('QUEUED_USER')
      writerGate.resolve()
      await settle(() => [...main.inbox.nextStep, ...main.inbox.nextTurn].some(m => m.source?.role === 'reply'))
      const receipt = main.inbox.nextStep.find(m => m.source?.role === 'reply')
      assert.ok(receipt?.source.coordDeliveryKey)
      assert.equal(receipt.source.coordWorkId, 'fg:a')
      assert.deepEqual(main.inbox.nextTurn.map(m => m.id), ['QUEUED_USER'])
      assert.equal(calls.length, 2)
      steps[1].resolve()
      await settle(() => calls.length === 3)
      assert.equal(calls[2].split('WRITER_RESULT').length, 2)
      assert.doesNotMatch(calls[2], /QUEUED_USER/)
      assert.equal(rt.hasActiveSessionClaim(main.id), false)
      assert.equal(db.listInbox('fg:a', { unreadOnly: true, includeNotes: false }).length, 0)
      steps[2].resolve()
      await main.whenIdle()
      assert.equal(calls.length, 4)
      assert.match(calls[3], /QUEUED_USER/)
      const events = main.session.snapshotEvents()
      assert.deepEqual(events.filter(e => e.type === 'tool/call').map(e => e.data.name), ['delegate_work', 'list_bots'])
      assert.equal(events.filter(e => e.type === 'turn/start').length, 2)
      assert.equal(events.filter(e => e.type === 'user/message' && e.data.source?.coordDeliveryKey === receipt.source.coordDeliveryKey).length, 1)
    } finally {
      writerGate.resolve()
      for (const step of steps) step.resolve()
    }
  })
}

test('普通模型被本私聊的后台工具唤起后，连续两份回执当轮各读一次，排队的用户消息留到下一轮', async (t) => {
  const done = Promise.withResolvers()
  const steps = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()]
  const calls = []
  const { root, rt, agents } = await createRealAgentRig(t, {
    async *streamHandler(options) {
      const index = calls.length
      calls.push(options.messages.filter(m => m.role === 'user').map(m => textOf(m.content)).join('\n'))
      // 首轮启动后台工具并结束。后续请求由 DSH 的完成通知唤起。
      if (steps[index - 2]) await steps[index - 2].promise
      if (index === 0 || index === 2 || index === 3) {
        const name = index === 0 ? 'start_check' : 'list_bots'
        const id = `check-${index}`
        yield { type: 'block-start', index: 0, blockType: 'tool-call', id, name }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '已记录' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '已记录' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const main = agents.get('dm-a')
  await root.plugin(LocalJobRegistry)
  await root.plugin(toolJobs, { completionDelivery: 'wakeup' })
  await new Promise(resolve => root.inject(['jobs'], resolve))
  root.tools.register(defineTool({
    name: 'start_check', description: '启动后台核对', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
    execute: async (_args, exec) => root.jobs.start({
      owner: exec.agent.id, kind: 'bash', label: '核对', toolCall: { callId: 'check-0', rootCallId: 'check-0' },
      run: () => ({ done: done.promise, cancel: () => done.resolve({ status: 'killed' }) }),
    }),
  }))
  const send = id => main.followup({ id, role: 'user', content: textBlock(id), source: { kind: 'user' } })
  try {
    send('START')
    await main.whenIdle()
    assert.equal(calls.length, 2)
    const registered = main.session.snapshotEvents().find(e => e.type === 'job/registered' && e.data.owner === main.id)
    assert.ok(registered?.data.jobId)
    done.resolve({ status: 'completed', result: 'CHECK_DONE' })
    await settle(() => calls.length === 3)
    const wake = main.session.snapshotEvents()
    const settled = wake.find(e => e.type === 'job/settled' && e.data.jobId === registered.data.jobId)
    assert.equal(settled?.data.status, 'completed')
    assert.ok(wake.some(e => e.seq > settled.seq && e.type === 'user/message' && e.data.source?.kind === 'tool-jobs'))
    const turn = rt.live.get(main.id).turn
    assert.equal(rt.live.get(main.id).userInput, false)
    send('QUEUED_USER')
    for (const [index, sender, name] of [[0, 'b', 'Writer'], [1, 'c', 'Reviewer']]) {
      const workId = `w_job_${sender}`
      rt.openWork(workId, { from: 'a', to: sender, fromPart: main.id, toSession: `dm-${sender}` })
      rt.closeWork(workId, name, `RESULT_${sender}`)
      await rt.kickScheduler()
      assert.equal(main.inbox.nextStep.find(m => m.source?.role === 'reply')?.source.replyTo, workId)
      assert.deepEqual(main.inbox.nextTurn.map(m => m.id), ['QUEUED_USER'])
      steps[index].resolve()
      await settle(() => calls.length === 4 + index)
      assert.equal(calls.at(-1).split(`RESULT_${sender}`).length, 2)
      assert.doesNotMatch(calls.at(-1), /QUEUED_USER/)
      assert.equal(rt.live.get(main.id).turn, turn)
      assert.equal(rt.live.get(main.id).info, undefined)
      assert.equal(rt.live.get(main.id).userInput, false)
      assert.equal(rt.hasActiveSessionClaim(main.id), false)
    }
    steps[2].resolve()
    await main.whenIdle()
    assert.equal(calls.length, 6)
    assert.match(calls[5], /QUEUED_USER/)
    const events = main.session.snapshotEvents()
    assert.equal(events.filter(e => e.type === 'turn/start').length, 3)
    assert.deepEqual(events.filter(e => e.type === 'user/message' && e.data.source?.role === 'reply').map(e => e.data.source.replyTo), ['w_job_b', 'w_job_c'])
  } finally {
    done.resolve({ status: 'killed' })
    for (const step of steps) step.resolve()
  }
})

for (const beforeStart of [true, false]) {
  test(`普通私聊在开轮${beforeStart ? '前' : '后'}写入用户消息，回执只在对应轮次插话`, async (t) => {
    const { rt, emit, makeAgent } = await startHost(t, { team: makeTeam() })
    const main = makeAgent('dm-a')
    main.status = 'running'
    const start = () => emit(main.id, 'turn/start', { turn: 1 })
    if (!beforeStart) start()
    emit(main.id, 'user/message', { id: 'start', source: { kind: 'user' }, content: textBlock('开始') })
    if (beforeStart) start()
    emit(main.id, 'step/start', { turn: 1, step: 1 })
    rt.openWork('w_private', { from: 'a', to: 'b', toSession: 'dm-b' })
    rt.closeWork('w_private', 'Writer', 'PRIVATE_RESULT')
    await rt.kickScheduler()
    const receipt = main.inbox.nextStep.shift()
    assert.equal(receipt?.source.replyTo, 'w_private')
    assert.equal(main.inbox.nextTurn.length, 0)
    emit(main.id, 'step/end', { turn: 1, step: 1 })
    emit(main.id, 'step/start', { turn: 1, step: 2 })
    emit(main.id, 'user/message', receipt)
    assert.equal(rt.live.get(main.id).info, undefined)
    assert.equal(rt.hasActiveSessionClaim(main.id), false)
    assert.deepEqual(rt.coordDb.listInbox('fg:a', { unreadOnly: true }), [])
    emit(main.id, 'step/end', { turn: 1, step: 2 })
    emit(main.id, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    emit(main.id, 'turn/start', { turn: 2 })
    emit(main.id, 'step/start', { turn: 2, step: 1 })
    emit(main.id, 'user/message', { source: { kind: 'schedule' }, content: textBlock('提醒') })
    rt.openWork('w_later', { from: 'a', to: 'c', toSession: 'dm-c' })
    rt.closeWork('w_later', 'Reviewer', 'LATER_RESULT')
    await rt.kickScheduler()
    assert.equal(main.inbox.nextStep.length, 0)
    assert.equal(main.inbox.nextTurn[0]?.source.replyTo, 'w_later')
  })
}

test('旧轮次或未紧邻开轮的用户消息不能让其他轮次提前读入回执', async (t) => {
  const { rt, emit, makeAgent } = await startHost(t, { team: makeTeam() })
  const main = makeAgent('dm-a')
  main.status = 'running'
  emit(main.id, 'user/message', { turn: 1, source: { kind: 'user' }, content: textBlock('旧消息') })
  emit(main.id, 'turn/start', { turn: 2 })
  assert.equal(rt.live.get(main.id).userInput, false)
  emit(main.id, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  emit(main.id, 'user/message', { source: { kind: 'user' }, content: textBlock('较早的私聊') })
  emit(main.id, 'user/message', { source: { kind: 'schedule' }, content: textBlock('提醒') })
  emit(main.id, 'turn/start', { turn: 3 })
  rt.openWork('w_stale', { from: 'a', to: 'b', toSession: 'dm-b' })
  rt.closeWork('w_stale', 'Writer', 'STALE_RESULT')
  await rt.kickScheduler()
  assert.equal(main.inbox.nextStep.length, 0)
  assert.equal(main.inbox.nextTurn[0]?.source.replyTo, 'w_stale')
})

test('工具完成通知与排队回执同批开启新轮时，协作投递保留到轮末', async (t) => {
  const { rt, emit, makeAgent } = await startHost(t, { team: makeTeam() })
  const main = makeAgent('dm-a')
  main.status = 'running'
  await rt.extraSettings('extra-defaults-set', { botReplyMode: 'queue' })
  emit(main.id, 'turn/start', { turn: 1 })
  emit(main.id, 'user/message', { source: { kind: 'user' }, content: textBlock('开始') })
  emit(main.id, 'tool/call', { callId: 'check', name: 'start_check' })
  emit(main.id, 'job/registered', { owner: main.id, jobId: 'job-1', toolCall: { callId: 'check' } })
  emit(main.id, 'tool/result', { callId: 'check' })
  emit(main.id, 'user/message', { source: { kind: 'tool-jobs', progress: true }, content: textBlock('background job job-1 is still running') })
  rt.openWork('w_batch', { from: 'a', to: 'b', toSession: 'dm-b' })
  rt.closeWork('w_batch', 'Writer', 'BATCH_RESULT')
  await rt.kickScheduler()
  assert.equal(main.inbox.nextTurn[0]?.source.replyTo, 'w_batch')
  emit(main.id, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit(main.id, 'job/settled', { jobId: 'job-1', status: 'completed' })
  emit(main.id, 'turn/start', { turn: 2 })
  emit(main.id, 'step/start', { turn: 2, step: 1 })
  emit(main.id, 'user/message', { source: { kind: 'bot-memory', form: 'snapshot' }, content: textBlock('记忆快照') })
  const notice = { source: { kind: 'tool-jobs' }, content: textBlock('background job job-1 finished') }
  emit(main.id, 'user/message', notice)
  assert.equal(rt.live.get(main.id).foregroundJobWake, true)
  const receipt = main.inbox.nextTurn.shift()
  emit(main.id, 'user/message', receipt)
  assert.equal(rt.live.get(main.id).info?.coordDeliveryKey, receipt.source.coordDeliveryKey)
  assert.equal(rt.hasActiveSessionClaim(main.id), true)
  emit(main.id, 'step/end', { turn: 2, step: 1 })
  emit(main.id, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await rt.kickScheduler()
  assert.equal(rt.hasActiveSessionClaim(main.id), false)
  assert.deepEqual(rt.coordDb.listInbox('fg:a', { unreadOnly: true }), [])
  emit(main.id, 'turn/start', { turn: 3 })
  emit(main.id, 'step/start', { turn: 3, step: 1 })
  emit(main.id, 'user/message', notice)
  assert.equal(rt.live.get(main.id).foregroundJobWake, false)
})

for (const kind of ['schedule', 'request']) {
  test(`后台工具通知与${kind === 'schedule' ? '定时提醒' : '独立委派'}同时开轮，不提前读取私聊回执`, async (t) => {
    const { rt, emit, makeAgent } = await startHost(t, { team: makeTeam() })
    const main = makeAgent('dm-a')
    main.status = 'running'
    emit(main.id, 'turn/start', { turn: 1 })
    emit(main.id, 'step/start', { turn: 1, step: 1 })
    emit(main.id, 'user/message', { source: { kind: 'user' }, content: textBlock('开始') })
    rt.openWork('w_private', { from: 'a', to: 'b', fromPart: main.id, toSession: 'dm-b' })
    emit(main.id, 'tool/call', { callId: 'check', name: 'start_check' })
    emit(main.id, 'job/registered', { owner: main.id, jobId: 'job-1', toolCall: { callId: 'check' } })
    emit(main.id, 'tool/result', { callId: 'check' })
    emit(main.id, 'step/end', { turn: 1, step: 1 })
    emit(main.id, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    emit(main.id, 'job/settled', { jobId: 'job-1', status: 'completed' })
    emit(main.id, 'turn/start', { turn: 2 })
    emit(main.id, 'step/start', { turn: 2, step: 1 })
    emit(main.id, 'user/message', { source: { kind: 'tool-jobs', jobId: 'job-1' }, content: textBlock('核对完毕') })
    assert.equal(rt.live.get(main.id).foregroundJobWake, true)
    const source = kind === 'schedule' ? { kind } : { kind: SOURCE_KIND, role: 'request', exchangeId: 'other', senderSessionId: 'c' }
    emit(main.id, 'user/message', { source, content: textBlock('另一项工作') })
    if (kind === 'request') assert.equal(rt.live.get(main.id).info?.exchangeId, 'other')
    rt.closeWork('w_private', 'Writer', 'PRIVATE_RESULT')
    await rt.kickScheduler()
    assert.equal(main.inbox.nextStep.length, 0)
    assert.equal(main.inbox.nextTurn[0]?.source.replyTo, 'w_private')
  })
}

test('没有本私聊启动记录的工具通知不能让委派回执插话', async (t) => {
  const { rt, agents, steps, calls } = await createReplyRig(t)
  const main = agents.get('dm-a')
  try {
    main.followup({ id: 'job', role: 'user', source: { kind: 'tool-jobs', form: 'notice' }, content: textBlock('background job missing finished') })
    await settle(() => calls.length === 1)
    rt.openWork('w_unknown', { from: 'a', to: 'b', toSession: 'dm-b' })
    rt.closeWork('w_unknown', 'Writer', 'UNKNOWN_RESULT')
    await rt.kickScheduler()
    assert.equal(main.inbox.nextTurn[0]?.source.replyTo, 'w_unknown')
    steps[0].resolve()
    steps[1].resolve()
    await settle(() => calls.length === 3)
    assert.doesNotMatch(calls[2], /UNKNOWN_RESULT/)
    steps[2].resolve()
    await main.whenIdle()
    assert.equal(calls[3].split('UNKNOWN_RESULT').length, 2)
  } finally {
    for (const step of steps) step.resolve()
  }
})

for (const [provider, configured, steer] of [
  ['local-codex-cli', 'local-codex-cli', true],
  ['local-claude-code', 'local-claude-code', true],
  ['local-gemini-cli', 'local-gemini-cli', false],
  ['local-gemini-cli', 'local-codex-cli', false],
  ['test', 'local-claude-code', false],
]) {
  test(`私聊回执按当前引擎选择${steer ? '插话' : '排队'}（会话 ${provider}，配置 ${configured}）`, async (t) => {
    const { rt, agents, tool, steps, calls } = await createReplyRig(t, { mainProvider: provider })
    const main = agents.get('dm-a')
    // 测试适配器负责模拟模型请求，本地引擎能力仍由插件按真实配置计算。
    const available = rt.isLocalAgentAvailable
    rt.isLocalAgentAvailable = route => route === provider || route === configured || available(route)
    const bot = rt.botOf('a')
    const model = `${provider}/mock`
    Object.assign(bot, { model, appliedModel: model })
    try {
      main.followup({ id: 'start', role: 'user', content: textBlock('开始'), source: { kind: 'user' } })
      await settle(() => calls.length === 1)
      assert.equal(main.model.current().provider, provider)
      // 请求发出后切换配置，模拟新引擎尚未接手当前会话的窗口。
      bot.model = `${configured}/mock`
      assert.equal(rt.localAgentCapability('a').route, configured)
      await tool('delegate_work', { to: 'Writer', goal: '核对清单' }, main.id)
      await settle(() => [...main.inbox.nextStep, ...main.inbox.nextTurn].some(m => m.source?.role === 'reply'))
      const receipt = (steer ? main.inbox.nextStep : main.inbox.nextTurn).find(m => m.source?.role === 'reply')
      assert.ok(receipt?.source.coordDeliveryKey)
      // 恢复原配置后由同一会话继续跑，已排队的结果也应按当前能力重新判断。
      bot.model = model
      const join = provider !== 'local-gemini-cli'
      steps[0].resolve()
      await settle(() => calls.length === 2)
      assert.equal(calls[1].includes('WRITER_RESULT'), join)
      steps[1].resolve()
      steps[2].resolve()
      await main.whenIdle()
      assert.equal(calls.length, join ? 3 : 4)
      assert.equal(calls.at(-1).split('WRITER_RESULT').length, 2)
      const events = main.session.snapshotEvents()
      assert.equal(events.filter(e => e.type === 'turn/start').length, join ? 1 : 2)
      assert.equal(events.filter(e => e.type === 'user/message' && e.data.source?.coordDeliveryKey === receipt.source.coordDeliveryKey).length, 1)
    } finally {
      bot.model = model
      rt.isLocalAgentAvailable = available
      for (const step of steps) step.resolve()
    }
  })
}

test('等待会话就绪期间从不支持插话的引擎切回当前模型，按入队时的能力投递', async (t) => {
  const { rt, agents, steps, calls } = await createReplyRig(t)
  const main = agents.get('dm-a')
  const bot = rt.botOf('a')
  const model = bot.model
  const ensure = rt.ensureCapabilities
  try {
    main.followup({ id: 'start', role: 'user', content: textBlock('开始'), source: { kind: 'user' } })
    await settle(() => calls.length === 1)
    rt.openWork('w_switch', { from: 'a', to: 'b', fromPart: main.id, toSession: 'dm-b' })
    bot.model = 'local-gemini-cli/mock'
    assert.equal(rt.localAgentCapability('a').supportsSteer, false)
    rt.ensureCapabilities = async (id, options) => {
      if (id === main.id && rt.hasActiveSessionClaim(id)) bot.model = model
      return ensure(id, options)
    }
    rt.closeWork('w_switch', 'Writer', 'SWITCH_RESULT')
    await rt.kickScheduler()
    assert.equal(rt.localAgentCapability('a').supportsSteer, true)
    assert.equal(main.inbox.nextStep[0]?.source.replyTo, 'w_switch')
    assert.equal(main.inbox.nextTurn.length, 0)
    steps[0].resolve()
    await settle(() => calls.length === 2)
    assert.equal(calls[1].split('SWITCH_RESULT').length, 2)
    steps[1].resolve()
    steps[2].resolve()
    await main.whenIdle()
    assert.equal(calls.length, 3)
  } finally {
    bot.model = model
    rt.ensureCapabilities = ensure
    for (const step of steps) step.resolve()
  }
})

test('旧委派直接回传在到达时插话，主 Bot 下一步只收到一次，轮末不再补发', async (t) => {
  const { rt, agents, steps, calls } = await createReplyRig(t)
  const main = agents.get('dm-a')
  try {
    main.followup({ id: 'start', role: 'user', content: textBlock('开始'), source: { kind: 'user' } })
    await settle(() => calls.length === 1)
    rt.openWork('w_direct', { from: 'a', to: 'b', fromPart: main.id, toSession: 'dm-b' })
    const asker = rt.workAsker('w_direct')
    assert.equal(answerSender(rt, 'dm-b', asker, 'DIRECT_RESULT'), true)
    await settle(() => rt.deliveredReplyOf('b', 'a', 'w_direct') !== undefined)
    const record = rt.deliveredReplyOf('b', 'a', 'w_direct')
    assert.equal(main.inbox.nextStep[0]?.source.exchangeId, record.id)
    assert.equal(main.inbox.nextTurn.length, 0)
    assert.equal(answerSender(rt, 'dm-b', asker, 'DIRECT_RESULT'), false)
    assert.equal(calls.length, 1)
    steps[0].resolve()
    await settle(() => calls.length === 2)
    assert.equal(calls[1].split('DIRECT_RESULT').length, 2)
    assert.deepEqual(rt.live.get(main.id).later, [])
    steps[1].resolve()
    steps[2].resolve()
    await main.whenIdle()
    const events = main.session.snapshotEvents()
    assert.equal(events.filter(e => e.type === 'turn/start').length, 1)
    assert.equal(events.filter(e => e.type === 'user/message' && e.data.source?.replyTo === 'w_direct').length, 1)
    assert.equal(rt.unreadOf(main.id).length, 0)
  } finally {
    for (const step of steps) step.resolve()
  }
})

test('选择排队后，私聊委派回执等当前轮结束才进入模型，且只写入一次', async (t) => {
  const { rt, agents, tool, steps, calls } = await createReplyRig(t)
  const main = agents.get('dm-a')
  await rt.extraSettings('extra-defaults-set', { botReplyMode: 'queue' })
  try {
    main.followup({ id: 'start', role: 'user', content: textBlock('开始'), source: { kind: 'user' } })
    await settle(() => calls.length === 1)
    await tool('delegate_work', { to: 'Writer', goal: '核对清单' }, main.id)
    await settle(() => main.inbox.nextTurn.some(m => m.source?.role === 'reply'))
    const queued = main.inbox.nextTurn.find(m => m.source?.role === 'reply')
    for (const index of [0, 1]) {
      steps[index].resolve()
      await settle(() => calls.length >= index + 2)
      assert.doesNotMatch(calls[index + 1], /WRITER_RESULT/)
      assert.equal(main.inbox.nextTurn[0].id, queued.id)
      assert.equal(rt.coordDb.listInbox('fg:a', { unreadOnly: true, includeNotes: false }).length, 1)
    }
    steps[2].resolve()
    await main.whenIdle()
    assert.equal(calls.length, 4)
    assert.equal(calls[3].split('WRITER_RESULT').length, 2)
    const events = main.session.snapshotEvents()
    assert.equal(events.filter(e => e.type === 'turn/start').length, 2)
    assert.equal(events.filter(e => e.type === 'user/message' && e.data.source?.coordDeliveryKey === queued.source.coordDeliveryKey).length, 1)
    assert.equal(main.inbox.nextTurn.length, 0)
    assert.equal(rt.coordDb.listInbox('fg:a', { unreadOnly: true, includeNotes: false }).length, 0)
  } finally {
    for (const step of steps) step.resolve()
  }
})

test('私聊当轮按顺序收到待核实通知和正常结果，不会自动重做或结清中断的任务', async (t) => {
  const { rt, agents, steps, calls } = await createReplyRig(t)
  const main = agents.get('dm-a')
  const db = rt.coordDb
  try {
    main.followup({ id: 'start', role: 'user', content: textBlock('开始'), source: { kind: 'user' } })
    await settle(() => calls.length === 1)
    rt.openWork('w_held', { from: 'a', to: 'b', toSession: 'dm-b' })
    rt.openWork('w_complete', { from: 'a', to: 'c', toSession: 'dm-c' })
    db.pauseWork('w_held', { status: 'needs_verification', reason: 'failed_with_interrupted_tools', detail: { interruptedTools: ['check'] } })
    rt.closeWork('w_complete', 'Reviewer', 'REVIEWER_RESULT')
    await rt.kickScheduler()
    await settle(() => main.inbox.nextStep.some(m => m.source?.role === 'reply'))
    assert.equal(calls.length, 1)
    assert.equal(db.listInbox('fg:a', { unreadOnly: true, includeNotes: false }).length, 2)
    steps[0].resolve()
    await settle(() => calls.length === 2)
    assert.match(calls[1], /interrupted[\s\S]*REVIEWER_RESULT/)
    assert.equal(db.listInbox('fg:a', { unreadOnly: true, includeNotes: false }).length, 0)
    assert.equal(db.getWork('w_held').status, 'needs_verification')
    assert.equal(db.listCalls({ childWorkId: 'w_held' })[0].status, 'open')
    steps[1].resolve()
    steps[2].resolve()
    await main.whenIdle()
    assert.equal(main.session.snapshotEvents().filter(e => e.type === 'turn/start').length, 1)
    assert.equal(calls.at(-1).split('REVIEWER_RESULT').length, 2)
    assert.equal(main.inbox.nextTurn.length, 0)
  } finally {
    for (const step of steps) step.resolve()
  }
})

test('分派方处理首份回执时，后到的中断通知和正常回执在下一步分别确认', async (t) => {
  const { rt, agents, steps, calls } = await createReplyRig(t)
  const main = agents.get('dm-a')
  const db = rt.coordDb
  try {
    rt.openWork('w_first', { from: 'a', to: 'b', toSession: 'dm-b' })
    rt.closeWork('w_first', 'Writer', 'FIRST_RESULT')
    await rt.kickScheduler()
    await settle(() => calls.length === 1)
    assert.match(calls[0], /FIRST_RESULT/)
    assert.equal(rt.hasActiveSessionClaim(main.id), true)

    rt.openWork('w_held', { from: 'a', to: 'b', toSession: 'dm-b' })
    rt.openWork('w_next', { from: 'a', to: 'c', toSession: 'dm-c' })
    db.pauseWork('w_held', { status: 'needs_verification', reason: 'failed_with_interrupted_tools' })
    rt.closeWork('w_next', 'Reviewer', 'NEXT_RESULT')
    await rt.kickScheduler()
    const unread = () => db.listInbox('fg:a', { unreadOnly: true, includeNotes: false })
    const rows = unread()
    assert.deepEqual(rows.map(row => row.payload.replyTo), ['w_held', 'w_next'])
    steps[0].resolve()
    await settle(() => calls.length === 2)
    assert.match(calls[1], /FIRST_RESULT[\s\S]*interrupted[\s\S]*NEXT_RESULT/)
    assert.deepEqual(unread(), [])
    assert.equal(rt.hasActiveSessionClaim(main.id), true)
    steps[1].resolve()
    steps[2].resolve()
    await main.whenIdle()
    const events = main.session.snapshotEvents()
    assert.equal(events.filter(event => event.type === 'turn/start').length, 1)
    const replies = events.filter(event => event.type === 'user/message' && event.data.source?.coordExactSeq !== undefined)
    assert.deepEqual(replies.map(event => event.data.source.coordExactSeq), rows.map(row => row.seq))
    assert.equal(db.getWork('w_held').status, 'needs_verification')
    assert.equal(db.listCalls({ childWorkId: 'w_held' })[0].status, 'open')
    assert.equal(rt.hasActiveSessionClaim(main.id), false)
  } finally {
    for (const step of steps) step.resolve()
  }
})

test('私聊委派回执在审批结束后进入当前轮，手动排队的输入保持原位', async (t) => {
  const rig = await createReplyRig(t)
  const { rt, agents, steps, calls } = rig
  const main = agents.get('dm-a')
  const send = id => main.followup({ id, role: 'user', content: textBlock(id), source: { kind: 'user' } })
  const unread = () => rt.coordDb.listInbox('fg:a', { unreadOnly: true, includeNotes: false })
  const waitsForApproval = rt.waitsForApproval
  try {
    send('START')
    await settle(() => calls.length === 1)
    const turn = rt.live.get(main.id).turn
    send('QUEUED_USER')
    rt.waitsForApproval = id => id === main.id || waitsForApproval(id)
    await rig.tool('delegate_work', { to: 'Writer', goal: '核对清单' }, main.id)
    await settle(() => main.inbox.nextTurn.some(m => m.source?.role === 'reply'))
    const queued = main.inbox.nextTurn.find(m => m.source?.role === 'reply')
    assert.equal(queued.source.coordWorkId, 'fg:a')
    assert.match(textOf(queued.content), /WRITER_RESULT/)
    steps[0].resolve()
    await settle(() => calls.length >= 2)
    assert.doesNotMatch(calls[1], /WRITER_RESULT|QUEUED_USER/)
    assert.equal(unread().length, 1)
    assert.deepEqual(main.inbox.nextTurn.map(m => m.id), ['QUEUED_USER', queued.id])

    rt.waitsForApproval = waitsForApproval
    steps[1].resolve()
    await settle(() => calls.length >= 3)
    assert.equal(rt.live.get(main.id).turn, turn)
    assert.equal(calls[2].split('WRITER_RESULT').length, 2)
    assert.doesNotMatch(calls[2], /QUEUED_USER/)
    assert.deepEqual(main.inbox.nextTurn.map(m => m.id), ['QUEUED_USER'])
    assert.equal(unread().length, 0)
    assert.equal(rt.hasActiveSessionClaim(main.id), false)
    steps[2].resolve()
    await main.whenIdle()
    await rt.kickScheduler()
    assert.equal(calls.length, 4)
    assert.match(calls[3], /QUEUED_USER/)
    const events = main.session.snapshotEvents()
    assert.equal(events.filter(e => e.type === 'turn/start').length, 2)
    const receipts = events.filter(e => e.type === 'user/message' && e.data.source?.coordDeliveryKey === queued.source.coordDeliveryKey)
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].data.id ?? receipts[0].data.message?.id, queued.id)
  } finally {
    rt.waitsForApproval = waitsForApproval
    for (const step of steps) step.resolve()
  }
})

async function nextReplyStep(ctx, agent, messages = [], signal = new AbortController().signal) {
  const payload = { agent, step: 2, messages, signal }
  const chain = ctx.listeners.get('agent/pre-step')
  const run = index => (index < chain.length ? chain[index](payload, () => run(index + 1)) : { kind: 'enter', messages })
  const decision = await run(0)
  return decision.messages.filter(message => message.source?.role === 'reply')
}

test('首份协作回执已经排队时，第二份保持未读并在首份写入后进入同一轮', async (t) => {
  const { rt, ctx, emit, makeAgent } = await startHost(t, { team: makeTeam() })
  const main = makeAgent('dm-a')
  rt.openWork('w_writer', { from: 'a', to: 'b', toSession: 'dm-b' })
  rt.openWork('w_reviewer', { from: 'a', to: 'c', toSession: 'dm-c' })
  main.status = 'running'
  emit(main.id, 'turn/start', { turn: 1 })
  emit(main.id, 'user/message', { id: 'start', source: { kind: 'user' }, content: textBlock('开始') })
  const waitsForApproval = rt.waitsForApproval
  rt.waitsForApproval = id => id === main.id || waitsForApproval(id)
  rt.closeWork('w_writer', 'Writer', '首份结果')
  await rt.kickScheduler()
  const [queued] = main.inbox.nextTurn
  assert.equal(queued.source.replyTo, 'w_writer')
  rt.closeWork('w_reviewer', 'Reviewer', '第二份结果')
  await rt.kickScheduler()
  const unread = () => rt.coordDb.listInbox('fg:a', { unreadOnly: true, includeNotes: false }).map(row => row.payload.replyTo)
  rt.waitsForApproval = waitsForApproval
  const replies = await nextReplyStep(ctx, main)
  assert.deepEqual(replies.map(m => m.id), [queued.id])
  assert.deepEqual(unread(), ['w_writer', 'w_reviewer'])
  emit(main.id, 'user/message', replies[0])
  await rt.kickScheduler()
  await settle(() => main.inbox.nextTurn.length === 0 && main.inbox.nextStep.length === 1)
  assert.deepEqual(unread(), ['w_reviewer'])
  const second = main.inbox.nextStep.shift()
  assert.equal(second.source.replyTo, 'w_reviewer')
  assert.doesNotMatch(textOf(second.content), /首份结果/)
  await rt.extraSettings('extra-defaults-set', { botReplyMode: 'queue' })
  emit(main.id, 'user/message', second)
  assert.equal(rt.live.get(main.id).turn, 1)
  assert.equal(rt.hasActiveSessionClaim(main.id), false)
  assert.deepEqual(unread(), [])
  assert.deepEqual(await nextReplyStep(ctx, main), [])
})

test('换段续跑只读取移交的前台回执，取消或未写入时保留原件', async (t) => {
  const { rt, ctx, emit, makeAgent } = await startHost(t, { team: makeTeam() })
  const origin = makeAgent('dm-a')
  rt.openWork('w_move', { from: 'a', to: 'b', toSession: 'dm-b' })
  rt.closeWork('w_move', 'Writer', '移交结果')
  await rt.kickScheduler()
  const [original] = origin.inbox.nextTurn
  assert.equal(original.source.coordWorkId, 'fg:a')
  const current = makeAgent('dm-a-2')
  const bot = rt.botOf('a')
  bot.segments = [{ sessionId: origin.id }]
  bot.sessionId = current.id
  rt.chatOwners.delete(origin.id)
  rt.chatOwners.set(current.id, bot.id)
  await rt.moveSilentNotes(origin.id, current.id)
  const copy = { ...original, id: 'moved-reply' }
  rt.movePartDeliveryClaim(copy, current.id)
  current.followup(copy)
  origin.inbox.remove(original.id)
  current.status = 'running'
  emit(current.id, 'turn/start', { turn: 1 })
  const handoff = { kind: SOURCE_KIND, form: 'relay', role: 'handoff', handoff: true, resume: true, handoffFrom: origin.id, exchangeId: 'move' }
  emit(current.id, 'user/message', { id: 'resume', content: textBlock('继续上一段'), source: handoff })
  const unread = () => rt.coordDb.listInbox('fg:a', { unreadOnly: true, includeNotes: false })
  assert.deepEqual(await nextReplyStep(ctx, current, [], AbortSignal.abort()), [])
  const stale = { ...copy, source: { ...copy.source, coordDeliveryKey: 'old' } }
  current.inbox.nextTurn[0] = stale
  assert.deepEqual(await nextReplyStep(ctx, current), [])
  current.inbox.nextTurn[0] = copy
  bot.failures = { [current.id]: { turn: 1, code: 'NETWORK' } }
  assert.deepEqual(await nextReplyStep(ctx, current), [])
  delete bot.failures
  const [reply] = await nextReplyStep(ctx, current)
  assert.equal(reply.id, copy.id)
  assert.equal(unread().length, 1)
  assert.deepEqual(current.inbox.nextTurn, [copy])
  assert.equal(rt.hasActiveSessionClaim(current.id), true)
  emit(current.id, 'user/message', reply)
  await settle(() => current.inbox.nextTurn.length === 0)
  assert.equal(unread().length, 0)
  assert.equal(rt.hasActiveSessionClaim(current.id), false)
  assert.deepEqual(await nextReplyStep(ctx, current), [])
})

test('直接回传的前台结果必须匹配双方记录，读入后保留附件且不再安排轮末补发', async (t) => {
  const { rt, ctx, emit, makeAgent } = await startHost(t, { team: makeTeam() })
  const main = makeAgent('dm-a')
  main.status = 'running'
  emit(main.id, 'turn/start', { turn: 2 })
  emit(main.id, 'user/message', { id: 'start', content: textBlock('开始'), source: { kind: 'user' } })
  rt.openWork('w_direct', { from: 'a', to: 'b', toSession: 'dm-b' })
  const work = rt.closeWork('w_direct', 'Writer', '已完成', { deliverDirect: true })
  assert.equal(work, 'fg:a')
  const file = { attachmentId: 'att-direct', name: 'report.txt', mediaType: 'text/plain' }
  const bot = rt.botOf('a')
  bot.failures = { [main.id]: { turn: -1, code: 'NETWORK' } }
  await rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', work, replyTo: 'w_direct', text: '已完成', files: [file] })
  const [queued] = main.inbox.nextTurn
  assert.equal(queued.source.replyTo, 'w_direct')
  const unrelated = { ...queued, id: 'other', source: { ...queued.source, exchangeId: 'other', idempotencyKey: 'other' } }
  main.inbox.nextTurn.unshift(unrelated)
  assert.deepEqual(await nextReplyStep(ctx, main), [])
  bot.failures[main.id].turn = 1
  const notice = { id: 'job', role: 'user', content: textBlock('任务已完成'), source: { kind: 'tool-jobs' } }
  const replies = await nextReplyStep(ctx, main, [notice])
  assert.deepEqual(replies.map(m => m.id), [queued.id])
  assert.deepEqual(replies[0].content.at(-1).attachment, file)
  assert.deepEqual(main.inbox.nextTurn, [unrelated, queued])
  emit(main.id, 'user/message', replies[0])
  await settle(() => main.inbox.nextTurn.length === 1)
  assert.deepEqual(main.inbox.nextTurn, [unrelated])
  assert.deepEqual(rt.live.get(main.id).later, [])
  assert.deepEqual(await nextReplyStep(ctx, main), [])
})

test('分派方处理协作回执时仍能读到直接回传，保留当前投递直到轮末', async (t) => {
  const { rt, ctx, emit, makeAgent } = await startHost(t, { team: makeTeam() })
  const main = makeAgent('dm-a')
  rt.openWork('w_first', { from: 'a', to: 'b', toSession: 'dm-b' })
  rt.openWork('w_second', { from: 'a', to: 'c', toSession: 'dm-c' })
  rt.closeWork('w_first', 'Writer', '第一份')
  await rt.kickScheduler()
  const first = main.inbox.nextTurn.shift()
  main.status = 'running'
  emit(main.id, 'turn/start', { turn: 1 })
  emit(main.id, 'user/message', first)
  const work = rt.closeWork('w_second', 'Reviewer', '第二份', { deliverDirect: true })
  await rt.extraSettings('extra-defaults-set', { botReplyMode: 'queue' })
  await rt.deliver({ fromId: 'c', toId: 'a', role: 'reply', work, replyTo: 'w_second', text: '第二份' })
  const [second] = main.inbox.nextTurn
  assert.equal(second.source.replyTo, 'w_second')
  assert.deepEqual(await nextReplyStep(ctx, main), [])
  assert.deepEqual(main.inbox.nextTurn, [second])
  await rt.extraSettings('extra-defaults-set', { botReplyMode: 'steer' })
  const replies = await nextReplyStep(ctx, main)
  assert.deepEqual(replies.map(m => m.id), [second.id])
  emit(main.id, 'user/message', replies[0])
  await settle(() => main.inbox.nextTurn.length === 0)
  assert.equal(rt.hasActiveSessionClaim(main.id), true)
  assert.deepEqual(await nextReplyStep(ctx, main), [])
  emit(main.id, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await rt.kickScheduler()
  assert.equal(rt.hasActiveSessionClaim(main.id), false)
  assert.deepEqual(main.inbox.nextTurn, [])
})

test('旧任务直接回传开启私聊后，后到的协作回执仍可在当轮读入并单独确认', async (t) => {
  const { rt, ctx, emit, makeAgent } = await startHost(t, { team: makeTeam() })
  const main = makeAgent('dm-a')
  rt.openWork('w_first', { from: 'a', to: 'b', toSession: 'dm-b' })
  rt.openWork('w_second', { from: 'a', to: 'c', toSession: 'dm-c' })
  const work = rt.closeWork('w_first', 'Writer', '第一份', { deliverDirect: true })
  await rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', work, replyTo: 'w_first', text: '第一份' })
  const first = main.inbox.nextTurn.shift()
  main.status = 'running'
  emit(main.id, 'turn/start', { turn: 1 })
  emit(main.id, 'user/message', first)
  rt.closeWork('w_second', 'Reviewer', '第二份')
  await rt.kickScheduler()
  assert.deepEqual(main.inbox.nextTurn, [])
  const second = main.inbox.nextStep.shift()
  assert.equal(second.source.replyTo, 'w_second')
  assert.equal(rt.hasActiveSessionClaim(main.id), true)
  emit(main.id, 'user/message', second)
  assert.equal(rt.live.get(main.id).info.exchangeId, first.source.exchangeId)
  assert.equal(rt.hasActiveSessionClaim(main.id), false)
  assert.deepEqual(rt.coordDb.listInbox(work, { unreadOnly: true }), [])
  assert.deepEqual(await nextReplyStep(ctx, main), [])
})

test('F4 (turns.js): deferred later/joined preserve attachments and defer takenWork until owning turn consumes reply', async (t) => {
  const { rt, agents, emit } = await startHost(t, { team: makeTeam() })
  rt.openWork('w_parent', { from: 'a', to: 'b', toSession: 'dm-b' })
  rt.openWork('w_child', { from: 'b', to: 'c', parent: 'w_parent', toSession: 'dm-c' })
  rt.openWork('w_joined', { from: 'a', to: 'b', toSession: 'dm-b' })
  const img = { attachmentId: 'att-img-1', mediaType: 'image/png', name: 'chart.png' }
  const file = { attachmentId: 'att-file-1', mediaType: 'text/plain', name: 'report.txt' }

  // Writer is running an unrelated user turn.
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: textBlock('help me with something else'), source: { kind: 'user' } })

  // A child reply for w_parent arrives mid-turn with both image and file attachments -> pushed to entry.later.
  emit('dm-b', 'user/message', {
    content: [
      { type: 'text', text: '[Work completed by Reviewer · closed]\nReview details' },
      { type: 'image', attachment: img },
      { type: 'file', attachment: file },
    ],
    source: { kind: SOURCE_KIND, role: 'reply', exchangeId: 'ex-reply-1', senderSessionId: 'c', senderName: 'Reviewer', work: 'w_parent', replyTo: 'w_child' },
  })
  // w_parent wait MUST NOT be prematurely cleared while reply sits deferred inside an unrelated busy turn!
  assert.equal(rt.waitsWork('w_parent'), true, 'w_parent must stay waiting while reply sits in entry.later')

  // A peer request w_joined also steers into the same unrelated turn with an attachment -> pushed to entry.joined.
  emit('dm-b', 'user/message', {
    content: [
      { type: 'text', text: '[Work from Chief]\nInspect attachment' },
      { type: 'file', attachment: file },
    ],
    source: { kind: SOURCE_KIND, role: 'request', exchangeId: 'w_joined', senderSessionId: 'a', senderName: 'Chief' },
  })

  // Unrelated user turn ends -> both later and joined redeliver with attachments preserved!
  emit('dm-b', 'assistant/message', assistantText('Done with user request.'))
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => (agents.get('dm-b')?.calls.length ?? 0) >= 2, 2000, 'deferred later and joined deliveries must land')

  const calls = agents.get('dm-b').calls.map(([, msg]) => msg)
  const deferredReply = calls.find(m => m.source?.exchangeId === 'ex-reply-1' && m.source?.deferred === true)
  const deferredReq = calls.find(m => m.source?.exchangeId === 'w_joined' && m.source?.deferred === true)
  assert.ok(deferredReply, 'deferred reply must be delivered')
  assert.deepEqual(deferredReply.content.filter(b => b.type === 'image').map(b => b.attachment), [img], 'deferred later must preserve images')
  assert.deepEqual(deferredReply.content.filter(b => b.type === 'file').map(b => b.attachment), [file], 'deferred later must preserve files')
  assert.ok(deferredReq, 'deferred joined request must be delivered')
  assert.deepEqual(deferredReq.content.filter(b => b.type === 'file').map(b => b.attachment), [file], 'deferred joined must preserve files')

  // Settling w_child resolves the call wait on w_parent cleanly.
  rt.closeWork('w_child', 'Reviewer', 'Review details', { deliverDirect: true })
  assert.equal(rt.waitsWork('w_parent'), false, 'settling w_child clears w_parent wait')
})

test('F4 (resume.js): one-time inflight.json migration + D2 reconciliation guards completed/paused/need_input/interrupted-tool works with zero leftover inflight.json', async (t) => {
  const home = tempHome('ds-bot-f4-resume-')

  const team = makeTeam({
    works: {
      w_ask: { from: 'b', to: 'c', toSession: 'dm-c', state: 'need_input', question: 'Which env?', open: [], results: [], at: 2 },
      w_paused: { from: 'a', to: 'b', toSession: 'dm-b', state: 'paused', paused: { reason: 'no_progress', kind: 'delegate', text: 'paused' }, open: [], results: [], at: 4 },
    },
  })
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({
    turns: {
      'dm-b': { botId: 'b', turn: 1, since: 10 },
      'dm-c': { botId: 'c', turn: 1, since: 10, trigger: { role: 'request', exchangeId: 'w_cut_tool', senderSessionId: 'a' } },
    },
    queued: {
      'dm-b': [
        { at: 13, args: { fromId: 'c', toId: 'b', text: 'queued follow-up after restart', role: 'request', exchangeId: 'ex-requeue-1' } },
      ],
    },
  }))

  const logs = new Map([
    ['dm-b', [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: textBlock('ordinary user chat') } },
      { type: 'assistant/message', seq: 3, data: { message: { content: textBlock('Done answering user.') } } },
      { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ]],
    ['dm-c', [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: { kind: SOURCE_KIND, role: 'request', exchangeId: 'w_cut_tool', senderSessionId: 'a', senderName: 'Chief' }, content: textBlock('[Work from Chief]\nRun deploy') } },
      { type: 'tool/call', seq: 3, data: { callId: 'tc-deploy', name: 'bash', arguments: '{"cmd":"deploy"}' } },
    ]],
  ])

  const host = await startHost(t, { home, team, logs })
  await host.rt.adoptLiveWork()
  await settle(() => (host.agents.get('dm-b')?.calls.length ?? 0) >= 1)

  // Legacy inflight.json migrated once and renamed; zero inflight.json or .tmp leftovers.
  assert.equal(existsSync(join(home, 'inflight.json')), false, 'legacy inflight.json must be backed up to .migrated')
  assert.equal(existsSync(join(home, 'inflight.json.migrated')), true, 'inflight.json.migrated backup must exist')
  assert.equal(readdirSync(home).filter(name => name.startsWith('inflight.json.') && name.endsWith('.tmp')).length, 0)

  // Completed user turn on dm-b was NOT re-run as role: 'resume'; queued request WAS delivered once.
  const bMsgs = host.agents.get('dm-b').calls.map(([, m]) => m)
  assert.equal(bMsgs.some(m => m.source?.role === 'resume'), false, 'completed user turn must not re-run')
  assert.ok(bMsgs.some(m => m.source?.exchangeId === 'ex-requeue-1' && textOf(m.content).includes('queued follow-up after restart')))

  // Paused and need_input works stayed guarded (not dispatched).
  assert.equal(host.rt.coordDb.getWork('handoff:w_paused').status, 'paused', 'paused work must remain paused')
  assert.equal(host.rt.coordDb.getWork('handoff:w_ask').status, 'waiting', 'need_input work must remain waiting')
  assert.equal(host.rt.coordDb.listWaits({ workId: 'handoff:w_ask', kind: 'ask', status: 'open' }).length, 1)

  // Interrupted tool call on dm-c paused as needs_verification instead of blindly re-running side effects!
  const fgC = host.rt.coordDb.getWork('fg:c')
  assert.equal(fgC.status, 'needs_verification', 'interrupted turn with open tool call must pause as needs_verification')
  assert.equal(fgC.pauseReason, 'interrupted_tools')
  assert.deepEqual(fgC.pauseDetail?.interruptedTools, ['bash'])
  assert.equal(host.agents.get('dm-c')?.calls.length ?? 0, 0, 'interrupted tool turn must not auto-replay')
})

test('G-08 & G-09: unseen completed/failed/interrupted group room_works reconcile via D2 without double-posting, aborted turn keeps non-stopped joined room call', async (t) => {
  const home = tempHome('ds-bot-g08-g09-')

  const team = makeTeam({
    rooms: {
      r1: {
        id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true,
        sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {},
      },
    },
  })

  // Seed 3 group `room_call` works in SQLite with durable D2 delivery keys:
  //  - gb completed while offline -> settles `done` and posts reply to r1 ledger once.
  //  - ga failed with RATE_LIMIT while offline -> settles `failed`.
  //  - gc aborted mid-tool -> pauses as `needs_verification` (`interrupted_tools`).
  const db = openCoordinationDb({ path: join(home, 'coordination.sqlite') })
  try {
    db.createWork({
      workId: 'rc-gb', botId: 'b', kind: 'room_work', originKind: 'group', roomId: 'r1',
      logicalAddress: 'room:r1:b', status: 'running', sessionId: 'gb',
      meta: { kind: 'room_call' },
    })
    db.recordDirectDeliveryAttempt({ workId: 'rc-gb', idempotencyKey: 'room-ex-1', sessionId: 'gb' })

    db.createWork({
      workId: 'rc-ga', botId: 'a', kind: 'room_work', originKind: 'group', roomId: 'r1',
      logicalAddress: 'room:r1:a', status: 'running', sessionId: 'ga',
      meta: { kind: 'room_call' },
    })
    db.recordDirectDeliveryAttempt({ workId: 'rc-ga', idempotencyKey: 'room-ex-2', sessionId: 'ga' })

    db.createWork({
      workId: 'rc-gc', botId: 'c', kind: 'room_work', originKind: 'group', roomId: 'r1',
      logicalAddress: 'room:r1:c', status: 'running', sessionId: 'gc',
      meta: { kind: 'room_call' },
    })
    db.recordDirectDeliveryAttempt({ workId: 'rc-gc', idempotencyKey: 'room-ex-3', sessionId: 'gc' })
  } finally {
    db.close()
  }

  const logs = new Map([
    ['gb', [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', askedBy: 'a', exchangeId: 'room-ex-1', idempotencyKey: 'room-ex-1' }, content: textBlock('[Group chat "Ops"]\nGive status') } },
      { type: 'tool/call', seq: 3, data: { callId: 't1', name: 'bash', arguments: '{}' } },
      { type: 'tool/result', seq: 4, data: { callId: 't1', name: 'bash', message: { source: { callId: 't1', toolName: 'bash' } } } },
      { type: 'assistant/message', seq: 5, data: { message: { content: textBlock('Writer: Deployment verified green.') } } },
      { type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } },
    ]],
    ['ga', [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'room-ex-2', idempotencyKey: 'room-ex-2' }, content: textBlock('[Group chat "Ops"]\nCoordinate') } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429 throttled' } } } },
    ]],
    ['gc', [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'room-ex-3', idempotencyKey: 'room-ex-3' }, content: textBlock('[Group chat "Ops"]\nCheck metrics') } },
      { type: 'tool/call', seq: 3, data: { callId: 't2', name: 'bash', arguments: '{}' } },
    ]],
  ])

  const host = await startHost(t, { home, team, logs })
  await host.rt.adoptLiveWork()

  assert.equal(host.rt.coordDb.getWork('rc-gb').status, 'done', 'G-08: unseen completed group turn settles done')
  assert.equal(host.rt.coordDb.getWork('rc-ga').status, 'failed', 'G-08: unseen failed group turn settles failed')
  assert.equal(host.rt.coordDb.getWork('rc-gc').status, 'needs_verification', 'G-08: interrupted group turn with open tool pauses as needs_verification')
  assert.equal(host.rt.coordDb.getWork('rc-gc').pauseReason, 'interrupted_tools')

  const rows = host.rt.groupRows('r1', 0, host.rt.roomOf('r1').seq)
  assert.equal(rows.filter(r => r.botId === 'b' && r.text === 'Deployment verified green.').length, 1, 'G-08: own-name-stripped reply posted once to room ledger')

  // Second settleRoomBatches pass must NOT double-post already-settled group work.
  await host.rt.settleRoomBatches()
  const rowsAfter = host.rt.groupRows('r1', 0, host.rt.roomOf('r1').seq)
  assert.equal(rowsAfter.filter(r => r.botId === 'b' && r.text === 'Deployment verified green.').length, 1, 'G-08: re-running settleRoomBatches must not double-post')

  // G-09: On an aborted unrelated primary turn, a non-stopped joined `role: 'room'` call is redelivered (not dropped),
  // while a disposed abort does NOT redeliver.
  const gbBefore = host.agents.get('gb')?.calls.length ?? 0
  host.emit('gb', 'turn/start', { turn: 10 })
  host.emit('gb', 'user/message', { content: textBlock('[Group chat "Ops"]\nOld task'), source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'old-room-1' } })
  host.emit('gb', 'user/message', { content: textBlock('[Group chat "Ops"]\nNew non-stopped call'), source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', askedBy: 'a', exchangeId: 'joined-room-keep' } })
  host.emit('gb', 'turn/end', { turn: 10, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  await settle(() => (host.agents.get('gb')?.calls.length ?? 0) > gbBefore, 1000, 'G-09: non-stopped joined room call must be redelivered on aborted primary turn')
  const redelivered = host.agents.get('gb').calls.at(-1)[1]
  assert.equal(redelivered.source.exchangeId, 'joined-room-keep')
  assert.equal(redelivered.source.deferred, true)

  const gbBeforeDisposed = host.agents.get('gb').calls.length
  host.emit('gb', 'turn/start', { turn: 11 })
  host.emit('gb', 'user/message', { content: textBlock('[Group chat "Ops"]\nOld task 2'), source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'old-room-2' } })
  host.emit('gb', 'user/message', { content: textBlock('[Group chat "Ops"]\nShutdown call'), source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'joined-room-disposed' } })
  host.emit('gb', 'turn/end', { turn: 11, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
  await realDelay(30)
  assert.equal(host.agents.get('gb').calls.length, gbBeforeDisposed, 'G-09: disposed abort must not redeliver during shutdown')
})

test('F6 (real ReactLoopAgent + durability): pre-step orders silent notes before queued delegate_work, >50 notes kept, restart flush without waking, ledger mark after flush, handoff & cancel session targeting', async (t) => {
  // 1) Real ReactLoopAgent causal ordering: note_bot buffered during Turn 1 + delegate_work queued for Turn 2
  //    -> agent/pre-step prepends silent note BEFORE delegate_work on Turn 2 step 1!
  let releaseTurn1
  const turn1Entered = new Promise(resolve => { releaseTurn1 = resolve })
  let finishTurn1
  const holdTurn1 = new Promise(resolve => { finishTurn1 = resolve })
  let turn2Messages
  let writerStep = 0

  const rig = await createRealAgentRig(t, {
    async *streamHandler(options) {
      if (options.sessionId === 'dm-b') {
        writerStep += 1
        if (writerStep === 1) {
          releaseTurn1()
          await holdTurn1
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'Turn 1 done.' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Turn 1 done.' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        turn2Messages = options.messages.map(m => textOf(m.content))
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Turn 2 saw note first.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Turn 2 saw note first.' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '[PASS]' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '[PASS]' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })

  // Start Turn 1 on Writer.
  const writer = rig.agents.get('dm-b')
  writer.followup({ id: 'u1', role: 'user', content: textBlock('start turn 1'), source: { kind: 'user' } })
  await turn1Entered
  // While Writer is busy in Turn 1: Chief leaves a silent note, then immediately queues delegate_work.
  await rig.tool('note_bot', { to: 'Writer', note: 'CRITICAL_NOTE_FIRST' }, 'dm-a')
  // Silent note persists unread in SQLite inbox(kind='note') without waking Turn 1!
  assert.equal(rig.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).some(m => m.kind === 'note' && (m.payload?.text ?? '').includes('CRITICAL_NOTE_FIRST')), true, 'silent note must persist unread in SQLite before Turn 2')
  await rig.tool('delegate_work', { to: 'Writer', goal: 'QUEUED_WORK_SECOND', when: 'queue' }, 'dm-a')
  finishTurn1()

  await settle(() => turn2Messages !== undefined, 4000, 'Turn 2 must run and receive both messages')
  const noteIdx = turn2Messages.findIndex(text => text.includes('CRITICAL_NOTE_FIRST'))
  const workIdx = turn2Messages.findIndex(text => text.includes('QUEUED_WORK_SECOND'))
  assert.ok(noteIdx !== -1 && workIdx !== -1, `Turn 2 must see both messages: ${JSON.stringify(turn2Messages)}`)
  assert.ok(noteIdx < workIdx, `silent note (${noteIdx}) must causally precede queued delegate_work (${workIdx})`)
  await settle(() => rig.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).filter(m => m.kind === 'note').length === 0, 2000, 'SQLite note must be acknowledged after user/message commits')
  await writer.whenIdle()

  // 1b) Real ReactLoopAgent P1-2 zero-wake on empty wake boundary:
  //     Empty pre-step batch (`messages: []` / hook-emptied `decision.messages: []`) with unread SQLite silent notes
  //     MUST NOT wake an LLM stream call and MUST leave silent notes unread in SQLite intact!
  let reviewerStreamCalls = 0
  const rig2 = await createRealAgentRig(t, {
    hasDshClock: true,
    async *streamHandler(options) {
      if (options.sessionId === 'dm-c') {
        reviewerStreamCalls += 1
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'unexpected wake' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'unexpected wake' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '[PASS]' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '[PASS]' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const reviewer2 = rig2.agents.get('dm-c')
  reviewer2.followup({ id: 'warmup-c', role: 'user', content: textBlock('warmup'), source: { kind: 'user' } })
  await reviewer2.whenIdle()
  reviewerStreamCalls = 0
  await rig2.tool('note_bot', { to: 'Reviewer', note: 'ZERO_WAKE_EMPTY_PRESTEP' }, 'dm-a')
  assert.equal(reviewerStreamCalls, 0, 'note_bot must be zero-wake')
  const emptyWakeMsg = { id: 'tmp-removed-before-claim', role: 'user', content: textBlock('cancelled before claim'), source: { kind: 'user' } }
  await reviewer2.runMaintenance(async () => {
    reviewer2.followup(emptyWakeMsg)
    assert.equal(reviewer2.inbox.remove(emptyWakeMsg.id), true, 'queued message removed during maintenance leaves an empty wake boundary')
  })
  await reviewer2.whenIdle()
  assert.equal(reviewerStreamCalls, 0, 'real ReactLoopAgent empty wake boundary must never wake LLM on buffered silent note')
  const preStepListeners = rig2.ctx.listeners.get('agent/pre-step') ?? []
  const runPreStep = (payload, baseDecision) => {
    const run = idx => (idx < preStepListeners.length ? preStepListeners[idx](payload, () => run(idx + 1)) : Promise.resolve(baseDecision))
    return run(0)
  }
  const emptyClaimDecision = await runPreStep(
    { agent: reviewer2, step: 1, messages: [], signal: new AbortController().signal },
    { kind: 'enter', messages: [{ id: 'rc-1', role: 'user', content: textBlock('runtime'), source: { kind: 'runtime-context' } }] },
  )
  assert.equal(emptyClaimDecision.messages.some(m => textOf(m.content).includes('ZERO_WAKE_EMPTY_PRESTEP')), false, 'empty claimed batch must never prepend silent notes')
  const emptiedDecision = await runPreStep(
    { agent: reviewer2, step: 1, messages: [{ id: 'w-1', role: 'user', content: textBlock('hi'), source: { kind: 'user' } }], signal: new AbortController().signal },
    { kind: 'enter', messages: [] },
  )
  assert.equal(emptiedDecision.messages.some(m => textOf(m.content).includes('ZERO_WAKE_EMPTY_PRESTEP')), false, 'hook-emptied decision.messages must never prepend silent notes')
  assert.equal(reviewerStreamCalls, 0, 'empty pre-step must never trigger LLM stream call')
  assert.equal(rig2.rt.coordDb.listInbox('fg:c', { unreadOnly: true }).some(m => m.kind === 'note' && (m.payload?.text ?? '').includes('ZERO_WAKE_EMPTY_PRESTEP')), true, 'silent note stays unread in SQLite after skipped empty pre-step')

  // 2) >50 silent notes buffered while busy (no silent 50-item cap!), persisted in SQLite coordination.sqlite
  //    (zero inflight.json), and survive restart WITHOUT waking!
  const home2 = tempHome('ds-bot-f6-persist-')
  const host1 = await startHost(t, { home: home2, team: makeTeam() })
  host1.emit('dm-b', 'turn/start', { turn: 1 })
  host1.emit('dm-b', 'user/message', { content: textBlock('busy'), source: { kind: 'user' } })
  for (let i = 1; i <= 55; i += 1) {
    await host1.tool('note_bot', { to: 'Writer', note: `Silent note #${i}` }, 'dm-a')
  }
  const unreadBefore = host1.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).filter(m => m.kind === 'note')
  assert.equal(unreadBefore.length, 55, 'all 55 silent notes must persist in SQLite without 50-item drop cap')
  assert.equal(existsSync(join(home2, 'inflight.json')), false, 'v2 must not write inflight.json')
  await host1.stop()

  // Restart: all 55 silent notes survive in SQLite in order with ZERO wakeups!
  const host2 = await startHost(t, { home: home2 })
  await host2.rt.adoptLiveWork()
  assert.equal(host2.agents.get('dm-b')?.calls.length ?? 0, 0, 'restored silent notes must never wake dm-b on restart')
  const unreadAfter = host2.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).filter(m => m.kind === 'note')
  assert.equal(unreadAfter.length, 55, 'all 55 silent notes survive restart intact')
  assert.match(unreadAfter[0].payload?.renderedText ?? '', /Silent note #1$/)
  assert.match(unreadAfter[54].payload?.renderedText ?? '', /Silent note #55$/)

  // 3) cancel_work stops an active delegation work cleanly.
  const host3 = await startHost(t, { team: makeTeam() })
  await host3.tool('delegate_work', { to: 'Reviewer', goal: 'work to cancel' }, 'dm-a')
  const openDelegation = host3.rt.coordDb.listWorks({ botId: 'c', limit: 20 }).find(w => w.kind === 'task' && !['done', 'failed', 'stopped'].includes(w.status))
  assert.ok(openDelegation, 'delegation work created')
  await host3.tool('cancel_work', { target: 'Reviewer', reason: 'no longer needed' }, 'dm-a')
  assert.equal(host3.rt.coordDb.getWork(openDelegation.workId).status, 'stopped', 'cancel_work must stop delegated work')

  // 4) moveSilentNotes rebinds unread zero-wake notes in SQLite across part switches without waking
  //    or duplicating, and a transient dispatch failure keeps both silent notes and waking requests
  //    queued in SQLite until retry succeeds.
  const host4 = await startHost(t, {
    team: makeTeam({
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
        b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b-old', createdAt: 2 },
        c: { id: 'c', name: 'Reviewer', role: 'QA', sessionId: 'dm-c', createdAt: 3 },
      },
    }),
  })
  host4.emit('dm-b-old', 'turn/start', { turn: 1 })
  host4.emit('dm-b-old', 'user/message', { content: textBlock('busy before switch'), source: { kind: 'user' } })
  await host4.tool('note_bot', { to: 'Writer', note: 'Held across part switch' }, 'dm-a')
  const fgB4Before = host4.rt.coordDb.getWorkBySessionId('dm-b-old')
  assert.ok(fgB4Before !== undefined, 'fg work starts bound to old part')
  assert.equal(host4.rt.coordDb.listInbox(fgB4Before.workId, { unreadOnly: true }).length, 1, 'unread note starts bound to old part')

  const writerBot = host4.rt.botOf('b')
  writerBot.segments = [{ sessionId: 'dm-b-old', endedAt: 1 }]
  writerBot.sessionId = 'dm-b-new'
  host4.rt.chatOwners.set('dm-b-new', 'b')
  await host4.rt.moveSilentNotes('dm-b-old', 'dm-b-new')

  assert.equal(host4.rt.coordDb.getWorkBySessionId('dm-b-old'), undefined, 'old part no longer owns moved silent note')
  const fgB4After = host4.rt.coordDb.getWorkBySessionId('dm-b-new')
  assert.equal(fgB4After?.workId, fgB4Before.workId, 'moveSilentNotes rebinds foreground work to new part')
  assert.equal(host4.rt.coordDb.listInbox(fgB4After.workId, { unreadOnly: true }).length, 1, 'new part owns moved silent note in SQLite')
  assert.equal(host4.agents.get('dm-b-new')?.calls?.length ?? 0, 0, 'moving silent note must not wake new part')

  // When a waking request arrives on the new part, a transient dispatch failure keeps both the
  // silent note and waking request safely queued in SQLite; once healthy, kickScheduler coalesces
  // them into a single waking delivery with zero duplication.
  let failNewPart = true
  const origResolve = host4.ctx.sessionController.resolveAgent
  host4.ctx.sessionController.resolveAgent = async (sid) => {
    if (failNewPart && sid === 'dm-b-new') throw Object.assign(new Error('transient part offline'), { code: 'EIO' })
    return origResolve(sid)
  }
  const fgB4 = host4.rt.ensureForegroundWorkForBot('b')
  host4.rt.coordDb.receiveMessage({
    workId: fgB4.workId, kind: 'request', dedupKey: 'wake-after-switch',
    bodyPreview: 'Proceed on new part', payload: { text: 'Proceed on new part', role: 'request', exchangeId: 'wake-after-switch' },
    wake: true,
  })
  await host4.rt.kickScheduler({ botId: 'b' })
  assert.equal(host4.rt.coordDb.getWork(fgB4.workId).status, 'queued', 'transient dispatch failure keeps fg work queued')
  assert.equal(host4.rt.coordDb.listInbox(fgB4.workId, { unreadOnly: true }).length, 2, 'both silent note and waking request stay unread in SQLite')

  failNewPart = false
  await host4.rt.kickScheduler({ botId: 'b' })
  await settle(() => (host4.agents.get('dm-b-new')?.calls?.length ?? 0) === 1, 2000, 'retry dispatches waking request once')
  const dispatchedText = textOf(host4.agents.get('dm-b-new').calls[0][1].content)
  assert.match(dispatchedText, /Proceed on new part/)
  const remainingNotes = host4.rt.coordDb.listInbox(fgB4.workId, { unreadOnly: true })
  assert.equal(remainingNotes.some(m => m.kind === 'note' && (m.payload?.renderedText ?? '').includes('Held across part switch')), true, 'silent note remains preserved on new part for beforeModelRequest injection')
})

test('F9 (ledger.js, delivery.js, handoffs.js): torn newline & prepend race fixes, drop clears lastWrite, incremental pairCache, disposed resolveAgent, async dropResults + orphan sweep', async (t) => {
  // 1) ledger.js: failed append sets entry.torn = true -> next queued append prepends `\n`,
  //    prepend queued behind a failed append does NOT resurrect the rolled-back record, and drop() clears lastWrite!
  const ledgerHome = tempHome('ds-bot-f9-ledger-')
  const lrt = { home: ledgerHome, readOnly: () => undefined, warn() {} }
  installLedger(lrt)
  const bookPath = join(ledgerHome, 'ledger', bookFile('pair-a-b'))
  mkdirSync(join(ledgerHome, 'ledger'), { recursive: true })
  writeFileSync(bookPath, '{"id":"ok1","seq":2,"text":"good"}\n', 'utf8')
  assert.equal(lrt.ledger.records('pair-a-b').length, 1)

  // Make book path read-only (0o444) so appendFile fails while temp+rename prepend can still proceed.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(bookPath, 0o444)
    lrt.ledger.append('pair-a-b', { id: 'fail1', seq: 3, text: 'failed' })
    const fail1Write = lrt.ledger.written('pair-a-b')
    // Queue prepend synchronously behind the failing append!
    lrt.ledger.prepend('pair-a-b', [{ id: 'pre1', seq: 1, text: 'earlier' }])
    await assert.rejects(fail1Write)
    await lrt.ledger.flush('pair-a-b')
    chmodSync(bookPath, 0o644)
    const parsed = parseBook(readFileSync(bookPath, 'utf8'))
    assert.deepEqual(parsed.map(r => r.id), ['pre1', 'ok1'], 'failed append must never be resurrected by queued prepend')

    // Simulate a partial torn line left on disk after a failed append: queued append must start with `\n`!
    writeFileSync(bookPath, `${readFileSync(bookPath, 'utf8')}{"id":"torn-half"`, 'utf8')
    chmodSync(bookPath, 0o444)
    lrt.ledger.append('pair-a-b', { id: 'fail2', seq: 4, text: 'boom' })
    const fail2Write = lrt.ledger.written('pair-a-b')
    // Restore write permission only AFTER fail2 fails (before queued ok2 runs inside serialized chain).
    const restored = fail2Write.catch(() => { chmodSync(bookPath, 0o644) })
    lrt.ledger.append('pair-a-b', { id: 'ok2', seq: 5, text: 'recovered' })
    await assert.rejects(fail2Write)
    await restored
    await lrt.ledger.flush('pair-a-b')
    const afterTorn = parseBook(readFileSync(bookPath, 'utf8'))
    assert.deepEqual(afterTorn.map(r => r.id), ['pre1', 'ok1', 'ok2'], 'queued append after failed append must prepend newline so it is not fused onto torn bytes')

    // drop() must clear stale rejected lastWrite so subsequent written() resolves!
    chmodSync(bookPath, 0o444)
    lrt.ledger.append('pair-a-b', { id: 'fail3', seq: 6, text: 'fail-before-drop' })
    await assert.rejects(lrt.ledger.written('pair-a-b'))
    chmodSync(bookPath, 0o644)
    lrt.ledger.drop('pair-a-b')
    await assert.doesNotReject(() => lrt.ledger.written('pair-a-b'))
  }

  // 2) delivery.js incremental pairCache + disposed resolveAgent guard.
  const host = await startHost(t, { team: makeTeam() })
  await host.rt.deliver({ fromId: 'a', toId: 'b', text: 'hello 1', role: 'request', exchangeId: 'ex-1' })
  await host.rt.deliver({ fromId: 'b', toId: 'a', text: 'answer 1', role: 'reply', replyTo: 'ex-1', exchangeId: 'ex-2' })
  assert.equal(host.rt.wasReplyDelivered('b', 'a', 'ex-1'), true)
  assert.equal(host.rt.exchangeOf('ex-2', 'a', 'b')?.text, 'answer 1')
  await host.rt.deliver({ fromId: 'b', toId: 'a', text: 'fail notice', role: 'reply', replyTo: 'ex-1', exchangeId: 'ex-3', failureRequestId: 'req-err-1', work: 'w-parent' })
  assert.equal(host.rt.wasFailureRequestDelivered('b', 'a', 'req-err-1', 'dm-a', 'w-parent'), true)
  host.ctx.fiber = { uid: null }
  await assert.rejects(() => host.rt.resolveAgent('dm-a'), error => error.code === 'plugin/disposed')

  // 3) handoffs.js startup orphan handoff-results/*.txt sweep keeps referenced coordDb files and removes orphans.
  const orphanHome = tempHome('ds-bot-f9-orphans-')
  mkdirSync(join(orphanHome, 'handoff-results'), { recursive: true })
  writeFileSync(join(orphanHome, 'handoff-results', 'kept-1.txt'), 'x'.repeat(2500), 'utf8')
  writeFileSync(join(orphanHome, 'handoff-results', 'orphan-old.txt'), 'stale orphan', 'utf8')
  const orphanDb = openCoordinationDb({ path: join(orphanHome, 'coordination.sqlite') })
  try {
    orphanDb.createWork({ workId: 'w1', botId: 'b', kind: 'task', logicalAddress: 'task:w1', status: 'idle', sessionId: 'dm-b' })
    orphanDb.settleWork({ workId: 'w1', outcome: 'done', force: true, summary: 'x'.repeat(200), resultRef: 'kept-1.txt' })
  } finally {
    orphanDb.close()
  }
  await startHost(t, { home: orphanHome, team: makeTeam() })
  await settle(() => !existsSync(join(orphanHome, 'handoff-results', 'orphan-old.txt')), 2000, 'startup sweep must remove orphaned result files')
  assert.equal(existsSync(join(orphanHome, 'handoff-results', 'kept-1.txt')), true, 'referenced result file must be kept')
})

test('F10 + State Hygiene + Weixin: deleteBot/startup prune requests & pair ledgers, pruneSettledTasks archives sessions, feed/tails suppress tasks & silent [PASS], weixin coalesces poll warnings', async (t) => {
  // 1) requests.js + roster.js + bot-tasks.js pruneSettledTasks archiving.
  const archiveCalls = []
  const host = await startHost(t, {
    archiveCalls,
    team: makeTeam({
      requests: {
        'a\u0000chat\u0000keep-me': { fingerprint: 'f1', outcome: 'delivered', receipt: 'ok', at: 1 },
        'c\u0000chat\u0000drop-on-delete': { fingerprint: 'f2', outcome: 'delivered', receipt: 'ok', at: 1 },
        'ghost\u0000chat\u0000orphan': { fingerprint: 'f3', outcome: 'delivered', receipt: 'ok', at: 1 },
      },
    }),
  })
  // Startup orphan request sweep cleans ghost caller while keeping living Bots' requests!
  await settle(() => host.rt.state.requests['ghost\u0000chat\u0000orphan'] === undefined, 2000, 'startup pruneOrphanRequests must remove deleted-Bot requests')
  assert.ok(host.rt.state.requests['a\u0000chat\u0000keep-me'], 'living Bot request must remain')
  assert.ok(host.rt.state.requests['c\u0000chat\u0000drop-on-delete'], 'living Bot request must remain before deleteBot')

  // Create a pair ledger with Reviewer ('c') then delete Reviewer -> both its requests and pair ledger drop!
  await host.rt.deliver({ fromId: 'a', toId: 'c', text: 'bye', role: 'note', wake: false })
  await host.rt.ledger.flush('pair-a-c')
  assert.equal(existsSync(join(host.home, 'ledger', 'pair-a-c.jsonl')), true)
  await host.rt.deleteBot('c')
  await host.rt.ledger.flush('pair-a-c')
  assert.equal(host.rt.state.requests['c\u0000chat\u0000drop-on-delete'], undefined, 'deleteBot must clean deleted Bot requests')
  assert.equal(existsSync(join(host.home, 'ledger', 'pair-a-c.jsonl')), false, 'deleteBot must drop deleted Bot pair ledgers')

  // pruneSettledTasks archives legacy pruned settled task sessions when > MAX_SETTLED_TASKS (50) during upgrade reconciliation.
  const chief = host.rt.botOf('a')
  chief.tasks = Array.from({ length: 51 }, (_, idx) => ({
    id: `k_old_${idx}`, title: `Old ${idx}`, brief: 'old', from: 'dm-a', sessionId: `old-task-sess-${idx}`,
    segments: idx === 0 ? [{ sessionId: 'old-task-seg-0', endedAt: 1 }] : [],
    origin: 'task-start', status: 'completed', startedAt: idx + 1, updatedAt: idx + 1, endedAt: idx + 2,
  }))
  await host.rt.reconcileTasksAfterRestart()
  await settle(() => archiveCalls.some(c => c.sid === 'old-task-sess-0'), 4000, 'pruneSettledTasks must archive pruned task session')
  await settle(() => archiveCalls.some(c => c.sid === 'old-task-seg-0'), 4000, 'pruneSettledTasks must archive pruned task segments too')
  assert.equal(archiveCalls.find(c => c.sid === 'old-task-seg-0').opts?.stopActivity, undefined, 'archiving a pruned task must not forcibly stop Session activity')

  // 2) F10: displayItems/feed/tails suppress silent [PASS] on Bot-triggered own-chat turns!
  const abort = new AbortController()
  t.after(() => abort.abort())
  const feedRes = await host.routes['/api/bot/feed'].fetch(new Request('http://localhost/api/bot/feed', { signal: abort.signal }))
  const reader = feedRes.body.getReader()
  const decoder = new TextDecoder()
  const received = []
  void (async () => {
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ done: true }))
      if (done) break
      buf += decoder.decode(value, { stream: true })
      for (let idx = buf.indexOf('\n\n'); idx >= 0; idx = buf.indexOf('\n\n')) {
        const block = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const ev = block.split('\n').find(l => l.startsWith('event: '))?.slice(7)
        const dataLine = block.split('\n').find(l => l.startsWith('data: '))?.slice(6)
        if (ev && dataLine) received.push({ event: ev, data: JSON.parse(dataLine) })
      }
    }
  })()
  await settle(() => received.some(e => e.event === 'hello'), 1000)

  // Prime chatTail for dm-a.
  host.rt.chatTail('dm-a')
  await realDelay(20)

  // Emit a Bot-triggered own-chat reply turn outputting [PASS] -> suppressed in feed AND chatTail BEFORE turn/end!
  host.emit('dm-a', 'turn/start', { turn: 20 })
  host.emit('dm-a', 'user/message', { content: textBlock('[Work completed by Writer · closed]\ndone'), source: { kind: SOURCE_KIND, role: 'reply', senderSessionId: 'b', exchangeId: 'rep-pass-1' } })
  host.emit('dm-a', 'assistant/message', assistantText('[PASS]'))

  // Emit a user-triggered turn outputting （收工。） -> MUST stay visible in feed and chatTail!
  host.emit('dm-a', 'turn/start', { turn: 21 })
  host.emit('dm-a', 'user/message', { content: textBlock('收工了吗'), source: { kind: 'user' } })
  host.emit('dm-a', 'assistant/message', assistantText('（收工。）'))
  host.emit('dm-a', 'turn/end', { turn: 21, reason: { kind: 'completed' } })

  await settle(() => received.some(e => e.event === 'message' && e.data?.item?.text === '（收工。）'), 1500)
  assert.equal(received.some(e => e.event === 'message' && e.data?.item?.text === '[PASS]'), false, 'feed.js must never flash silent [PASS] on Bot-triggered turn')
  assert.equal(host.rt.chatTail('dm-a')?.preview, '（收工。）', 'sidebar tail must show real user turn, never [PASS]')

  // P2-1: displayItems with seedTurn (historical mid-turn slice whose assistant/message omits event.data.turn)
  // must NOT be misclassified as live Bot-triggered turn when live.turn !== seedTurn!
  // The bracket `[PASS]` sentinel is the exception: it is internal protocol text
  // stripped on every own-chat projection, historical slices included.
  host.rt.live.set('dm-a', { turn: 30, info: { kind: SOURCE_KIND, role: 'reply', senderSessionId: 'b' } })
  const histItems = host.rt.displayItems('dm-a', [{ type: 'assistant/message', seq: 5, time: 1, data: assistantText('[PASS]') }], undefined, 1)
  assert.equal(histItems.filter(item => item.kind === 'bot').length, 0, 'historical [PASS] sentinel slice is stripped on every projection')
  const histWord = host.rt.displayItems('dm-a', [{ type: 'assistant/message', seq: 6, time: 2, data: assistantText('（收工。）') }], undefined, 1)
  assert.equal(histWord.length, 1, 'historical mid-turn slice with seedTurn !== live.turn must not be suppressed by live Bot turn')
  host.rt.live.delete('dm-a')

  // 3) weixin.js: repeated consecutive identical transient poll failures coalesce and log recovery count.
  let pollCalls = 0
  const srv = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      if (req.url === '/ilink/bot/msg/notifystart') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ret: 0 }))
        return
      }
      if (req.url === '/ilink/bot/getupdates') {
        pollCalls += 1
        if (pollCalls <= 5) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ret: 500 }))
          return
        }
        if (pollCalls <= 7) {
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end('<html>gateway error</html>')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: 'ok-1' }))
      }
    })
  })
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const warns = []
  const base = `http://127.0.0.1:${srv.address().port}/`
  const runtime = {}
  const handle = weixin.connect(
    { token: 'tok', baseUrl: '' },
    {
      fetch: globalThis.fetch,
      WebSocket: globalThis.WebSocket,
      config: { api: base, qr: base, cdn: `${base}cdn`, startRetryDelaysMs: [5], pollRetryMs: 5 },
      runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
      log: { warn: (...args) => warns.push(format(...args)) },
    },
    { onMessage: () => {}, onAction: () => {}, onStatus: () => {} },
  )
  t.after(() => { handle.stop(); srv.closeAllConnections?.(); srv.close() })
  await settle(() => runtime.cursor === 'ok-1', 3000, 'weixin poll must recover after transient errors')
  handle.stop()

  // 5 identical ret=500 errors logged ONCE (plus 1 summary when error changed), 2 unreadable logged ONCE, then 1 recovery log!
  assert.equal(warns.filter(w => w.includes('getupdates answered 500')).length, 1, `ret=500 must be coalesced: ${JSON.stringify(warns)}`)
  assert.ok(warns.some(w => /previous error repeated 5 times/.test(w)), `error change must report prior repeat count: ${JSON.stringify(warns)}`)
  assert.equal(warns.filter(w => w.includes('poll failed: WeChat answered an unreadable response')).length, 1, `unreadable repeats must be coalesced: ${JSON.stringify(warns)}`)
  assert.ok(warns.some(w => /recovered after 2 consecutive failures/.test(w)), `recovery must report suppressed count: ${JSON.stringify(warns)}`)
})

test('P1 merge regression (turns.js): aborted turn settles live roomWaiter without falsely coalescing away waiterless room calls in same room/scope', async (t) => {
  const host = await startHost(t, {
    team: makeTeam({
      rooms: {
        r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb' }, log: [], seq: 0, seen: {} },
      },
    }),
  })
  // 1) Same (roomId, askedBy) scope: live waiter settles with null, waiterless call STILL redelivers.
  const callsBefore1 = host.agents.get('gb')?.calls.length ?? 0
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: textBlock('[Group chat "Ops"]\nPrimary work'), source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'primary-abort-1' } })
  host.emit('gb', 'user/message', { content: textBlock('[Group chat "Ops"]\nLive waiter call'), source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', askedBy: 'a', exchangeId: 'joined-live-scoped' } })
  host.emit('gb', 'user/message', { content: textBlock('[Group chat "Ops"]\nWaiterless same-scope call'), source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', askedBy: 'a', exchangeId: 'joined-waiterless-scoped' } })
  let scopedWaiterResult = 'pending'
  host.rt.roomWaiters.set('joined-live-scoped', {
    sessionId: 'gb', botId: 'b', roomId: 'r1',
    resolve: value => { scopedWaiterResult = value },
    fail: failure => { scopedWaiterResult = { failure } },
    touch() {}, work() {}, say() {}, approval() {},
  })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(scopedWaiterResult, null, 'live roomWaiter must settle immediately with null on abort')
  assert.equal(host.rt.roomWaiters.has('joined-live-scoped'), false)
  await settle(() => (host.agents.get('gb')?.calls.length ?? 0) > callsBefore1, 1500, 'waiterless same-scope call must not be coalesced away by aborted live waiter')
  const added1 = host.agents.get('gb').calls.slice(callsBefore1).map(([, msg]) => msg)
  assert.deepEqual(added1.map(m => m.source?.exchangeId), ['joined-waiterless-scoped'])
  assert.equal(added1[0].source?.deferred, true)

  // 2) Room-wide (askedBy undefined): live waiter settles with null, room-wide waiterless call STILL redelivers.
  const callsBefore2 = host.agents.get('gb')?.calls.length ?? 0
  host.emit('gb', 'turn/start', { turn: 2 })
  host.emit('gb', 'user/message', { content: textBlock('[Group chat "Ops"]\nPrimary work 2'), source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'primary-abort-2' } })
  host.emit('gb', 'user/message', { content: textBlock('[Group chat "Ops"]\nLive waiter call 2'), source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'joined-live-room' } })
  host.emit('gb', 'user/message', { content: textBlock('[Group chat "Ops"]\nWaiterless room-wide call'), source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'joined-waiterless-room' } })
  let roomWaiterResult = 'pending'
  host.rt.roomWaiters.set('joined-live-room', {
    sessionId: 'gb', botId: 'b', roomId: 'r1',
    resolve: value => { roomWaiterResult = value },
    fail: failure => { roomWaiterResult = { failure } },
    touch() {}, work() {}, say() {}, approval() {},
  })
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(roomWaiterResult, null, 'room-wide live roomWaiter must settle immediately with null on abort')
  assert.equal(host.rt.roomWaiters.has('joined-live-room'), false)
  await settle(() => (host.agents.get('gb')?.calls.length ?? 0) > callsBefore2, 1500, 'room-wide waiterless call must not be coalesced away by aborted live waiter')
  const added2 = host.agents.get('gb').calls.slice(callsBefore2).map(([, msg]) => msg)
  assert.deepEqual(added2.map(m => m.source?.exchangeId), ['joined-waiterless-room'])
  assert.equal(added2[0].source?.deferred, true)
})

test('P1 merge regression (resume.js): SQLite restart recovery delivers pending child replies and reports targeting delegated works with attachments isolated per Bot', async (t) => {
  const home = tempHome('ds-bot-task-work-recover-')

  const attachment = { attachmentId: 'att-task-sub-1', mediaType: 'text/plain', name: 'build.log' }
  const team = makeTeam({
    rooms: {
      r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {} },
    },
  })

  const db = openCoordinationDb({ path: join(home, 'coordination.sqlite') })
  try {
    db.createWork({ workId: 'w_k_1', botId: 'b', kind: 'task', logicalAddress: 'task:w_k_1', status: 'idle', sessionId: 'dm-b' })
    db.receiveMessage({
      workId: 'w_k_1',
      kind: 'result',
      dedupKey: 'ex-task-reply-1',
      senderBotId: 'c',
      bodyPreview: 'Build log ready',
      payload: {
        role: 'reply',
        exchangeId: 'ex-task-reply-1',
        replyTo: 'w_sub_1',
        work: 'w_k_1',
        renderedText: '[Work completed by Reviewer]\nBuild log ready',
        files: [attachment],
        source: { replyTo: 'w_sub_1', work: 'w_k_1', senderName: 'Reviewer' },
      },
      wake: true,
    })
    db.receiveMessage({
      workId: 'w_k_1',
      kind: 'result',
      dedupKey: 'ex-task-report-1',
      senderBotId: 'c',
      bodyPreview: 'Ops confirmed green',
      payload: {
        role: 'report',
        exchangeId: 'ex-task-report-1',
        roomId: 'r1',
        work: 'w_k_1',
        renderedText: '[Group chat "Ops" · replies to your post]\nOps confirmed green',
        source: { roomId: 'r1', work: 'w_k_1' },
      },
      wake: true,
    })
    db.createWork({ workId: 'w_k_other', botId: 'a', kind: 'task', logicalAddress: 'task:w_k_other', status: 'paused', sessionId: 'dm-a' })
    db.receiveMessage({
      workId: 'w_k_other',
      kind: 'result',
      dedupKey: 'ex-foreign-task-reply',
      senderBotId: 'c',
      bodyPreview: 'Belongs to Chief work, not Writer',
      payload: { role: 'reply', exchangeId: 'ex-foreign-task-reply', renderedText: 'Belongs to Chief work, not Writer' },
      wake: false,
    })
  } finally {
    db.close()
  }

  const host = await startHost(t, { home, team })
  await host.rt.adoptLiveWork()

  await settle(() => (host.agents.get('dm-b')?.calls.length ?? 0) >= 1, 2000, 'pending reply and report for w_k_1 must recover on restart')

  const delivered = host.agents.get('dm-b').calls.map(([, msg]) => msg)
  const combined = delivered.map(m => textOf(m.content)).join('\n')
  assert.match(combined, /Build log ready/, 'deferred child reply targeting delegated work node must be recovered')
  assert.match(combined, /Ops confirmed green/, 'deferred group report targeting delegated work node must be recovered')
  assert.deepEqual(delivered.flatMap(m => m.content.filter(b => b.type === 'file').map(b => b.attachment)), [attachment], 'recovered child reply must preserve file attachments')
  assert.doesNotMatch(combined, /Belongs to Chief work, not Writer/, 'work owned by another Bot must not leak here')
})

test('uncommitted coordWorkId claim, settleEffortReplay, and permanent session release retire pendingDirectBySession while idle-unload preserves it', async (t) => {
  const host = await startHost(t, { team: makeTeam() })

  await host.rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'request',
    exchangeId: 'ex-coord-pre-um',
    coordWorkId: 'w-coord-pre-um',
    text: 'do work',
  })
  const coordMsg = host.agents.get('dm-b').calls.at(-1)[1]
  assert.deepEqual(host.rt.unreadOf('dm-b').map(item => item.exchangeId), ['ex-coord-pre-um'])
  host.emit('dm-b', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: host.agents.get('dm-b'), message: coordMsg, turn: 1 })
  }
  host.emit('dm-b', 'turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'Compaction failed' } },
  })
  assert.deepEqual(host.rt.unreadOf('dm-b'), [], 'coordWorkId delivery failing before user/message must retire pendingDirectBySession')

  await host.rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'request',
    exchangeId: 'ex-replay-coord',
    coordWorkId: 'w-replay-coord',
    text: 'replay me',
  })
  const replayMsg = host.agents.get('dm-b').calls.at(-1)[1]
  assert.deepEqual(host.rt.unreadOf('dm-b').map(item => item.exchangeId), ['ex-replay-coord'])
  host.rt.settleEffortReplay('dm-b', 2, [replayMsg.source], new Error('replay cancelled'))
  assert.deepEqual(host.rt.unreadOf('dm-b'), [], 'settleEffortReplay must retire pendingDirectBySession unconditionally')

  await host.rt.deliver({
    fromId: 'a',
    toId: 'c',
    sessionId: 'dm-c',
    role: 'kickoff',
    exchangeId: 'ex-release-check',
    text: 'hello',
  })
  assert.deepEqual(host.rt.unreadOf('dm-c').map(item => item.exchangeId), ['ex-release-check'])
  host.rt.releaseSession('dm-c', { reason: 'idle-unload', force: true })
  assert.deepEqual(host.rt.unreadOf('dm-c').map(item => item.exchangeId), ['ex-release-check'], 'idle-unload must not drop pending deliveries')
  host.rt.releaseSession('dm-c', { reason: 'archived', force: true })
  assert.deepEqual(host.rt.unreadOf('dm-c'), [], 'permanent session release must drop pending deliveries')

  await host.rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'kickoff',
    exchangeId: 'ex-bot-deleted',
    text: 'hello again',
  })
  assert.deepEqual(host.rt.unreadOf('dm-b').map(item => item.exchangeId), ['ex-bot-deleted'])
  await host.rt.releaseBot('b', ['dm-b'])
  assert.deepEqual(host.rt.unreadOf('dm-b'), [], 'releaseBot must clear pending deliveries for released sessions')
})
