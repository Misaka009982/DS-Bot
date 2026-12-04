import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { install as installSessionPool } from '../src/host/session-pool.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default
const legacy = process.env.DSH_COMPAT_MODE === 'legacy'
const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')

// 同一组真实持久化／AgentLoop／SessionController 回归分别在旧、新 SDK 执行。
// 只模拟不出网的模型服务与无关的上传、连接服务，不模拟模型选择或恢复过程。
async function host(directory, { roots, sessionIds = [], fallback = false, diagnostic }) {
  const root = new Context()
  roots.push(root)
  await mountAgentLoopTestDependencies(root)
  await root.plugin(Storage)
  await root.plugin(StorageJson, { root: join(directory, 'storage') })
  await root.plugin(StorageDomain, { backend: 'json' })
  await root.plugin(SessionPersistence, { root: join(directory, 'sessions') })
  await root.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await root.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 120 })
  await root.plugin(WorkspaceRegistry)

  const requests = []
  class CompatAdapter extends LlmAdapter {
    async listModels(provider) {
      return ['default', 'saved', 'pending'].map(id => ({ provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 128_000 } }))
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 128_000 }, reasoning: { efforts: [{ id: 'high', name: 'High' }] } }
    }
    async *stream(options) {
      requests.push({ provider: options.provider, model: options.model, reasoningEffort: options.reasoningEffort, messages: options.messages.map(textOf) })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'compat reply' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'compat reply' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['compat'], new CompatAdapter())
  await mountAgentLoopTestHarness(root)
  root.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'compat', model: 'default' }),
    saveSelection: async () => {},
  })
  root.provide('connection', { fetch: { register: () => () => {} }, listen: () => () => {} })
  await root.plugin(TypertRegistry)
  root.provide('typertGateway', {})
  root.provide('remoteAccess', { allows: () => true })
  root.provide('attachments', {
    imageLimits: { maxImageBytes: 5_000_000, maxImagesPerMessage: 4, maxMessageImageBytes: 20_000_000, maxImagePixels: 16_000_000, maxImageDimension: 4096, mediaTypes: ['image/png'] },
    admitPromptContent: async content => content,
  })
  root.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
  })
  root.provide('skills', { register: () => () => {} })
  root.provide('fs', { processPathFromHostPath: p => p, processPath: p => p, resolve: async p => p })
  await root.plugin(SessionController, { nativeOpen: false })
  root.provide('loader', {
    import: async specifier => fallback && specifier === '@deepseek-ai/dsh-agent' ? {} : import(specifier),
  })

  const rt = {
    ctx: root,
    state: { bots: {}, rooms: {}, switching: {} },
    chatOwners: new Map(sessionIds.map(id => [id, id])),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    config: { idleUnloadMs: false },
    warn: (...args) => { throw new Error(args.join(' ')) },
  }
  installSessionPool(rt)
  const markTeam = id => {
    rt.chatOwners.set(id, id)
    rt.state.bots[id] = { id, sessionId: id }
    return id
  }
  for (const id of sessionIds) markTeam(id)
  const create = async () => markTeam((await rt.createManagedSession({ cwd: directory })).sessionId)
  const select = (sessionId, model, reasoningEffort) => root.sessionController.selectModel({
    sessionId, provider: 'compat', model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  })
  const send = async (sessionId, text) => {
    const ended = Promise.withResolvers()
    const off = root.on('session/event', (session, event) => {
      if (session.id === sessionId && event.type === 'turn/end') ended.resolve(event.data.reason)
    })
    diagnostic(`发送：${text}`)
    try {
      await root.sessionController.prompt({ sessionId, content: [{ type: 'text', text }], requestId: `compat-${randomUUID()}` }, new AbortController().signal)
      const reason = await ended.promise
      diagnostic(`轮次结束：${text}，${JSON.stringify(reason)}`)
      assert.notEqual(reason.kind, 'error', JSON.stringify(reason))
      await root.agents.get(sessionId).whenIdle()
      diagnostic(`已空闲：${text}`)
    } finally {
      off()
    }
  }
  return { root, rt, requests, create, select, send, markTeam }
}

for (const fallback of [false, true]) {
  test(`会话池跨版本恢复保留已用和待用模型、档位及历史（备用钩子=${fallback}）`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'ds-bot-pool-compat-'))
    const roots = []
    t.after(async () => {
      for (const root of roots) await root.fiber.dispose()
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
    })
    const diagnostic = text => t.diagnostic(text)
    const first = await host(directory, { roots, fallback, diagnostic })
    diagnostic('首个宿主已加载')
    const savedId = await first.create()
    await first.select(savedId, 'saved', 'high')
    await first.send(savedId, 'remember-before-restart')
    assert.equal(first.requests.at(-1).model, 'saved')
    assert.equal(first.requests.at(-1).reasoningEffort, 'high')
    const pendingId = await first.create()
    await first.select(pendingId, 'saved', 'high')
    await first.send(pendingId, 'pending-before-restart')
    await first.select(pendingId, 'pending')
    await first.root.sessions.flush(first.root.agents.get(savedId).session)
    await first.root.sessions.flush(first.root.agents.get(pendingId).session)
    diagnostic('正在退出首个宿主')
    await first.root.fiber.dispose()
    diagnostic('首个宿主已退出')

    const second = await host(directory, { roots, sessionIds: [savedId, pendingId], fallback, diagnostic })
    diagnostic('恢复宿主已加载')
    assert.equal(second.root.agents.get(savedId), undefined)
    await second.rt.readSessionHeader(savedId)
    assert.equal(second.root.agents.get(savedId), undefined, '冷读取不能唤醒会话')
    const resumed = await second.rt.resolveAgent(savedId)
    assert.equal(resumed.id, savedId)
    await second.send(savedId, 'continue-after-restart')
    const saved = second.requests.at(-1)
    assert.equal(saved.provider, 'compat')
    assert.equal(saved.model, 'saved', '恢复不能改用全局默认模型')
    assert.equal(saved.reasoningEffort, 'high')
    assert.ok(saved.messages.some(text => text.includes('remember-before-restart')))
    await second.send(pendingId, 'use-pending-selection')
    assert.equal(second.requests.at(-1).model, 'pending')
    assert.equal(second.requests.at(-1).reasoningEffort, undefined, '未指定档位不能继承上一模型的 high')

    diagnostic('正在创建分叉会话')
    const forked = await second.rt.forkManagedSession({ sessionId: savedId })
    second.markTeam(forked.sessionId)
    await second.send(forked.sessionId, 'continue-fork')
    assert.equal(second.requests.at(-1).model, 'saved')
    assert.equal(second.requests.at(-1).reasoningEffort, 'high')
    assert.ok(second.requests.at(-1).messages.some(text => text.includes('remember-before-restart')))
    await second.select(savedId, 'pending')
    await second.send(savedId, 'switch-after-restart')
    assert.equal(second.requests.at(-1).model, 'pending')
    assert.equal(second.requests.at(-1).reasoningEffort, undefined)
    await second.send(forked.sessionId, 'fork-stays-isolated')
    assert.equal(second.requests.at(-1).model, 'saved', '模型切换不能串到另一会话')

    diagnostic('正在检查空闲卸载')
    const evicted = await second.rt.evictIdleSessions({ idleUnloadMs: 0 })
    if (legacy) {
      assert.deepEqual(evicted.evicted, [])
      assert.equal(second.rt.sessionPoolStats().owned, 0, '旧宿主由 SessionController 持有会话')
      assert.ok(second.root.agents.get(savedId))
    } else {
      assert.ok(evicted.evicted.includes(savedId), '新版仍支持空闲卸载')
      assert.equal(second.root.agents.get(savedId), undefined)
      await second.send(savedId, 'continue-after-idle-unload')
      assert.equal(second.requests.at(-1).model, 'pending')
      assert.ok(second.requests.at(-1).messages.some(text => text.includes('remember-before-restart')))
    }
    await assert.rejects(second.rt.resolveAgent('missing-compat-session'), error => error.code === 'session/not-found')
    assert.equal(second.rt.sessionPoolStats().activeLeases, 0)
    await delay(0)
  })
}
