import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fullMessagesAllowed, remoteExtras } from '../src/host/extras/access.js'

const device = { deviceId: 'device', identityKey: 'public-key', pairedAt: 10, kind: 'browser', name: 'DSBotDeck（Windows）' }
const settings = { deviceAccess: { device: { identityKey: 'public-key', pairedAt: 10, fullMessages: true } } }

test('完整消息授权绑定公钥及配对时间，名称不参与授权', () => {
  assert.equal(fullMessagesAllowed({}, device), false)
  assert.equal(fullMessagesAllowed(settings, device), true)
  assert.equal(fullMessagesAllowed(settings, { ...device, name: 'Changed' }), true)
  assert.equal(fullMessagesAllowed(settings, { ...device, identityKey: 'other-key' }), false)
  assert.equal(fullMessagesAllowed(settings, { ...device, pairedAt: 11 }), false)
  assert.equal(fullMessagesAllowed(settings, undefined), false)
  assert.equal(fullMessagesAllowed(settings, { ...device, kind: 'gateway' }), false)
  assert.equal(remoteExtras({ extras: { fullMessages: true, schema: 1 } }, settings, undefined).extras.fullMessages, false)
})
