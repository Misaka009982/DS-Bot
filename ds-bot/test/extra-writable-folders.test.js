import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { workspaceWritableRoots } from '@deepseek-ai/dsh-sandbox'
import { install } from '../src/host/extra-folders.js'
import { within } from '../src/host/folders.js'
import { fakeContext } from './fake-ctx.js'

async function start(t, { baseDir = tmpdir() } = {}) {
  const directory = await realpath(await mkdtemp(join(baseDir, '.dsh-test-extra-writable-')))
  const paths = Object.fromEntries(['workspace', 'extra', 'group', 'outside', 'data', 'private'].map(name => [name, join(directory, name)]))
  await Promise.all(Object.values(paths).map(path => mkdir(path)))
  const root = new Context()
  const saved = new Set()
  const adopted = new Set()
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    await root.fiber.dispose()
    await rm(directory, { recursive: true, force: true, maxRetries: 5 })
  })
  await mountAgentLoopTestDependencies(root)
  await root.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: paths.workspace })
  let policy = () => root.get('sandboxPolicy')
  ctx = fakeContext({ services: { get sandboxPolicy() { return policy() } } })
  const state = {
    bots: {
      a: { id: 'a', sessionId: 'a', extraDirs: [paths.extra] },
      b: { id: 'b', sessionId: 'b', extraDirs: [] },
      secret: { id: 'secret', private: true, workDir: paths.private },
    },
    rooms: { room: { id: 'room', members: ['a'], sessions: { a: 'ga' }, extraDirs: [paths.group] } },
  }
  const chats = new Map([['a', 'a'], ['b', 'b']])
  const groups = new Map([['ga', { botId: 'a', roomId: 'room' }]])
  const rt = {
    ctx, state, home: paths.data, dshHome: paths.data,
    groupOwners: groups, taskOwners: new Map(),
    load: async () => {}, readOnly: () => undefined,
    onSaved: listener => { saved.add(listener); return () => saved.delete(listener) },
    onAdopted: listener => { adopted.add(listener); return () => adopted.delete(listener) },
    botOf: id => state.bots[id], roomOf: id => state.rooms[id],
    selfOf: id => chats.get(id) ?? groups.get(id)?.botId,
    isBotSession: id => chats.has(id) || groups.has(id),
    engineOfBot: bot => bot.engine ?? 'model',
    teamFolder: () => paths.workspace,
    sessionFolder: session => session.header.cwd,
    real: path => realpath(path),
    isFolder: path => stat(path).then(info => info.isDirectory(), () => false),
    guarded: async path => within(path, paths.data) || within(paths.data, path),
    privateClash: async path => Object.values(state.bots).find(bot => bot.private && (within(path, bot.workDir) || within(bot.workDir, path))),
  }
  install(rt)
  const session = id => root.sessions.create(id, { meta: { cwd: paths.workspace } })
  const a = session('a')
  const b = session('b')
  const dispatch = (event, payload, end = async () => {}) => {
    const listeners = ctx.listeners.get(event) ?? []
    const run = index => index === listeners.length ? end(payload) : listeners[index](payload, () => run(index + 1))
    return run(0)
  }
  const execute = (target, end) => dispatch('tools/execute', {
    agent: { id: target.id, session: target }, name: 'bash', callId: 'shell-1', arguments: { command: 'git status' },
  }, end)
  const roots = target => root.get('sandboxPolicy').resolve({ session: target }).additionalWritableRoots ?? []
  return {
    root, ctx, rt, paths, state, chats, groups, a, b, session, dispatch, execute, roots,
    saved: () => { for (const listener of saved) listener() },
    adopted: () => { for (const listener of adopted) listener() },
    policy: value => { policy = value },
  }
}

test('普通 Shell 在执行前得到本会话的额外目录权限，不污染其他会话和部署', async t => {
  const h = await start(t)
  await h.execute(h.a, async exec => {
    const resolved = h.root.get('sandboxPolicy').resolve({ session: h.a })
    assert.equal(resolved.mode, 'workspace-write')
    assert.deepEqual(resolved.additionalWritableRoots, [h.paths.extra])
    assert.deepEqual(workspaceWritableRoots(resolved), [h.paths.workspace, h.paths.extra])
    assert.equal(exec.arguments.sandbox_permissions, undefined)
    assert.deepEqual(h.roots(h.b), [])
    assert.deepEqual(h.roots(), [])
    assert.equal(workspaceWritableRoots(resolved).includes(h.paths.outside), false)
  })
  // Cordis 每次读取服务可返回新代理；重复调用不得重复注册。
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [h.paths.extra])
})

test('Linux 真实 Shell 可写已授权目录，目录外、其他 Bot 和撤销后的写入仍被沙箱拒绝', { skip: process.platform !== 'linux' }, async t => {
  // Linux 沙箱允许写 /tmp；反向断言必须把夹具放在临时区之外的独立测试目录。
  if (within(await realpath(process.cwd()), '/tmp')) { t.skip('当前目录位于沙箱允许的临时区'); return }
  const h = await start(t, { baseDir: process.cwd() })
  const [{ default: SubprocessLocal }, { default: SandboxLocal }, { default: SandboxBash }] = await Promise.all([
    import('@deepseek-ai/dsh-subprocess-local'),
    import('@deepseek-ai/dsh-sandbox-local'),
    import('@deepseek-ai/dsh-bash-sandbox'),
  ])
  await h.root.plugin(SubprocessLocal)
  await h.root.plugin(SandboxLocal)
  await h.root.plugin(SandboxBash)
  const shell = h.root.get('shell')
  const touch = (session, path) => h.execute(session, async () => {
    const execution = await shell.execute(shell.resolve({
      command: `touch -- '${path.replaceAll("'", "'\\''")}'`,
      workdir: h.paths.workspace,
      sandboxPolicy: h.root.get('sandboxPolicy').resolve({ session }),
    }))
    return execution.result()
  })
  const allowed = join(h.paths.extra, 'allowed.txt')
  const written = await touch(h.a, allowed)
  assert.equal(written.exitCode, 0, written.stderr.text)
  assert.equal(written.sandbox.mode, 'workspace-write')
  assert.equal((await stat(allowed)).isFile(), true)
  for (const [session, path] of [[h.a, join(h.paths.outside, 'denied.txt')], [h.b, join(h.paths.extra, 'other-bot.txt')]]) {
    const denied = await touch(session, path)
    assert.notEqual(denied.exitCode, 0)
    assert.equal(denied.sandbox.denied, true, denied.stderr.text)
    await assert.rejects(stat(path), { code: 'ENOENT' })
  }
  h.state.bots.a.extraDirs = []
  h.saved()
  const revoked = join(h.paths.extra, 'revoked.txt')
  const denied = await touch(h.a, revoked)
  assert.notEqual(denied.exitCode, 0)
  assert.equal(denied.sandbox.denied, true, denied.stderr.text)
  await assert.rejects(stat(revoked), { code: 'ENOENT' })
})

test('只读会话和本地 CLI 不获得额外写权限', async t => {
  const h = await start(t)
  setSandboxMode(h.a, 'read-only')
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [])
  assert.equal(h.root.get('sandboxPolicy').resolve({ session: h.a }).mode, 'read-only')
  setSandboxMode(h.a, 'workspace-write')
  h.state.bots.a.engine = 'codex'
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [])
})

test('移除目录立即撤销本增补的授权，保留其他调用方的注册和已有策略快照', async t => {
  const h = await start(t)
  const external = h.root.get('sandboxPolicy').registerWritableRoot(h.a, h.paths.group)
  t.after(external)
  await h.execute(h.a)
  const snapshot = h.root.get('sandboxPolicy').resolve({ session: h.a })
  h.state.bots.a.extraDirs = []
  h.saved()
  assert.deepEqual(h.roots(h.a), [h.paths.group])
  assert.deepEqual(snapshot.additionalWritableRoots, [h.paths.group, h.paths.extra])
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [h.paths.group])
})

test('群成员继承有效目录，群固定工作区后撤销成员私聊目录，转发会话不继承', async t => {
  const h = await start(t)
  const member = h.session('ga')
  await h.execute(member)
  assert.deepEqual(h.roots(member), [h.paths.extra, h.paths.group])
  h.state.rooms.room.workDir = h.paths.workspace
  h.saved()
  assert.deepEqual(h.roots(member), [])
  await h.execute(member)
  assert.deepEqual(h.roots(member), [h.paths.group])
  const relay = h.session('room')
  await h.execute(relay)
  assert.deepEqual(h.roots(relay), [])
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [h.paths.extra])
})

test('新建或恢复的 Session 重新注册，释放与换段不保留旧授权，子会话不继承', async t => {
  const h = await start(t)
  await h.execute(h.a)
  h.ctx.emit('agent/disposed', { agent: { id: h.a.id, session: h.a } })
  assert.deepEqual(h.roots(h.a), [])
  // 宿主恢复时既可能复用 Session，也可能载入新对象。
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [h.paths.extra])
  const fresh = h.session('fresh')
  h.chats.delete('a')
  h.chats.set('fresh', 'a')
  h.state.bots.a.sessionId = 'fresh'
  h.saved()
  assert.deepEqual(h.roots(h.a), [])
  await h.execute(fresh)
  assert.deepEqual(h.roots(fresh), [h.paths.extra])
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [])
  const subagent = h.session('child')
  await h.execute(subagent)
  assert.deepEqual(h.roots(subagent), [])
})

test('缺失、数据、隐私和被替换为链接的目录不授予原生写权限', async t => {
  const h = await start(t)
  const linked = join(h.paths.outside, 'link')
  await symlink(h.paths.extra, linked, process.platform === 'win32' ? 'junction' : 'dir')
  h.state.bots.a.extraDirs = [h.paths.data, h.paths.private, join(h.paths.outside, 'missing'), linked, 'relative', 'bad\0path', h.paths.extra]
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [h.paths.extra])
})

test('异步检查期间移除目录，不会在保存后补回已撤销的授权', async t => {
  const h = await start(t)
  let checking
  let finish
  const started = new Promise(resolve => { checking = resolve })
  const wait = new Promise(resolve => { finish = resolve })
  h.rt.guarded = async () => { checking(); await wait; return false }
  const executing = h.execute(h.a)
  await started
  h.state.bots.a.extraDirs = []
  h.saved()
  finish()
  await executing
  assert.deepEqual(h.roots(h.a), [])
})

test('释放期间未完成的检查不得重新授权，恢复后的新调用可以登记', async t => {
  const h = await start(t)
  let checking
  let finish
  const started = new Promise(resolve => { checking = resolve })
  const wait = new Promise(resolve => { finish = resolve })
  h.rt.guarded = async () => { checking(); await wait; return false }
  const executing = h.execute(h.a)
  await started
  h.ctx.emit('agent/disposed', { agent: { id: h.a.id, session: h.a } })
  finish()
  await executing
  assert.deepEqual(h.roots(h.a), [])
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [h.paths.extra])
})

test('重新检查失败时清除旧注册并传播错误，不继续执行工具', async t => {
  const h = await start(t)
  await h.execute(h.a)
  h.rt.guarded = async () => { throw new Error('validation failed') }
  let executed = false
  await assert.rejects(h.execute(h.a, async () => { executed = true }), /validation failed/)
  assert.equal(executed, false)
  assert.deepEqual(h.roots(h.a), [])
})

test('外部状态接管和插件卸载撤销注册，迟到检查不能重新授权', async t => {
  const h = await start(t)
  await h.execute(h.a)
  h.adopted()
  assert.deepEqual(h.roots(h.a), [])
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [h.paths.extra])
  await h.ctx.dispose()
  assert.deepEqual(h.roots(h.a), [])
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [])
})

test('注册失败清理本次部分授权，不影响其他调用方', async t => {
  const h = await start(t)
  const real = h.root.get('sandboxPolicy')
  const external = real.registerWritableRoot(h.a, h.paths.outside)
  t.after(external)
  h.state.bots.a.extraDirs = [h.paths.extra, h.paths.group]
  const failing = {
    resolve: request => real.resolve(request),
    registerWritableRoot: (session, directory) => {
      if (directory === h.paths.group) throw new Error('registration failed')
      return real.registerWritableRoot(session, directory)
    },
  }
  h.policy(() => failing)
  await assert.rejects(h.execute(h.a), /registration failed/)
  assert.deepEqual(h.roots(h.a), [h.paths.outside])
})

test('旧宿主保留原审批方式，不自动同意 Shell 提权', async t => {
  const h = await start(t)
  h.policy(() => ({ resolve: () => ({ mode: 'workspace-write' }) }))
  await h.execute(h.a)
  assert.deepEqual(h.roots(h.a), [])
  const result = await h.dispatch('approval/request', {
    agent: { id: h.a.id, session: h.a }, callId: 'shell-1',
    reason: 'escalate sandbox to danger-full-access: shell',
  }, async () => 'asked-user')
  assert.equal(result, 'asked-user')
  const text = h.ctx.sections.get('bot-extra-folders').text({ agent: { id: h.a.id } })
  assert.match(text, /shell command.*asks the user/)
})

test('模型下一步前同步原生目录，提示词说明普通调用和平台限制', async t => {
  const h = await start(t)
  await h.dispatch('agent/pre-step', { agent: { id: h.a.id, session: h.a } })
  assert.deepEqual(h.roots(h.a), [h.paths.extra])
  const text = h.ctx.sections.get('bot-extra-folders').text({ agent: { id: h.a.id } })
  assert.match(text, /workspace-write/)
  assert.match(text, /Windows/)
  assert.doesNotMatch(text, /A shell command that changes files there asks the user/)
})
