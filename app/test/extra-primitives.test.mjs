// 增补模块和原模块都使用独立桌面的 primitives，不加载 DSH Web UI。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import config, { toVitePath } from '../vite.config.js'
const resolveId = config.plugins.find(plugin => plugin.name === 'ds-bot-primitives').resolveId
const local = toVitePath(fileURLToPath(new URL('../ui/src/primitives.js', import.meta.url)))
const client = fileURLToPath(new URL('../../ds-bot/src/client/cells.js', import.meta.url))
const extra = fileURLToPath(new URL('../../ds-bot/src/client/extras/tools.js', import.meta.url))
const plugin = fileURLToPath(new URL('../../ds-bot/src/client/dsh-primitives.js', import.meta.url))
test('原客户端与增补子目录的 primitives 都定位到同一本机实现', () => {
  assert.equal(resolveId('./dsh-primitives.js', client), local)
  assert.equal(resolveId('../dsh-primitives.js', extra), local)
  assert.equal(resolveId('../dsh-primitives.js', extra.replaceAll('\\', '/')), local)
  assert.equal(resolveId(plugin, undefined), local)
})
test('增补聊天读取入口可独立打包，不解析工具视图或宿主 UI 依赖', async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../../ds-bot/src/client/extras/index.js', import.meta.url))],
    bundle: true, format: 'esm', platform: 'browser', write: false, metafile: true, logLevel: 'silent',
  })
  for (const path of Object.keys(result.metafile.inputs)) {
    assert.doesNotMatch(path.replaceAll('\\', '/'), /(?:node_modules\/|\/dsh-primitives\.js$|\/extras\/(?:tools|file-tools|tool-views)\.js$)/,
      `读取入口不应解析界面依赖：${path}`)
  }
})

test('其他目录的同名文件和无来源相对路径不误映射', () => {
  const unrelated = fileURLToPath(new URL('../ui/src/another.js', import.meta.url))
  assert.equal(resolveId('./dsh-primitives.js', unrelated), null)
  assert.equal(resolveId('./dsh-primitives.js', extra), null)
  assert.equal(resolveId('../dsh-primitives.js', unrelated), null)
  assert.equal(resolveId('./dsh-primitives.js', undefined), null)
})
