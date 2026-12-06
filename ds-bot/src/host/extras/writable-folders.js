import { isAbsolute } from 'node:path'
import { within } from '../folders.js'
import { serviceOf, unwrapService } from '../services.js'

// 只向真实 Session 注册已授权目录；不推断 Shell 命令、不代答 Shell 的全权限审批。
export function installWritableFolders(rt, extraDirsOfSession, onLocalAgent) {
  const { ctx } = rt
  const registrations = new Map()
  const pending = new WeakMap()
  const releases = new WeakMap()
  let stopped = false
  let generation = 0
  const policyOf = () => serviceOf(ctx, 'sandboxPolicy')
  const available = () => typeof policyOf()?.registerWritableRoot === 'function'

  const scopeOf = (session, policy) => {
    if (stopped || rt.readOnly() !== undefined || !rt.isBotSession(session.id)) return undefined
    const bot = rt.botOf(rt.selfOf(session.id))
    if (bot === undefined || bot.private === true || onLocalAgent(bot)) return undefined
    if (typeof policy?.registerWritableRoot !== 'function' || policy.resolve({ session }).mode !== 'workspace-write') return undefined
    const group = rt.groupOwners.get(session.id)
    const room = group === undefined ? undefined : rt.roomOf(group.roomId)
    if (group !== undefined && (!room?.members?.includes(bot.id) || room.sessions?.[bot.id] !== session.id)) return undefined
    const dirs = extraDirsOfSession(session.id)
    if (dirs.length === 0) return undefined
    // 同时观察数据根和隐私目录；异步检查不能把已变更的权限快照重新装回去。
    const privateDirs = [...(rt.state.privateArchives ?? []), ...Object.values(rt.state.bots).filter(entry => entry.private === true)]
      .map(entry => [entry.id, entry.workDir])
    const key = JSON.stringify([bot.id, group?.roomId, room?.workDir, dirs, rt.teamFolder(), rt.home, rt.dshHome, process.env.DS_BOT_USER_DSH_HOME, privateDirs])
    return { dirs, key }
  }
  const revoke = (session) => {
    const entry = registrations.get(session)
    if (entry === undefined) return
    registrations.delete(session)
    for (const dispose of entry.roots.values()) dispose()
    entry.roots.clear()
  }
  const clear = () => {
    generation += 1
    for (const session of registrations.keys()) revoke(session)
  }
  const prune = () => {
    const policy = policyOf()
    for (const [session, entry] of registrations) {
      try {
        if (entry.service !== unwrapService(policy) || entry.key !== scopeOf(session, policy)?.key) revoke(session)
      } catch {
        revoke(session)
      }
    }
  }

  async function refresh(session, release) {
    await rt.load()
    if (release !== releases.get(session)) return
    const policy = policyOf()
    const scope = scopeOf(session, policy)
    let entry = registrations.get(session)
    if (entry !== undefined && (entry.service !== unwrapService(policy) || entry.key !== scope?.key)) {
      revoke(session)
      entry = undefined
    }
    if (scope === undefined) return
    const epoch = generation
    const dirs = []
    for (const dir of scope.dirs) {
      if (typeof dir !== 'string' || !isAbsolute(dir) || dir.includes('\0') || !await rt.isFolder(dir)) continue
      const physical = await rt.real(dir)
      // 保存的是物理路径；旧目录被替换为链接后不得把权限转授给链接目标。
      if (!within(physical, dir) || !within(dir, physical) || await rt.guarded(dir) || await rt.privateClash?.(dir)) continue
      dirs.push(dir)
    }
    if (epoch !== generation || release !== releases.get(session) || unwrapService(policyOf()) !== unwrapService(policy) || scopeOf(session, policy)?.key !== scope.key) {
      revoke(session)
      return
    }
    entry ??= { key: scope.key, service: unwrapService(policy), roots: new Map() }
    registrations.set(session, entry)
    for (const [dir, dispose] of entry.roots) {
      if (!dirs.includes(dir)) { dispose(); entry.roots.delete(dir) }
    }
    for (const dir of dirs) {
      if (!entry.roots.has(dir)) entry.roots.set(dir, policy.registerWritableRoot(session, dir))
    }
    if (entry.roots.size === 0) registrations.delete(session)
  }

  const sync = async (session) => {
    if (session === undefined || stopped) return
    if (!available()) { revoke(session); return }
    // 同一 Session 的并行工具共享串行刷新，避免重复注册或迟到的授权覆盖撤销。
    const release = releases.get(session)
    const job = (pending.get(session) ?? Promise.resolve()).catch(() => {}).then(() => refresh(session, release)).catch(error => {
      revoke(session)
      throw error
    })
    pending.set(session, job)
    try { await job } finally {
      if (pending.get(session) === job) pending.delete(session)
    }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    await sync(payload.agent?.session)
    return next()
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const session = agent?.session
    // Agent 恢复时可能复用 Session 对象；只作废释放前的检查，不永久禁用该对象。
    if (session !== undefined) { releases.set(session, (releases.get(session) ?? 0) + 1); revoke(session) }
  })
  ctx.effect(() => {
    const offSaved = rt.onSaved?.(prune)
    const offAdopted = rt.onAdopted?.(clear)
    return () => { stopped = true; offSaved?.(); offAdopted?.(); clear() }
  }, 'ds-bot: 额外目录会话授权')

  return { sync, available }
}
