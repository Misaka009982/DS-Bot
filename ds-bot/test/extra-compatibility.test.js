import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'

const manifest = JSON.parse(readFileSync(new URL('../../addons/manifest.json', import.meta.url), 'utf8'))

test('正式版固定基线和所有接入点可定位，不依赖滚动 dev', () => {
  assert.equal(manifest.upstream.commit, 'e818174f1d48b06150989ee21239c2ed5bf05e66')
  assert.equal(manifest.upstream.version, '0.4.15')
  assert.equal(manifest.addonVersion, '1.15.1')
  assert.equal(manifest.packageVersion, '0.4.15-addons.2')
  const releaseWorkflow = readFileSync(new URL('../../.github/workflows/release-addons.yml', import.meta.url), 'utf8')
  assert.ok(releaseWorkflow.includes(`ref: ${manifest.upstream.commit}`))
  for (const hook of manifest.hooks) {
    const text = readFileSync(new URL(`../../${hook.path}`, import.meta.url), 'utf8')
    for (const anchor of [hook.anchor, ...(hook.anchors ?? [])]) {
      assert.equal(text.split(anchor).length, 2, `${hook.path} 接入点应唯一：${anchor}`)
    }
  }
})

test('插件各分片与浏览器 CI 仅为增补生成客户端，并在测试前完成', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/test.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const jobs = [
    ['test', 'run: node --import ./test/harness-resolve.mjs --test'],
    ['test-browser', 'run: npm run test:browser'],
    ['test-windows', 'npm run test:windows:shard'],
    ['test-node22', 'run: npm test'],
  ]
  for (const [name, command] of jobs) {
    const section = workflow.split(`\n  ${name}:\n`)[1]?.split(/\n  [\w-]+:/)[0]
    assert.ok(section, `缺少 ${name} 作业`)
    const buildAt = section.indexOf('run: npm run build')
    const testAt = section.indexOf(command)
    const guardAt = section.indexOf("if: ${{ hashFiles('addons/manifest.json') != '' }}")
    assert.ok(guardAt >= 0 && guardAt < buildAt, `${name} 仅在增补清单存在时生成`)
    assert.ok(buildAt >= 0 && testAt > buildAt, `${name} 在测试前生成客户端`)
  }
})

test('增补 Releases 不依赖 npm 账号，不申请 OIDC 发布权限', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/release-addons.yml', import.meta.url), 'utf8')
  assert.equal(workflow.includes('npm publish'), false)
  assert.equal(workflow.includes('id-token:'), false)
  assert.equal(workflow.includes('node addons/pack.mjs'), true)
  assert.equal(workflow.includes('gh release upload'), true)
  const upstream = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')
  assert.ok(upstream.includes("if: github.repository == 'Fei-Craft/DS-Bot' && !startsWith(github.event.release.tag_name, 'addons-v')"))
})
