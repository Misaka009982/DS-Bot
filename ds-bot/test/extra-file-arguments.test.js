import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codeFence, codeLanguage, fileArguments } from '../src/shared/extras/file-arguments.js'

test('网页写入预览保留空文件、CRLF 和其他参数，不推定为新建或已应用', () => {
  for (const name of ['write', 'write_file']) {
    const content = 'const greeting = "你好"\r\n'
    const view = fileArguments(name, JSON.stringify({ path: 'main.ts', content, mode: 'overwrite' }), true)
    assert.equal(view.kind, 'write'); assert.equal(view.path, 'main.ts')
    assert.deepEqual(view.edits, [{ before: null, after: content }])
    assert.deepEqual(JSON.parse(view.extra), { mode: 'overwrite' })
    assert.equal('applied' in view, false)
  }
  assert.equal(fileArguments('write', '{"file_path":"empty.txt","content":""}', true).edits[0].after, '')
  assert.equal(fileArguments('str_replace_editor', '{"path":"empty.txt","command":"create","file_text":""}', true).kind, 'write')
})
test('网页编辑预览识别真实替换字段和多段替换，保留删除与插入', () => {
  for (const name of ['edit', 'edit_file', 'str_replace_editor']) {
    const value = fileArguments(name, JSON.stringify({ path: 'a.ts', old_string: 'old\n', new_string: 'new\n' }), true)
    assert.deepEqual(value.edits, [{ before: 'old\n', after: 'new\n' }])
  }
  const value = fileArguments('edit', JSON.stringify({ path: 'a.ts', edits: [{ oldText: '', newText: 'insert' }, { oldText: 'delete', newText: '' }], replace_all: false }), true)
  assert.deepEqual(value.edits, [{ before: '', after: 'insert' }, { before: 'delete', after: '' }])
  assert.deepEqual(JSON.parse(value.extra), { replace_all: false })
  assert.equal(fileArguments('edit_file', '{"filePath":"a.ts","oldString":"a","newString":"b"}', true).edits[0].after, 'b')
})
test('参数不完整、字段冲突、缺旧文本或超预算时不构造差异', () => {
  const valid = '{"path":"a.ts","oldText":"a","newText":"b"}'
  assert.equal(fileArguments('edit', valid, false), null)
  for (const value of ['{broken', '{"path":"a","newText":"b"}', '{"path":"a","oldText":null,"newText":"b"}',
    '{"path":"a","file_path":"b","oldText":"a","newText":"b"}', '{"path":"bad\\npath","content":"x"}',
    '{"path":"a","oldText":"a","old_string":"b","newText":"c"}', '{"path":"a","edits":[{"oldText":"a","newText":"b","count":2}]}',
    JSON.stringify({ path: 'a', edits: Array.from({ length: 65 }, () => ({ oldText: 'a', newText: 'b' })) }),
    JSON.stringify({ path: 'a', oldText: 'a', newText: 'x'.repeat(131072) })]) assert.equal(fileArguments('edit', value, true), null)
  assert.equal(fileArguments('str_replace_editor', '{"command":"view","path":"a","file_text":"x"}', true), null)
  assert.equal(fileArguments('other', valid, true), null)
})
test('长文件参数可在128Ki预算内展示，补丁不从文本推断应用状态', () => {
  const content = 'x'.repeat(70000)
  assert.equal(fileArguments('write', JSON.stringify({ path: 'a.txt', content }), true).edits[0].after, content)
  const patch = '*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch'
  const view = fileArguments('apply_patch', JSON.stringify({ input: patch, note: '说明' }), true)
  assert.equal(view.kind, 'patch'); assert.equal(view.edits[0].after, patch)
  assert.deepEqual(JSON.parse(view.extra), { note: '说明' })
  const tooDeep = `{"path":"a.txt","content":"hello","extra":${'['.repeat(11)}0${']'.repeat(11)}}`
  assert.equal(fileArguments('write', tooDeep, true), null)
  assert.equal(fileArguments('write', '{"path":"a.txt","content":"hello","revision":9007199254740993}', true), null)
})
test('原代码中的围栏和HTML保持代码内容，不生成新的Markdown段落', () => {
  const source = '```\n<img src="https://example.com">\n````'
  const fenced = codeFence(source, 'typescript')
  assert.ok(fenced.startsWith('`````typescript\n')); assert.ok(fenced.endsWith('\n`````'))
  assert.equal(fenced.slice('`````typescript\n'.length, -'\n`````'.length), source)
  assert.equal(codeLanguage('C:\\project\\main.ts'), 'typescript')
  assert.equal(codeLanguage('README.md'), 'markdown')
  assert.equal(codeLanguage('unknown.custom'), '')
  assert.equal(codeLanguage('file.constructor'), '')
  assert.equal(codeFence('text', 'js\n```').split('\n')[0], '```')
})
