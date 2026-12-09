// 只合并消息之间连续的工具行；原调用与消息均不改写。
// 独立于详情格式化，避免桌面首屏通过共享分块提前载入按需展示代码。
export function groupToolRows(items, sessionId) {
  const rows = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') { rows.push(item); continue }
    const previous = rows.at(-1)
    const scope = row => JSON.stringify([row.sessionId ?? sessionId, ...new Set((row.tools ?? []).map(tool => tool.sessionId ?? row.sessionId ?? sessionId))])
    if (item.kind === 'steps' && item.tools?.length && previous?.kind === 'steps' && scope(previous) === scope(item)) {
      previous.tools.push(...item.tools)
      if (typeof item.time === 'number') previous.end = item.time
    } else rows.push(item.kind === 'steps' ? { ...item, tools: [...(item.tools ?? [])] } : item)
  }
  return rows
}
