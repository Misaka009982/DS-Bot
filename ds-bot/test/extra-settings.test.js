import assert from 'node:assert/strict'
import { test } from 'node:test'
import { autoArchive, cleanBotExtras, cleanDefaults, remotePermissionError } from '../src/host/extras/settings.js'

test('Bot 只保存归档设置，旧消息方式写入明确拒绝', () => {
  assert.deepEqual(cleanBotExtras({ autoArchive: false }), { autoArchive: false })
  for (const mode of ['queue', 'steer', 'inherit', null, 'execute']) {
    assert.throws(() => cleanBotExtras({ messageMode: mode }), { code: 'bot/invalid' })
    assert.throws(() => cleanDefaults({ messageMode: mode }), { code: 'bot/invalid' })
  }
  assert.throws(() => cleanBotExtras({ autoArchive: 'yes' }))
})

test('归档默认与消息方式无关，Bot 仍可单独覆盖归档', () => {
  const defaults = { messageMode: 'steer', autoArchive: true }
  assert.equal(autoArchive({}, defaults), true)
  assert.equal(autoArchive({ autoArchive: false }, defaults), false)
  assert.equal(autoArchive({ autoArchive: null }, defaults), true)
  assert.equal(autoArchive({ messageMode: 'queue' }, {}), false)
  assert.equal(autoArchive({ autoArchive: true }, { autoArchive: false }), true)
  assert.deepEqual(cleanBotExtras({ autoArchive: 'inherit' }), { autoArchive: null })
  assert.deepEqual(cleanBotExtras({ autoArchive: null }), { autoArchive: null })
  assert.deepEqual(cleanDefaults({ autoArchive: true }), { autoArchive: true })
  for (const patch of [{ autoArchive: null }, { autoArchive: 'inherit' }, { messageMode: 'execute' }, { fullMessages: true }, {}]) {
    assert.throws(() => cleanDefaults(patch), { code: 'bot/invalid' })
  }
})

test('远程权限默认拒绝，电脑授权只对已配对手机类别生效', () => {
  const payload = { id: 'bot', permission: 'danger-full-access' }
  assert.equal(remotePermissionError(false, { kind: 'phone' }, 'update-bot', payload)?.code, 'bot/refused')
  assert.equal(remotePermissionError(true, { kind: 'phone' }, 'update-bot', payload), undefined)
  assert.equal(remotePermissionError(true, { kind: 'browser', name: 'DSBotDeck（Windows）' }, 'update-bot', payload)?.code, 'bot/refused')
  assert.equal(remotePermissionError(true, undefined, 'update-bot', payload)?.code, 'bot/refused')
  assert.equal(remotePermissionError(false, { kind: 'phone' }, 'update-bot', { id: 'bot', name: 'Renamed' }), undefined)
  assert.equal(remotePermissionError(false, { kind: 'phone' }, 'update-room', { id: 'group', permission: null })?.code, 'bot/refused')
})

test('远程不能修改本机授权，普通设置不附带授权能力', () => {
  assert.equal(remotePermissionError(true, { kind: 'phone' }, 'phone-extra-set', { remotePermissions: true })?.code, 'bot/refused')
  assert.throws(() => cleanBotExtras({ messageMode: 'steer', remotePermissions: true }))
})
