import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/extras/settings.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent', external: ['react'],
})

function setup({ supported = true, readonly = false, selection, save = async () => ({}) } = {}) {
  let slot = 0
  const cells = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: initial => {
      const index = slot++
      cells[index] ??= { value: initial }
      return [cells[index].value, value => { cells[index].value = value }]
    },
    useRef: initial => {
      const index = slot++
      cells[index] ??= { current: initial }
      return cells[index]
    },
  }
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, { module, exports: module.exports, require: name => {
    if (name === 'react') return react
    throw new Error(`未提供模块：${name}`)
  } })
  const requests = [], runs = [], errors = []
  const roster = {
    readOnly: readonly ? '只读' : null,
    extras: supported ? { memoryModel: { schema: 1 } } : {},
    prefs: selection ? { memoryModel: selection } : {},
    models: [{ ref: 'api/fast' }, { ref: 'api/reasoner' }, { ref: 'local-codex-cli/default' }],
  }
  const actions = { setPrefs: body => { requests.push(JSON.parse(JSON.stringify(body))); return save(body) } }
  const render = () => {
    slot = 0
    return module.exports.MemoryModelSettings({ roster, actions, Row: 'row', ModelMenu: 'model-menu', run: promise => {
      const pending = promise.catch(error => { errors.push(error.message); return false })
      runs.push(pending)
      return pending
    } })
  }
  return { render, requests, runs, errors, roster }
}

function nodes(tree, type) {
  if (Array.isArray(tree)) return tree.flatMap(node => nodes(node, type))
  if (!tree || typeof tree !== 'object') return []
  return [...(tree.type === type ? [tree] : []), ...nodes(tree.children, type)]
}
const picker = ui => nodes(ui.render(), 'model-menu')[0]
const reset = ui => nodes(ui.render(), 'button')[0]

test('旧服务器隐藏记忆模型入口，未配置时不伪装成固定模型', () => {
  assert.equal(setup({ supported: false }).render(), null)
  const ui = setup()
  assert.equal(picker(ui).props.bot.model, undefined)
  assert.equal(picker(ui).props.withEfforts, true)
  assert.deepEqual(Array.from(picker(ui).props.roster.models, model => model.ref), ['api/fast', 'api/reasoner'])
  assert.equal(reset(ui), undefined)
})

test('选择新记忆模型清除旧档位，思考档位和重置只写记忆配置', async () => {
  const ui = setup({ selection: { model: 'api/reasoner', effort: 'high' } })
  picker(ui).props.onPick('api/fast')
  await Promise.all(ui.runs)
  assert.deepEqual(ui.requests, [{ memoryModel: { model: 'api/fast' } }])
  assert.equal(ui.roster.prefs.memoryModel.model, 'api/reasoner', '保存回包前不改写服务器状态')
  ui.roster.prefs.memoryModel = { model: 'api/fast' }
  picker(ui).props.onPickEffort('low')
  await Promise.all(ui.runs)
  picker(ui).props.onPickEffort(undefined)
  await Promise.all(ui.runs)
  reset(ui).props.onClick()
  await Promise.all(ui.runs)
  assert.deepEqual(ui.requests.slice(1), [
    { memoryModel: { model: 'api/fast', effort: 'low' } },
    { memoryModel: { model: 'api/fast' } },
    { memoryModel: null },
  ])
})

test('保存中拒绝重复操作，失败后继续显示服务器的原配置', async () => {
  let release
  const ui = setup({ selection: { model: 'api/reasoner' }, save: () => new Promise((_, reject) => { release = reject }) })
  const before = picker(ui)
  before.props.onPick('api/fast')
  before.props.onPickEffort('high')
  await Promise.resolve()
  assert.equal(picker(ui).props.disabled, true)
  assert.equal(reset(ui).props.disabled, true)
  assert.equal(ui.requests.length, 1)
  release(new Error('保存失败'))
  await Promise.all(ui.runs)
  assert.deepEqual(ui.errors, ['保存失败'])
  assert.equal(picker(ui).props.bot.model, 'api/reasoner')
  assert.equal(picker(ui).props.disabled, false)
})

test('只读、服务器能力消失及模型变化后的旧回调不能保存', async () => {
  const ui = setup({ selection: { model: 'api/fast' } })
  const before = picker(ui)
  ui.roster.readOnly = '只读'
  assert.equal(picker(ui).props.disabled, true)
  await before.props.onPick('api/reasoner')
  await before.props.onPickEffort('high')
  ui.roster.readOnly = null
  ui.roster.prefs.memoryModel = { model: 'api/reasoner' }
  picker(ui)
  await before.props.onPickEffort('high')
  const next = picker(ui)
  ui.roster.extras = {}
  assert.equal(ui.render(), null)
  await next.props.onPick('api/fast')
  assert.equal(ui.requests.length, 0)
})
