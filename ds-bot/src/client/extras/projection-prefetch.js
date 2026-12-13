// 冷会话的投影可能需要回放整份日志。各轮团队刷新共用窗口内的两个读取名额。
const PREFETCH_LIMIT = 2

export function createProjectionPrefetch(refresh, onError) {
  let known = new Set()
  const pending = new Set()
  const reading = new Set()
  let shown
  let stopped = false

  async function drain() {
    while (pending.size > 0) {
      const id = pending.has(shown) ? shown : pending.values().next().value
      pending.delete(id)
      reading.add(id)
      try {
        await refresh(id)
      } catch (error) {
        onError(error)
      } finally {
        reading.delete(id)
      }
    }
  }

  return {
    prioritize(id) { shown = id },
    update(ids) {
      if (stopped) return
      for (const id of pending) if (!ids.has(id)) pending.delete(id)
      for (const id of ids) if (!known.has(id) && !reading.has(id)) pending.add(id)
      known = ids
      while (pending.size > 0 && reading.size < PREFETCH_LIMIT) void drain()
    },
    dispose() {
      stopped = true
      pending.clear()
      known.clear()
    },
  }
}
