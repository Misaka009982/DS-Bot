import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

// 只修改云端临时检出的夹具；保持原断言与五秒等待，额外观察失败后的恢复阶段。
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
patch('ds-bot/test/orphan-tool-use-recovery.test.js', [
  ['const NOTE_SECTIONS = [', `let probeHost
const trace = (phase, data = {}) => globalThis.__recoveryProbe?.trace(phase, data)
const NOTE_SECTIONS = [`],
  ['  const deadline = Date.now() + timeoutMs\n  while (Date.now() < deadline) {\n    if (predicate()) return true', `  const started = Date.now()
  const caller = new Error().stack.split('\\n')[2]?.trim()
  const deadline = started + timeoutMs
  trace('wait-start', { caller, timeoutMs })
  while (Date.now() < deadline) {
    if (predicate()) { trace('wait-end', { caller, ms: Date.now() - started, ok: true }); return true }`],
  ['  return predicate()\n}', `  const ok = predicate()
  trace('wait-end', { caller, ms: Date.now() - started, ok, state: probeHost?.snapshot() })
  if (!ok && probeHost) probeHost.timedOut = true
  return ok
}`],
  ["  const root = new Context()\n  await mountAgentLoopTestDependencies(root)", `  const probeStarted = Date.now()
  const probe = { timedOut: false, trace: (phase, data = {}) => console.log('RECOVERY_PROBE', JSON.stringify({ name: t.name, at: Date.now(), ms: Date.now() - probeStarted, phase, ...data })) }
  probeHost = probe
  globalThis.__recoveryProbe = probe
  const root = new Context()
  probe.trace('boot-start')
  await mountAgentLoopTestDependencies(root)`],
  ['      const logicalSessionId = originalSessionByRequest.get(req.messages) ?? req.sessionId', `      const logicalSessionId = originalSessionByRequest.get(req.messages) ?? req.sessionId
      probe.trace('model-call', { id: logicalSessionId, purpose: req.purpose, calls: calls.length, notes: noteCalls.length })`],
  ["    warnings.push(args.map(String).join(' '))", "    probe.trace('warn', { text: args.map(String).join(' ') })\n    warnings.push(args.map(String).join(' '))"],
  ['  await rt.load()\n\n  const { agent: dmAgent }', `  for (const key of ['save', 'createSession', 'resolveAgent', 'ensureCapabilities', 'writeSegmentNote', 'moveSchedules', 'heldBack']) {
    const original = rt[key]
    if (typeof original !== 'function') continue
    rt[key] = async function (...args) {
      const started = Date.now()
      probe.trace(key + '-start', { id: typeof args[0] === 'string' ? args[0] : undefined })
      try { return await original.apply(this, args) }
      finally { probe.trace(key + '-end', { msSpent: Date.now() - started, current: rt.chatOf?.('b1') }) }
    }
  }
  probe.snapshot = () => ({ current: rt.chatOf?.('b1'), switching: rt.state.switching, calls: calls.map(c => c.sessionId), notes: noteCalls.length, sessions: ['dm-b1', 'grp-b1', 'part-1', 'part-2'].map(id => {
    const agent = agents.get(id)
    return agent ? { id, status: agent.status, inbox: { step: agent.inbox.nextStep.length, turn: agent.inbox.nextTurn.length }, events: agent.session.snapshotEvents().slice(-6).map(e => ({ seq: e.seq, type: e.type, turn: e.data?.turn, reason: e.data?.reason?.kind })) } : { id }
  }) })
  await rt.load()
  probe.trace('boot-loaded')

  const { agent: dmAgent }`],
  ['  t.after(async () => {\n    await root.fiber.dispose()', `  t.after(async () => {
    probe.trace('test-ended', { state: probe.snapshot(), timedOut: probe.timedOut })
    if (probe.timedOut) {
      await new Promise(resolve => setTimeout(resolve, 10_000))
      probe.trace('after-failed-assertion', { state: probe.snapshot() })
    }
    probe.trace('dispose-start')
    await root.fiber.dispose()`],
])
patch('ds-bot/src/host/parts.js', [
  ['    const delay = HELD_RETRY_MS[Math.min(heldRetryCount, HELD_RETRY_MS.length - 1)]', `    const delay = HELD_RETRY_MS[Math.min(heldRetryCount, HELD_RETRY_MS.length - 1)]
    globalThis.__recoveryProbe?.trace('held-retry-scheduled', { delay, sources: Object.keys(state.switching ?? {}) })`],
  ['    heldRetryTimer = setTimeout(() => {\n      heldRetryTimer = undefined', `    heldRetryTimer = setTimeout(() => {
      globalThis.__recoveryProbe?.trace('held-retry-start')
      heldRetryTimer = undefined`],
  ['      const before = inspectHandoffState(fresh, match)', `      const before = inspectHandoffState(fresh, match)
      globalThis.__recoveryProbe?.trace('handoff-flush-before', { id: fresh.id, pass, state: before.state })`],
  ['    let existing = inspectHandoffState(fresh, matchesExistingHandoff)', `    let existing = inspectHandoffState(fresh, matchesExistingHandoff)
    globalThis.__recoveryProbe?.trace('handoff-existing', { oldSessionId, targetId, state: existing.state })`],
  ['  async function runSwitch(agent, job) {', `  async function runSwitch(agent, job) {
    globalThis.__recoveryProbe?.trace('switch-start', { id: agent.id, repair: job.toolHistoryRepair })`],
  ['    await rt.save()\n    for (let attempt = 1; ; attempt += 1) {\n      await agent.whenIdle()', `    await rt.save()
    globalThis.__recoveryProbe?.trace('switch-saved', { id: agent.id })
    for (let attempt = 1; ; attempt += 1) {
      await agent.whenIdle()
      globalThis.__recoveryProbe?.trace('switch-idle', { id: agent.id })`],
  ['        await agent.runMaintenance(signal => moveOn(agent, job, signal))', `        await agent.runMaintenance(signal => moveOn(agent, job, signal))
        globalThis.__recoveryProbe?.trace('switch-maintenance-end', { id: agent.id, moved: job.moved, next: job.next })`],
  ['    job.started = true\n', `    job.started = true
    globalThis.__recoveryProbe?.trace('move-start', { id: agent.id })
`],
  ['    const tryToolRepairNote = job.toolHistoryRepair === true && !local && !job.bare && bot !== undefined', `    const tryToolRepairNote = job.toolHistoryRepair === true && !local && !job.bare && bot !== undefined
    globalThis.__recoveryProbe?.trace('move-before-note', { id: agent.id, tryToolRepairNote })`],
  ['    carried ??= await readLines()\n    if (signal.aborted)', `    globalThis.__recoveryProbe?.trace('move-after-note', { id: agent.id, written: written !== undefined, failure: failure?.message })
    carried ??= await readLines()
    globalThis.__recoveryProbe?.trace('move-after-read', { id: agent.id })
    if (signal.aborted)`],
  ['        switches.delete(agent.id)\n        if (job.moved)', `        globalThis.__recoveryProbe?.trace('switch-finally', { id: agent.id, moved: job.moved, kept: job.kept, next: job.next })
        switches.delete(agent.id)
        if (job.moved)`],
])
console.log('原断言、五秒等待和生产分支保持不变；失败后只额外观察十秒再清理夹具。')
