// 仅解释完整的调用参数；不把拟修改正文当作已应用结果。
export const FILE_ARGUMENT_LIMIT = 131072
const PATH_KEYS = ['file_path', 'path', 'filePath', 'filename']
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const isFileTool = name => ['edit', 'edit_file', 'str_replace_editor', 'write', 'write_file', 'apply_patch'].includes(name)
export function fileArguments(name, text, complete) {
  if (!complete || !isFileTool(name) || typeof text !== 'string' || text.length > FILE_ARGUMENT_LIMIT) return null
  let args
  try { args = JSON.parse(text) } catch { return null }
  if (!object(args)) return null
  const pending = [{ value: args, depth: 0 }]
  let count = 0
  while (pending.length) {
    const { value, depth } = pending.pop()
    if (++count > 4096 || depth > 10 || typeof value === 'number' && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value))) return null
    if (value !== null && typeof value === 'object') {
      const children = Object.values(value)
      if (count + pending.length + children.length > 4096) return null
      for (const child of children) pending.push({ value: child, depth: depth + 1 })
    }
  }
  const used = new Set()
  const take = (entry, keys, fields = used) => {
    const present = keys.filter(key => Object.hasOwn(entry, key))
    if (!present.length || present.some(key => typeof entry[key] !== 'string' || entry[key] !== entry[present[0]])) return null
    for (const key of present) fields.add(key)
    return entry[present[0]]
  }
  const extra = () => {
    const remaining = Object.fromEntries(Object.entries(args).filter(([key]) => !used.has(key)))
    return Object.keys(remaining).length ? JSON.stringify(remaining, null, 2) : null
  }
  if (name === 'apply_patch') {
    const patch = take(args, ['input', 'patch'])
    return patch === null ? null : { kind: 'patch', path: null, edits: [{ before: null, after: patch }], extra: extra() }
  }
  const path = take(args, PATH_KEYS)
  if (!path?.trim() || path.length > 4096 || /[\p{Cc}]/u.test(path)) return null
  if (['write', 'write_file'].includes(name) || name === 'str_replace_editor' && args.command === 'create') {
    const content = take(args, name === 'str_replace_editor' ? ['file_text'] : ['content', 'text'])
    return content === null ? null : { kind: 'write', path, edits: [{ before: null, after: content }], extra: extra() }
  }
  if (name === 'str_replace_editor' && args.command !== undefined && args.command !== 'str_replace') return null
  const rows = Object.hasOwn(args, 'edits') ? args.edits : [args]
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 64) return null
  const edits = []
  for (const entry of rows) {
    if (!object(entry)) return null
    const fields = entry === args ? used : new Set()
    const before = take(entry, ['old_string', 'oldText', 'old_text', 'old_str', 'oldString'], fields)
    const after = take(entry, ['new_string', 'newText', 'new_text', 'new_str', 'newString'], fields)
    if (before === null || after === null || entry !== args && Object.keys(entry).some(key => !fields.has(key))) return null
    edits.push({ before, after })
  }
  if (Object.hasOwn(args, 'edits')) used.add('edits')
  return { kind: 'edit', path, edits, extra: extra() }
}
// 只给已有网页 Markdown 组件传语言提示，不加载额外高亮依赖。
const LANGUAGES = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
  json: 'json', py: 'python', sh: 'bash', bash: 'bash', ps1: 'powershell', md: 'markdown', yml: 'yaml', yaml: 'yaml',
  css: 'css', html: 'html', xml: 'xml', sql: 'sql', go: 'go', rs: 'rust', java: 'java', c: 'c', h: 'c', cpp: 'cpp', cs: 'csharp', patch: 'diff', diff: 'diff' }
export function codeLanguage(path) {
  const name = typeof path === 'string' ? path.replaceAll('\\', '/').split('/').at(-1).toLowerCase() : ''
  if (name === 'dockerfile') return 'dockerfile'
  if (name === 'makefile') return 'makefile'
  const extension = name.slice(name.lastIndexOf('.') + 1)
  return Object.hasOwn(LANGUAGES, extension) ? LANGUAGES[extension] : ''
}
export function codeFence(content, language) {
  let longest = 2
  for (const match of content.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  const fence = '`'.repeat(longest + 1)
  const lang = typeof language === 'string' && /^[a-z0-9]+$/.test(language) ? language : ''
  return `${fence}${lang}\n${content}\n${fence}`
}
