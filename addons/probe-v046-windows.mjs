import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = process.cwd()
function rewrite(file, change) {
  const path = resolve(root, file)
  const original = readFileSync(path, 'utf8')
  const text = original.replace(/\r\n/g, '\n')
  const next = change(text)
  if (next === text) throw new Error(`诊断未命中：${file}`)
  writeFileSync(path, next, 'utf8')
}
function replaceOnce(text, before, after) {
  if (text.split(before).length !== 2) throw new Error(`诊断锚点不唯一：${before}`)
  return text.replace(before, after)
}

if (process.argv[2] === 'api') {
  rewrite('ds-bot/src/host/api/runs.js', text => replaceOnce(text,
    '  function finishRun(tracker, status, { error = null, text } = {}) {\n    const { run } = tracker',
    `  function finishRun(tracker, status, { error = null, text } = {}) {
    const { run } = tracker
    if (run.target.kind === 'group') console.log('[api-probe-finish]', JSON.stringify({ runId: run.runId, status, previous: run.status, text: run.output.text, heard: tracker.roomHeardActivity, cursor: tracker.lastRoomSeq, roomSeq: rt.roomOf(run.target.id)?.seq, liveTurn: rt.live.get(run.sessionId)?.turn, stack: new Error().stack }))`))
  rewrite('ds-bot/test/external-api.test.js', text => replaceOnce(text,
    "  await secondAdmitted.promise\n  replies.get('Second request')('Second reply')",
    `  await secondAdmitted.promise
  console.log('[api-probe-before-feed]', JSON.stringify(await getRun(second.runId)))
  h.rt.publishFeed('room', { roomId: 'r1' })
  await delay(220)
  console.log('[api-probe-after-feed]', JSON.stringify(await getRun(second.runId)))
  replies.get('Second request')('Second reply')`))
} else if (process.argv[2] === 'memory') {
  rewrite('ds-bot/test/memory.test.js', text => {
    text = replaceOnce(text,
      '  const { ctx, home, tool, call, read, journal, requests, section, stop } = start({ replies, history, config: { memoryReviewDelayMs: 0 } })',
      '  const { ctx, home, tool, call, read, journal, requests, section, stop, warnings } = start({ replies, history, config: { memoryReviewDelayMs: 0 } })')
    return replaceOnce(text,
      '  // Nothing new, or nothing from the user: no model call, and the place moves on.',
      `  console.log('[memory-probe-before-catchup]', JSON.stringify({ requests: requests.map(r => ({ sessionId: r.sessionId, system: r.system.split('\\n')[0] })), warnings }))
  await new Promise(resolve => setTimeout(resolve, 16_000))
  await reviewed(call)
  console.log('[memory-probe-after-catchup]', JSON.stringify({ requests: requests.map(r => ({ sessionId: r.sessionId, system: r.system.split('\\n')[0] })), warnings }))
  // Nothing new, or nothing from the user: no model call, and the place moves on.`)
  })
} else {
  throw new Error('指定 api 或 memory 诊断')
}
console.log(`已为固定源码添加 ${process.argv[2]} 观测；保留原断言。`)
