import { isForegroundReply } from '../../shared/extras/delegation-replies.js'
import { HANDOFF_ACK, isSilentTurnText, REPLY_KIND, SOURCE_KIND } from '../constants.js'
import { TERMINAL_WORK_STATUSES } from '../coordination-db.js'
import { isContextOnlySource } from '../context-messages.js'
import { absoluteLinks } from '../links.js'
import { stripReasoning } from '../text.js'
import { sameConversation } from '../threads.js'
import { writesToolCall } from '../turns.js'
import { botReplyMode } from './settings.js'

// 同一个私聊可能同时承载用户对话与另一项委派，不能仅凭会话编号认领结果。
export const isPrivateDelegation = work => work?.kind === 'task' && work.originKind === 'bot'
  && !!work.parentWorkId && !work.roomId && !work.apiRunId && !work.meta?.fromRoom

export function privateChatReady(rt, work, sessionId, { cardsChecked = false } = {}) {
  if (!sessionId || work.sessionId !== sessionId || work.roomId || work.apiRunId
    || rt.chatOwners?.get(sessionId) !== work.botId || rt.chatOf?.(work.botId) !== sessionId
    || rt.groupOwners?.has(sessionId) || rt.taskOwners?.has(sessionId)) return false
  const live = rt.live?.get(sessionId)
  if (live?.retrying || live?.cut || live?.carry || live?.switched) return false
  const bot = rt.botOf?.(work.botId)
  const failure = bot?.failures?.[sessionId]
  // 普通失败保留到后续轮次成功结束。只有运行中的前台可以越过已确定属于前一轮的记录。
  if (failure && !(work.kind === 'foreground' && Number.isSafeInteger(failure.turn) && failure.turn > 0 && live?.turn > failure.turn)) return false
  return !!bot && !(bot.blocked && !bot.blocked.roomId)
    && !rt.isSwitchingPart?.(sessionId) && !rt.state?.switching?.[sessionId] && !rt.isHandingOff?.(sessionId)
    && !rt.hasPendingHandback?.(sessionId) && rt.effortReplayTurn?.(sessionId) === undefined
    && !rt.waitsForApproval?.(sessionId) && !rt.hasPendingApproval?.(sessionId)
    && (cardsChecked || (!rt.state?.questions?.[sessionId] && !rt.state?.views?.[sessionId]))
    && !rt.isAdoptingLiveWork?.() && rt.startupDispatchHoldReason?.(work) === undefined
}

export function isDelegationResult(db, work, row) {
  const payload = row.payload
  if (row.kind !== 'result' || row.workId !== work.workId || row.archived || !row.callId || !payload?.replyTo
    || payload.role !== 'reply' || payload.roomId || payload.workMeta?.roomId || payload.visibleScope === 'room'
    || (payload.sessionId && payload.sessionId !== work.sessionId)) return false
  const call = db.getCall(row.callId)
  if (call?.parentWorkId !== work.workId || call.callerBotId !== work.botId || call.roomId || call.visibleScope === 'room'
    || call.childWorkId !== payload.replyTo || call.calleeBotId !== row.senderBotId
    || call.returnAddress !== work.logicalAddress) return false
  const child = db.getWork(call.childWorkId)
  if (!isPrivateDelegation(child) || child.parentWorkId !== work.workId || child.botId !== row.senderBotId) return false
  // 中断通知和完成回执共用收件箱。前者只告知上级任务待核实，委派关系仍然开放。
  if (payload.interrupted || payload.held) {
    return payload.interrupted === true && payload.held === true && payload.outcome === undefined
      && payload.returnAddress === undefined && row.dedupKey === `call:${call.callId}:interrupted`
      && row.senderAddress === child.logicalAddress && child.status === 'needs_verification'
      && call.status === 'open' && call.deliveryStatus === 'pending'
  }
  return payload.returnAddress === work.logicalAddress && call.status === payload.outcome
    && call.deliveryStatus === 'delivered' && child.status === call.status
}

export function canJoinTurn(rt, db, work, agent) {
  if (botReplyMode(rt.state?.extras?.defaults) === 'queue') return false
  const id = agent?.id ?? agent?.session?.id
  const live = rt.live?.get(id)
  if (agent?.status !== 'running' || !Number.isInteger(live?.turn) || live.turn < 0
    || !privateChatReady(rt, work, id)) return false
  // 前台工作会跨换段复用，创建时的 executionKind 可能仍是上一个引擎。
  const capability = rt.localAgentCapability?.(work.botId)
  if (capability?.supportsSteer === false) return false
  if (work.kind === 'foreground') {
    const provider = agent.session?.requestHeader?.()?.config?.provider ?? agent.model?.current?.()?.provider
    if (capability?.isLocalAgent) {
      if (!provider || capability.route !== provider || capability.supportsSteer !== true) return false
    } else if (rt.isLocalAgentRoute?.(provider) || (work.executionKind !== 'dsh' && capability?.supportsSteer !== true)) return false
    // 旧版直接回传不占前台投递，所属工作可以已经空闲或仍在等其他子任务。
    if (!['running', 'idle', 'waiting', 'queued'].includes(work.status)) return false
    const info = live.info
    if (info === undefined) return (live.foregroundInput ?? live.userInput) === true || live.foregroundJobWake === true
    if (info.role === 'reply' && info.coordWorkId === undefined) {
      return isForegroundReply(info, work.botId) && matchesDirectReply(rt, db, work, info)
    }
    if (info.kind !== SOURCE_KIND || info.roomId || info.senderRoomId || info.work || info.workId || info.taskId
      || (info.coordWorkId !== undefined && info.coordWorkId !== work.workId)) return false
    if (info.role === 'reply') return info.coordWorkId === work.workId
    if (info.role === 'handoff') {
      return info.handoff === true && info.resume === true && !!info.handoffFrom && info.handoffFrom !== id
        && sameConversation(rt.state, work.botId, info.handoffFrom, id)
    }
    if (info.role === 'continue' || (info.role === 'resume' && info.resumed === true)) return true
    // 暂停后再恢复会更换 runId。旧续跑消息不能把新回执带入旧目标。
    if (info.role !== 'private-goal') return false
    const bot = rt.botOf(work.botId)
    const goal = bot.extras?.goal
    return !!goal?.id && !!goal.runId && !!goal.activation && rt.extraGoalView?.(bot)?.status === 'active'
      && info.goalId === goal.id && info.runId === goal.runId && info.activation === goal.activation
  }
  return work.executionKind === 'dsh' && !capability?.isLocalAgent && work.status === 'running'
    && isPrivateDelegation(work) && live.info?.coordWorkId === work.workId && !live.userInput
}

// 旧版用 work 标识前台，turns.js 会把它当成其他任务的来信并在轮末补发。
export function foregroundReplyMessage(message) {
  const { source } = message
  return source.work === undefined ? message : { ...message, source: { ...source, work: undefined } }
}

// 直传在入队并刷盘后才标记送达。这里仅凭本次已写入的双方记录核对，不能提前确认送达。
export function canSteerDirectReply(rt, agent, source, record) {
  const id = agent?.id ?? agent?.session?.id
  const botId = rt.chatOwners?.get(id)
  if (!isForegroundReply(source, botId) || source.coordWorkId !== undefined || typeof agent.steer !== 'function'
    || record?.to !== botId || record.from !== source.senderSessionId || record.role !== 'reply'
    || record.replyTo !== source.replyTo || record.audience === 'user'
    || rt.wasFallbackYielded?.(id) || rt.readOnly?.() !== undefined) return false
  const db = rt.existingCoordDb?.()
  if (!db || db.readonly || db.isClosed?.()) return false
  const work = db.getForegroundWork(botId)
  if (!work || !canJoinTurn(rt, db, work, agent)) return false
  if (rt.hasActiveSessionClaim?.(id) && !rt.hasActiveWorkClaim?.(work.workId, work.claimToken)) return false
  return matchesDirectReply(rt, db, work, source, record)
}

function matchesOriginalDelivery(work, source) {
  return source?.kind === SOURCE_KIND && !source.roomId && source.audience !== 'user' && !source.retried
    && source.coordWorkId === work.workId && source.coordClaimToken === work.claimToken
    && source.coordDeliveryKey === work.activeDeliveryKey && source.idempotencyKey === work.activeDeliveryKey
    && source.coordThroughSeq === work.claimedInboxSeq && source.coordRevision === work.claimedRevision
}

// 只核对原投递覆盖的未读批次。后到的消息仍由调度器独立确认。
export function matchesQueuedBatch(db, work, source) {
  if (!matchesOriginalDelivery(work, source) || work.revision !== work.claimedRevision
    || work.lastConsumedSeq >= work.claimedInboxSeq || source.coordExactSeq !== undefined) return false
  const rows = db.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: null })
    .filter(row => row.seq <= work.claimedInboxSeq)
  const last = rows.at(-1)
  return last?.payload?.replyTo === source.replyTo && last.senderBotId === source.senderSessionId
    && rows.every(row => isDelegationResult(db, work, row))
}

export function matchesDirectReply(rt, db, work, source, written) {
  if (source.coordClaimToken || source.coordDeliveryKey || source.coordThroughSeq !== undefined || source.coordExactSeq !== undefined
    || !source.exchangeId || source.exchangeId !== source.idempotencyKey) return false
  const child = db.getWork(source.replyTo)
  if (!isPrivateDelegation(child) || child.parentWorkId !== work.workId || child.botId !== source.senderSessionId
    || !TERMINAL_WORK_STATUSES.has(child.status)) return false
  const record = written ?? rt.deliveredReplyOf?.(child.botId, work.botId, child.workId)
  return record?.id === source.exchangeId && !record.roomId && record.workRef === source.workRef
}

// 漏掉 turn/end 时，插件里可能还留着一次已结束的投递。只把宿主明确关闭的同一轮交给巡检核实。
export function closedDelegationEntry(rt, work, agents) {
  const id = work.sessionId
  const live = rt.live?.get(id)
  if (!isPrivateDelegation(work) || !Number.isInteger(live?.turn) || live.turn !== work.activeTurn
    || !matchesOriginalDelivery(work, live.info) || live.userInput || live.pending || live.askedBackWork
    || live.joined?.length || live.later?.length || live.claimed?.length || live.calls?.size) return undefined
  const agent = agents?.get?.(id)
  if (agent?.status !== 'idle' || !agent.session || typeof agents.turnBoundaryOf !== 'function'
    || agent.inbox?.nextStep?.length !== 0 || agent.inbox?.nextTurn?.length !== 0
    || rt.hasSubagents?.(id) || rt.runningJobs?.(id)?.length || !privateChatReady(rt, work, id)) return undefined
  try {
    const boundary = agents.turnBoundaryOf(agent.session)
    if (boundary?.openTurnStartSeq === null && (boundary.lastTurn == null || boundary.lastTurn === live.turn)) return live
  } catch { /* 宿主无法确认边界时保留原轮次。 */ }
}

// redriveInbox 会重驱整个队列。仅允许尚未消费、属于当前投递的单条消息。
export function parkedDelegation(rt, db, work, agent) {
  const id = work.sessionId
  if (agent?.status !== 'idle' || !privateChatReady(rt, work, id) || rt.live?.get(id)?.turn !== undefined
    || rt.hasSubagents?.(id) || rt.runningJobs?.(id)?.length || work.revision !== work.claimedRevision
    || work.lastConsumedSeq >= work.claimedInboxSeq) return false
  const { nextStep, nextTurn } = agent.inbox ?? {}
  if (!Array.isArray(nextStep) || !Array.isArray(nextTurn) || nextStep.length + nextTurn.length !== 1) return false
  const source = (nextStep[0] ?? nextTurn[0])?.source
  if (!matchesOriginalDelivery(work, source)) return false
  const rows = db.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: 2 })
  if (rows.length !== 1 || rows[0].seq > work.claimedInboxSeq) return false
  if (source.role === 'reply') return work.kind === 'foreground' && isDelegationResult(db, work, rows[0])
  return isPrivateDelegation(work) && ['request', 'answer'].includes(source.role) && rows[0].kind === source.role
}

// 同一会话每次 turn/start 都会更新 activeTurn。只有后续轮次能确认为独立私聊时，才允许回到较早的投递。
function onlyPrivateChatsSince(events, end, activeTurn) {
  let turn = events[end].data.turn
  let open = false
  let userInput = false
  for (let i = end + 1; i < events.length; i += 1) {
    const event = events[i]
    if (event.seq !== events[end].seq + i - end) return false
    if (event.type === 'turn/start') {
      if (open || !Number.isInteger(event.data?.turn) || event.data.turn <= turn) return false
      turn = event.data.turn
      open = true
      userInput = false
    } else if (event.type === 'user/message') {
      const source = event.data?.source
      if (source?.coordWorkId || source?.work || source?.joined?.length || source?.handoff) return false
      if (isContextOnlySource(source)) continue
      if (!open || source?.kind !== 'user') return false
      userInput = true
    } else if (event.type === 'turn/end') {
      if (!open || !userInput || event.data?.turn !== turn || event.data.reason?.kind !== 'completed') return false
      open = false
    }
  }
  return !open && (activeTurn == null || activeTurn === turn)
}

// 问题卡答复由上游直接投递，不消费协作收件箱，需核对本次续接记录。
function matchesDelegationInput(work, source) {
  if (source?.joined?.length || source?.handoff || source?.senderRoomId || (source?.work && source.work !== work.workId)) return false
  if (source?.kind !== REPLY_KIND) {
    return matchesOriginalDelivery(work, source) && ['request', 'answer', 'reply'].includes(source.role)
  }
  const binding = work.meta?.activeDirectContinuation
  return source.coordDirectContinuation === true && !!source.coordContinuationToken && !source.retried
    && binding?.continuationToken === source.coordContinuationToken && binding.sessionId === work.sessionId
    && binding.claimToken === work.claimToken && binding.idempotencyKey === work.activeDeliveryKey
    && source.coordWorkId === work.workId && source.coordClaimToken === work.claimToken
    && source.coordDeliveryKey === work.activeDeliveryKey && source.idempotencyKey === work.activeDeliveryKey
}

// D2 摘要不能证明回答属于委派。只返回核实过的正文，结算和回传由上游统一处理。
export function completedDelegationText(work, status, events, inspect, folder) {
  if (!Array.isArray(events) || !work.claimToken || status.consumed !== true || !Number.isInteger(status.turn)
    || status.truncated || status.yielded || (status.idempotencyKey != null && status.idempotencyKey !== work.activeDeliveryKey)
    || (status.turnEndKind && status.turnEndKind !== 'completed') || status.interruptedTools?.length) return undefined
  const start = events.findLastIndex(event => event.type === 'turn/start' && event.data?.turn === status.turn)
  if (start < 0 || !Number.isInteger(events[start].seq)) return undefined
  let info
  const texts = []
  let finalText
  for (let i = start + 1; i < events.length; i += 1) {
    const event = events[i]
    if (event.type === 'turn/start' || event.seq !== events[start].seq + i - start) return undefined
    if (event.type === 'user/message') {
      const source = event.data?.source
      if (source?.kind === 'user') return undefined
      if (isContextOnlySource(source)) continue
      if (info || !matchesDelegationInput(work, source)) return undefined
      info = source
    }
    if (event.type === 'tool/call' || event.type === 'tool/result') {
      if (!info) return undefined
      finalText = undefined
    }
    if (event.type === 'assistant/message') {
      if (!info) return undefined
      const blocks = event.data?.message?.content
      if (!Array.isArray(blocks)) return undefined
      const text = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
        .map(block => block.text).join('\n\n').trim()
      finalText = blocks.some(block => block?.type === 'tool-call') ? undefined : text
      if (text && text !== HANDOFF_ACK) texts.push(absoluteLinks(text, folder))
    }
    if (event.type !== 'turn/end') continue
    if (!info || event.data?.turn !== status.turn || event.data.reason?.kind !== 'completed'
      || (status.turnStartSeq != null && status.turnStartSeq !== events[start].seq)
      || (status.turnEndSeq != null && status.turnEndSeq !== event.seq)
      || !onlyPrivateChatsSince(events, i, work.activeTurn)) return undefined
    const original = inspect(events.slice(start, i + 1), { idempotencyKey: work.activeDeliveryKey })
    if (original.status !== 'completed' || !original.consumed || original.interruptedTools?.length) return undefined
    // 只有工具且全部结束时，交给上游选择暂存答复或无正文提示。进度文字不能作为最终答复。
    if (!finalText && !original.assistantText && original.toolCalls > 0) return ''
    if (!finalText || finalText === HANDOFF_ACK || isSilentTurnText(stripReasoning(finalText)) || writesToolCall(finalText)) return undefined
    return texts.join('\n\n')
  }
}
