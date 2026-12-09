import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { pendingCoordination } from '../src/host/extras/pending-work.js'
import { checkIdle } from '../src/host/extras/new-session.js'
import { archiveBlocked } from '../src/host/extras/archive.js'

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-extra-coord-'))
  const db = openCoordinationDb({ home })
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const { work } = db.ensureForegroundWork({ botId: 'b', sessionId: 's' })
  const rt = { existingCoordDb: () => db, state: { questions: {}, views: {}, switching: {} },
    live: new Map(), ctx: {}, readOnly: () => undefined, isSwitchingPart: () => false }
  const agent = { id: 's', status: 'idle', inbox: { nextStep: [], nextTurn: [] } }
  return { db, work, rt, agent }
}

test('真实协作数据库的未结算等待同时保护新建会话与旧段归档', t => {
  const { db, work, rt, agent } = setup(t)
  assert.equal(pendingCoordination(rt, 's'), false)
  const { wait } = db.addWait({ workId: work.workId, kind: 'approval', targetId: 'approval:one' })
  assert.equal(pendingCoordination(rt, 's'), true)
  assert.throws(() => checkIdle(rt, agent), { code: 'bot/busy' })
  assert.equal(archiveBlocked(rt, 's'), true)
  db.resolveWait({ waitId: wait.waitId, wake: false })
  assert.doesNotThrow(() => checkIdle(rt, agent))
  assert.equal(archiveBlocked(rt, 's'), false)
})

test('未完成的思考档位重放保护干净新建，重放结束后恢复可用', t => {
  const { rt, agent } = setup(t)
  rt.effortReplayTurn = () => 4
  assert.throws(() => checkIdle(rt, agent), { code: 'bot/busy' })
  rt.effortReplayTurn = () => undefined
  assert.doesNotThrow(() => checkIdle(rt, agent))
})

test('数据库未读工作不能被自动续跑越过，群会话的等待不阻塞独立私聊', t => {
  const { db, work, rt } = setup(t)
  const { work: group } = db.createWork({ botId: 'b', kind: 'room_work', roomId: 'r', sessionId: 'group', status: 'idle' })
  db.addWait({ workId: group.workId, kind: 'approval', targetId: 'approval:group' })
  assert.equal(pendingCoordination(rt, 's', { allowRunning: true }), false)
  db.receiveMessage({ workId: work.workId, kind: 'result', dedupKey: 'result-one', payload: { text: '子任务结果' }, wake: true })
  assert.equal(pendingCoordination(rt, 's', { allowRunning: true }), true)
  assert.equal(pendingCoordination(rt, 'group'), true)
})

test('未初始化协作数据库时不因检查创建数据库，换段沿用上游逻辑地址', t => {
  const { db, work, rt } = setup(t)
  assert.equal(pendingCoordination({ existingCoordDb: () => null }, 's'), undefined)
  rt.logicalAddressOf = id => id === 'new-part' ? work.logicalAddress : undefined
  db.addWait({ workId: work.workId, kind: 'approval', targetId: 'approval:old' })
  assert.equal(pendingCoordination(rt, 'new-part'), true)
})
