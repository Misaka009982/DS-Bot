import { pendingCoordination } from './pending-work.js'

const failure = (code, message) => Object.assign(new Error(message), { code })
const queued = agent => [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
const referenceKeys = new Set(['sessionId', 'fromPart', 'toPart', 'targetSessionId', 'sourceSessionId', 'toId'])
const references = (value, id) => value !== null && typeof value === 'object'
  && Object.entries(value).some(([key, entry]) => referenceKeys.has(key) && entry === id || references(entry, id))
export const settingsKey = bot => JSON.stringify([bot.model, bot.appliedModel, bot.effort, bot.permission, bot.workDir, bot.agentPreset])
const hasPendingWork = (rt, id) => rt.waitsForApproval?.(id) || rt.hasSubagents?.(id)
  || (rt.runningJobs?.(id)?.length ?? 0) > 0 || rt.state.questions[id] !== undefined
  || rt.state.views?.[id] !== undefined || rt.hasPendingRecovery?.(id) === true
  || (pendingCoordination(rt, id) ?? (references(rt.state.works, id) || references(rt.state.inflight, id)))
const busy = () => failure('bot/busy', '当前会话仍有运行、排队或待处理的操作，请先完成或停止后再换段。')

export function checkIdle(rt, agent) {
  const id = agent.id
  const live = rt.live.get(id)
  if (agent.status !== 'idle' || live?.turn !== undefined || live?.pending !== undefined || queued(agent).length > 0
    || rt.effortReplayTurn?.(id) !== undefined
    || rt.isSwitchingPart(id) || rt.isHandingOff?.(id) || hasPendingWork(rt, id) || rt.state.switching[id] !== undefined) {
    throw busy()
  }
}

export function install(rt) {
  // 只补目标暂停与提交前校验；创建、分段历史、消息转交和归档全部使用上游事务。
  rt.extraPrepareNewPart = async (bot, agent, authorize = () => {}) => {
    const key = settingsKey(bot)
    const check = () => {
      authorize()
      if (rt.readOnly() !== undefined) throw failure('bot/read-only', rt.readOnly())
      if (rt.botOf(bot.id) !== bot || rt.chatOf(bot.id) !== agent.id || key !== settingsKey(bot)) {
        throw failure('bot/stale', '当前会话或 Bot 设置已变化，请刷新后重试换段。')
      }
      if (rt.effortReplayTurn?.(agent.id) !== undefined) throw busy()
    }
    check()
    await rt.extraPauseGoal?.(bot.id, '用户要求换到新的一段，目标保留并暂停，请核对后恢复。')
    check()
    return check
  }

  // 兼容已打开的旧客户端和主 Bot 工具，底层不再维护另一套新建会话流程。
  rt.extraNewSession = async (body, authorize = () => {}) => {
    const { botId, sessionId } = body
    if (typeof botId !== 'string' || typeof sessionId !== 'string' || !sessionId
      || Object.keys(body).some(key => key !== 'botId' && key !== 'sessionId')) {
      throw failure('bot/invalid', '请选择当前 Bot 的会话。')
    }
    const bot = rt.botOf(botId)
    if (bot === undefined) throw failure('bot/not-found', '找不到这个 Bot。')
    const check = () => {
      authorize()
      if (rt.readOnly() !== undefined) throw failure('bot/read-only', rt.readOnly())
      if (rt.botOf(botId) !== bot || rt.chatOf(botId) !== sessionId) {
        throw failure('bot/stale', '当前会话已变化，请刷新后重试。')
      }
      if (hasPendingWork(rt, sessionId)) throw busy()
    }
    check()
    return (rt.withSessionLease ?? ((_id, fn) => fn()))(sessionId, async () => {
      const agent = await rt.resolveAgent(sessionId)
      check()
      checkIdle(rt, agent)
      if (typeof agent.runMaintenance !== 'function' || typeof rt.recoverNewPart !== 'function') {
        throw failure('bot/unavailable', '当前宿主不支持安全换段。')
      }
      const result = await rt.recoverNewPart(botId, sessionId, { manual: true, clean: true }, check)
      return { botId, sessionId: result.sessionId }
    })
  }
}
