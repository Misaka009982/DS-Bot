// 仅用于隔离诊断分支的云端探针；保留原五秒断言并观察其后实际进展。
import { readFileSync, writeFileSync } from 'node:fs'
const path = 'ds-bot/test/context-switch-pruner.test.js'
let source = readFileSync(path, 'utf8')
const replace = (before, after) => {
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  before = before.replace(/\n/g, eol)
  after = after.replace(/\n/g, eol)
  if (source.split(before).length !== 2) throw new Error('诊断锚点不唯一')
  source = source.replace(before, after)
}
replace("test('Codex update_bot saves a handoff note after interrupting its own suspended turn', { timeout: 15_000 }", "test('Codex update_bot saves a handoff note after interrupting its own suspended turn', { timeout: 45_000 }")
replace("  const folder = join(workspace, 'project-alpha')\n  mkdirSync(folder)", `  const startedAt = performance.now()
  const stages = []
  for (const method of ['localAgentNote', 'createSession', 'writeSegmentNote', 'closeLocalAgentSession', 'moveSchedules', 'save']) {
    const original = rt[method]
    if (typeof original !== 'function') continue
    t.mock.method(rt, method, async function (...args) {
      const event = { method, start: Math.round(performance.now() - startedAt) }
      stages.push(event)
      try { return await original.apply(this, args) }
      finally { event.end = Math.round(performance.now() - startedAt) }
    })
  }
  const snapshot = label => {
    const requests = existsSync(join(home, 'codex.jsonl')) ? readFileSync(join(home, 'codex.jsonl'), 'utf8').trim().split('\\n').map(line => JSON.parse(line)) : []
    const bot = rt.botOf('m1')
    t.diagnostic(JSON.stringify({ label, elapsed: Math.round(performance.now() - startedAt), stages, archived,
      bot: { sessionId: bot.sessionId, segments: bot.segments },
      switches: [...rt.switchJobs()].map(job => ({ started: job.started, moved: job.moved, kept: job.kept, noteFailed: job.noteFailed, folder: job.folder, resume: job.resume })),
      requests: requests.map(entry => ({ method: entry.method, threadId: entry.params?.threadId, turnId: entry.params?.turnId, input: entry.params?.input?.map(item => item.text?.slice(0, 80)) })),
    }))
  }
  const folder = join(workspace, 'project-alpha')
  mkdirSync(folder)`)
replace("  assert.ok(await waitFor(() => archived.includes('m1')), 'old part was not archived')", `  snapshot('对话已空闲')
  const archivedWithinFiveSeconds = await waitFor(() => archived.includes('m1'))
  snapshot('原五秒等待结束')
  if (!archivedWithinFiveSeconds) {
    await waitFor(() => archived.includes('m1'), 20_000)
    snapshot('追加观测结束')
  }
  assert.ok(archivedWithinFiveSeconds, 'old part was not archived within the original five-second wait')`)
writeFileSync(path, source, 'utf8')
console.log('已添加交接阶段时序；原五秒结果仍决定本用例是否通过。')
