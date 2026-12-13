import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { appearanceCss } from '../../src/client/appearance.js'
import { DSH_SKIN_ATTRIBUTES, DSH_SKIN_CSS, dshSkinAppearance } from '../../src/client/extras/dsh-skins.js'
import { parseColor } from '../../src/client/skin.js'
import { CONVERSATION_CSS, SHELL_CSS } from '../../src/client/styles.js'
import { allThemes, themeCss } from '../../src/client/themes.js'

async function launchBrowser() {
  const options = { headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

// 仅模拟皮肤的 DOM／主题令牌契约；不复制其源码、品牌或背景资源。
const tokens = (dark, alpha) => ({
  '--dsw-alias-bg-base': `rgba(${dark ? '23,18,45' : '248,247,255'},${alpha})`,
  '--dsw-specific-sidebar-fill': `rgba(${dark ? '25,20,48' : '238,235,255'},${Math.max(0.6, alpha)})`,
  '--dsw-alias-bg-module-platform': `rgba(${dark ? '39,31,73' : '241,238,255'},${alpha})`,
  '--dsw-specific-input-major': `rgba(${dark ? '42,34,78' : '255,255,255'},${Math.max(0.62, alpha)})`,
  '--dsw-alias-label-primary': dark ? '#f0edff' : '#211c36',
  '--dsw-alias-label-secondary': dark ? '#b9b1d6' : '#554d74',
  '--dsw-alias-label-tertiary': dark ? '#adb2b8' : '#666970',
})

const panels = [
  ['main', '--dsw-alias-bg-base'],
  ['sidebar', '--dsw-specific-sidebar-fill'],
  ['card', '--dsw-alias-bg-module-platform'],
  ['bubble', '--dsw-alias-bg-module-platform'],
  ['composer', '--dsw-specific-input-major'],
]

test('dsh-skins 的表面颜色与透明度实时到达 Bot 界面，停用后恢复主题与聊天背景', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('需要 Chromium 或 Chrome 检查实际 CSS 计算结果')
      return
    }
    throw error
  }
  try {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const page = await browser.newPage({ viewport })
      try {
        const theme = allThemes().deepseek
        const appearance = { radius: 50, background: { kind: 'color', color: '#203040' } }
        const background = { kind: 'color', color: '#506070' }
        const activeCss = appearanceCss({ ...dshSkinAppearance(appearance, background, true), theme, user: false })
        const restoredCss = appearanceCss({ ...dshSkinAppearance(appearance, background, false), theme, user: false })
        await page.setContent(`<!doctype html><html><head>
          <style>${SHELL_CSS + CONVERSATION_CSS}</style>
          <style>${themeCss(theme)}\n${DSH_SKIN_CSS}</style>
          <style id="appearance">${activeCss}</style>
          <style id="skin-backdrop">body::before{content:"";position:fixed;inset:0;background-image:linear-gradient(90deg,rgb(10,20,30),rgb(40,50,60))}</style>
          <style>*{animation:none!important;transition:none!important}</style>
          </head><body>
          <div id="main" class="bt-pane">面板</div>
          <div id="sidebar" class="bt-leftcol">侧栏</div>
          <div id="card" class="bt-set-card">卡片</div>
          <div id="bubble" class="bt-bubble">回复</div>
          <div id="composer" data-bt-composer>输入框</div>
          </body></html>`)
        for (const attribute of DSH_SKIN_ATTRIBUTES) {
          for (const dark of [false, true]) {
            for (const alpha of [0, 0.2, 0.65, 1]) {
              const values = tokens(dark, alpha)
              const result = await page.evaluate(({ attributes, attribute, dark, values, ids }) => {
                for (const name of attributes) document.body.removeAttribute(name)
                document.body.setAttribute(attribute, '')
                document.body.toggleAttribute('data-ds-dark-theme', dark)
                // 覆盖上游 Windows／低特效规则，避免输入框又回到卡片的不透明度。
                document.body.dataset.btOs = 'windows'
                document.body.dataset.btEffects = 'off'
                for (const [name, value] of Object.entries(values)) document.body.style.setProperty(name, value)
                return {
                  panels: ids.map(id => getComputedStyle(document.getElementById(id)).backgroundColor),
                  ink: getComputedStyle(document.getElementById('main')).color,
                  backdrop: getComputedStyle(document.body, '::before').backgroundImage,
                }
              }, { attributes: DSH_SKIN_ATTRIBUTES, attribute, dark, values, ids: panels.map(([id]) => id) })
              panels.forEach(([id, token], index) => {
                const actual = parseColor(result.panels[index])
                const expected = parseColor(values[token])
                assert.ok(actual, `${id}: ${result.panels[index]}`)
                assert.ok(Math.abs(actual.a - expected.a) < 0.005, `${attribute} ${dark} ${id}: ${actual.a} != ${expected.a}`)
                if (expected.a > 0) assert.deepEqual([actual.r, actual.g, actual.b], [expected.r, expected.g, expected.b])
              })
              assert.deepEqual(parseColor(result.ink), parseColor(values['--dsw-alias-label-primary']))
              assert.match(result.backdrop, /linear-gradient/)
              assert.doesNotMatch(result.backdrop, /32, 48, 64|80, 96, 112/, '没有叠上 Bot 自己的团队或聊天背景')
            }
          }
        }
        const restored = await page.evaluate(({ attributes, restoredCss }) => {
          for (const name of attributes) document.body.removeAttribute(name)
          document.body.removeAttribute('data-ds-dark-theme')
          document.getElementById('skin-backdrop').remove()
          document.getElementById('appearance').textContent = restoredCss
          return {
            background: getComputedStyle(document.body, '::before').backgroundColor,
            ink: getComputedStyle(document.getElementById('main')).color,
          }
        }, { attributes: DSH_SKIN_ATTRIBUTES, restoredCss })
        assert.deepEqual(parseColor(restored.background), parseColor(background.color))
        assert.deepEqual(parseColor(restored.ink), parseColor(theme.light.text))
      } finally { await page.close() }
    }
  } finally { await browser.close() }
})
