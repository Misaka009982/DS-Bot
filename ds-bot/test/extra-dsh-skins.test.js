import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appearanceCss, backgroundShown, effectiveBackground } from '../src/client/appearance.js'
import { DSH_SKIN_ATTRIBUTES, dshSkinAppearance, hasDshSkin } from '../src/client/extras/dsh-skins.js'
import { allThemes } from '../src/client/themes.js'

const theme = allThemes().deepseek

test('只根据实际挂载标记识别 dsh-skins，空文档与其他皮肤保持原行为', () => {
  assert.equal(hasDshSkin(undefined), false)
  assert.equal(hasDshSkin({ body: {} }), false)
  for (const name of DSH_SKIN_ATTRIBUTES) {
    assert.equal(hasDshSkin({ body: { hasAttribute: attr => attr === name } }), true, name)
  }
  const doc = {
    body: { hasAttribute: attr => attr === 'data-dsh-dream-skin' },
    defaultView: { __DSH_SKINS__: { active: () => 'openbmc' }, localStorage: { getItem: () => 'openbmc' } },
  }
  assert.equal(hasDshSkin(doc), false, '保存值与残留 API 不能替代挂载证据')
})

test('皮肤优先时不加载团队或聊天背景，但保留字体与密度；关闭后恢复原背景', () => {
  const appearance = Object.freeze({
    radius: 50, density: 'compact', uiFont: 'Inter',
    background: Object.freeze({ kind: 'image', image: 'a'.repeat(64), surface: 90 }),
  })
  const background = Object.freeze({ kind: 'image', image: 'b'.repeat(64), blur: 8 })
  let pictures = 0
  const pictureUrl = () => { pictures += 1; return 'blob:bot-background' }
  const active = dshSkinAppearance(appearance, background, true)
  assert.equal(effectiveBackground(active.appearance, active.background), undefined)
  assert.equal(backgroundShown({ ...active, pictureUrl }), false)
  const css = appearanceCss({ ...active, theme, pictureUrl, user: false })
  assert.doesNotMatch(css, /::before|::after|--bt-skin-|--bt-wash/)
  assert.match(css, /--bt-r:0\.5/)
  assert.match(css, /font-family:"Inter"/)
  assert.match(css, /min-height:44px/)
  assert.equal(pictures, 0, '皮肤期间不请求已被覆盖的 Bot 背景图')

  const restored = dshSkinAppearance(appearance, background, false)
  assert.equal(restored.appearance, appearance)
  assert.equal(restored.background, background)
  assert.equal(effectiveBackground(restored.appearance, restored.background).image, background.image)
  assert.match(appearanceCss({ ...restored, theme, pictureUrl, user: false }), /blob:bot-background/)
  assert.equal(pictures, 1)
  assert.equal(effectiveBackground(restored.appearance, undefined).image, appearance.background.image)
  assert.equal(effectiveBackground(restored.appearance, restored.background, true), undefined)
})
