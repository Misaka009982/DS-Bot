import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { SESSION_PANEL_CSS } from '../../src/client/extras/session-panel.js'

test('左栏展开时，DSH 会话浮窗不改变正文和输入框位置，退出 Bot 后恢复停靠', async (t) => {
  const options = { headless: true, executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined }
  let browser
  try {
    browser = await chromium.launch(options)
  } catch (error) {
    if (options.executablePath) throw error
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) } catch {
      if (process.env.CI || !/not found|doesn't exist|not installed/i.test(error.message)) throw error
      return t.skip('需要 Chromium 或 Chrome 核对浮窗位置')
    }
  }
  t.after(() => browser.close())
  const page = await browser.newPage()
  // 模拟宿主的停靠探针、持久偏好和共用的正文／输入框定位轴。
  await page.setContent(`<style>${SESSION_PANEL_CSS}</style><style>
    body{margin:0;display:flex}nav{flex:none;width:260px}main{flex:1;min-width:0}
    [data-conversation-content]{position:relative}
    [data-conversation-content]:has(.probe[data-session-panel-reserve]){--dsh-chat-end-reserve:348px}
    [data-conversation-scroll]{padding-right:var(--dsh-chat-end-reserve,0px)}
    article,footer{width:min(880px,100%);margin:auto;height:150px}
    .probe{position:absolute;width:1px;max-width:1px}
    [data-session-panel]{position:absolute;right:8px;top:12px;width:min(280px,100% - 16px);height:90px}
  </style><nav></nav><main data-bt-center>
    <header class="bt-head"><button class="bt-session-toggle">2</button></header>
    <div data-conversation-content><div data-conversation-scroll><article>正文</article><footer>输入框</footer></div>
      <i class="probe" data-session-panel-probe></i><aside data-session-panel="overlay" hidden></aside>
    </div></main>`)
  for (const width of [1660, 1040, 620]) {
    await page.setViewportSize({ width, height: 800 })
    const boxes = () => page.locator('nav, article, footer').evaluateAll(nodes => nodes.map(node => {
      const { x, width } = node.getBoundingClientRect()
      return { x, width }
    }))
    const initial = await boxes()
    await page.locator('.probe').evaluate(el => el.setAttribute('data-session-panel-reserve', ''))
    assert.equal(await page.locator('.probe').evaluate(el => el.getBoundingClientRect().width), 0)
    assert.deepEqual(await boxes(), initial)
    await page.locator('aside').evaluate(el => { el.hidden = false })
    assert.deepEqual(await boxes(), initial)
    const panel = await page.locator('aside').boundingBox()
    assert.ok(panel.x >= 260 && panel.x + panel.width <= width)
    assert.ok(panel.x < initial[1].x + initial[1].width)
    await page.locator('aside').evaluate(el => { el.hidden = true })
    assert.deepEqual(await boxes(), initial)
    await page.locator('.probe').evaluate(el => el.removeAttribute('data-session-panel-reserve'))
  }
  await page.locator('.probe').evaluate(el => el.setAttribute('data-session-panel-reserve', ''))
  await page.locator('.bt-session-toggle').evaluate(el => { el.className = 'bt-session-pending'; el.hidden = true })
  assert.equal(await page.locator('.probe').evaluate(el => el.getBoundingClientRect().width), 0)
  assert.equal(await page.locator('[data-conversation-scroll]').evaluate(el => getComputedStyle(el).paddingRight), '0px')
  await page.locator('.bt-session-pending').evaluate(el => el.remove())
  assert.equal(await page.locator('.probe').evaluate(el => el.getBoundingClientRect().width), 1)
  assert.equal(await page.locator('[data-conversation-scroll]').evaluate(el => getComputedStyle(el).paddingRight), '348px')
})
