// 使用上游现有协作数据库读取等待状态；不为检查创建数据库或启动会话。
export function pendingCoordination(rt, sessionId, { allowRunning = false } = {}) {
  const db = rt.existingCoordDb?.()
  if (!db) return undefined
  const address = rt.logicalAddressOf?.(sessionId)
  const work = (address ? db.getWorkByLogicalAddress(address) : undefined) ?? db.getWorkBySessionId(sessionId)
  if (!work || ['done', 'failed', 'stopped'].includes(work.status)) return false
  if (['queued', 'waiting', 'paused', 'needs_verification', 'stopping'].includes(work.status)) return true
  if (!allowRunning && (work.status === 'running' || work.activeDeliveryKey != null)) return true
  return db.listWaits({ workId: work.workId, status: 'open', limit: 1 }).length > 0
    || db.listCalls({ parentWorkId: work.workId, status: 'open', limit: 1 }).length > 0
    || db.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: 1 }).length > 0
}
