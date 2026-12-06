import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

// 仅用于隔离云端夹具；不读取用户数据，不改断言和运行逻辑。
const root = resolve(process.argv[2])
function patch(file, changes) {
  const path = resolve(root, file)
  let source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
  for (const [before, after] of changes) {
    if (source.split(before).length !== 2) throw new Error(`探针锚点不唯一：${file}: ${before}`)
    source = source.replace(before, after)
  }
  writeFileSync(path, source, 'utf8')
}
patch('ds-bot/src/host/parts.js', [
  ["    const tokens = measured?.totalTokens\n    if (lines !== undefined", "    const tokens = measured?.totalTokens\n    console.log('PROBE idle', JSON.stringify({ id: agent.id, tokens, lines, base: partBase.get(agent.id), status: agent.status, measured }))\n    if (lines !== undefined"],
  ["      const prunableOnly = pruner !== undefined && dry !== undefined && dry.count > 0 && tokens - dry.saved < lines.check", "      const prunableOnly = pruner !== undefined && dry !== undefined && dry.count > 0 && tokens - dry.saved < lines.check\n      console.log('PROBE prune-dry', JSON.stringify({ id: agent.id, tokens, lines, dry, prunableOnly }))"],
  ["    const place = placeOf(agent.id)\n    if (place === undefined || switches.has(agent.id) || readOnly()) return false", "    const place = placeOf(agent.id)\n    console.log('PROBE switch', JSON.stringify({ id: agent.id, idle, overflow, status: agent.status, place }))\n    if (place === undefined || switches.has(agent.id) || readOnly()) return false"],
  ["    const pruned = await pruneToolResults(agent, { inTurn: true, target: lines.hard, signal: payload.signal })", "    console.log('PROBE hard-before', JSON.stringify({ id: agent.id, tokens, lines }))\n    const pruned = await pruneToolResults(agent, { inTurn: true, target: lines.hard, signal: payload.signal })\n    console.log('PROBE hard-after', JSON.stringify({ pruned, measured: measureOf(agent.session) }))"],
  ["    if (fresh === undefined && tokens !== undefined && tokens > 0) lowerPartBase(agent.id, tokens)", "    console.log('PROBE pre-step', JSON.stringify({ id: agent.id, step: payload.step, tokens, lines, fresh, base: partBase.get(agent.id) }))\n    if (fresh === undefined && tokens !== undefined && tokens > 0) lowerPartBase(agent.id, tokens)"],
])
for (const file of ['context-pr1-durability.test.js', 'context-switch-pruner.test.js']) {
  patch(`ds-bot/test/${file}`, [
    ["      const sys = req.system ?? ''", "      const sys = req.system ?? ''\n      console.log('PROBE llm', JSON.stringify({ purpose: req.purpose, sessionId: req.sessionId, systemChars: sys.length, tools: req.tools?.length, messages: req.messages?.length }))"],
  ])
}
console.log('诊断探针已加入，原测试断言与超时保持不变。')
