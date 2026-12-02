import { createElement as h, useEffect, useMemo, useState } from 'react'
import { MarkdownText } from '../dsh-primitives.js'
import { DiffIcon, FileIcon, CopyIcon } from '../icons.js'
import { language } from '../i18n.js'
import { extraText } from '../../shared/extras/copy.js'
import { codeFence, codeLanguage } from '../../shared/extras/file-arguments.js'
import { buildDiffHunks, computeLineDiff, computeLineDiffAsync, isLargeDiff } from '../../../../app/ui/src/myers-diff.js'

const text = (key, params) => extraText(key, language(), params)
// 沿用上游文件卡的主题变量、行布局和差异颜色，仅在增补详情内生效。
export const FILE_TOOLS_CSS = `.bt-extra-tool-file{border:1px solid var(--bt-line);border-radius:8px;overflow:hidden;background:var(--bt-card);margin:8px 0}.bt-extra-file-head{display:flex;align-items:center;gap:8px;min-width:0;padding:6px 10px;border-bottom:1px solid var(--bt-line);font-size:12px;line-height:18px}.bt-extra-file-icon{width:18px;height:18px;flex:none;display:inline-flex}.bt-extra-file-icon svg{width:100%;height:100%}.bt-extra-file-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--bt-mono,monospace)}.bt-extra-file-count{font-size:11px;color:var(--bt-ink-3);white-space:nowrap}.bt-extra-file-plus{color:var(--bt-green)}.bt-extra-file-minus{color:var(--bt-danger)}.bt-extra-file-lines{font:12px/20px var(--bt-mono,monospace);max-height:360px;overflow:auto;padding:4px 0}.bt-extra-diff-row{display:grid;grid-template-columns:36px 36px 16px minmax(0,1fr)}.bt-extra-diff-num{text-align:right;padding-right:6px;color:var(--bt-ink-3);user-select:none;font-variant-numeric:tabular-nums}.bt-extra-diff-sign{text-align:center;color:var(--bt-ink-3);user-select:none}.bt-extra-diff-text{padding-right:10px;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--bt-ink)}.bt-extra-diff-row[data-kind=add]{background:color-mix(in srgb,var(--bt-green) 9%,transparent)}.bt-extra-diff-row[data-kind=del]{background:color-mix(in srgb,var(--bt-danger) 8%,transparent)}.bt-extra-diff-row[data-kind=add] .bt-extra-diff-sign{color:var(--bt-green)}.bt-extra-diff-row[data-kind=del] .bt-extra-diff-sign{color:var(--bt-danger)}.bt-extra-diff-note{padding:2px 10px;color:var(--bt-ink-3);font-size:11px}.bt-extra-diff-gap{padding:3px 10px;background:var(--bt-hover);border-block:1px solid var(--bt-line)}.bt-extra-file-more{padding:4px 10px;border-top:1px solid var(--bt-line)}.bt-extra-file-code{padding:8px 10px;max-height:360px;overflow:auto;min-width:0}.bt-extra-file-code pre{max-height:none}.bt-extra-file-options{margin-top:8px}.bt-extra-tool[data-file] .bt-extra-tool-target{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-decoration:none}.bt-extra-tool-description{min-width:0;flex:1}.bt-extra-tool summary:focus-visible,.bt-extra-tool button:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}.bt-extra-tool-copy:disabled{opacity:.5;cursor:default}`

function FileHeader({ path, kind, children, onCopy, disabled }) {
  const label = path ?? text('Patch')
  return h('div', { className: 'bt-extra-file-head' },
    h('span', { className: 'bt-extra-file-icon', 'aria-hidden': true }, h(kind === 'edit' ? DiffIcon : FileIcon)),
    h('span', { className: 'bt-extra-file-path', title: label }, label), children,
    h('button', { type: 'button', className: 'bt-extra-tool-copy', disabled, title: text('Copy'), 'aria-label': text('Copy'),
      onClick: () => { if (!disabled) return onCopy() } },
      h('span', { className: 'bt-extra-file-icon', 'aria-hidden': true }, h(CopyIcon))))
}
function WritePreview({ path, content, patch, onCopy, disabled }) {
  const [limit, setLimit] = useState(80)
  const lines = useMemo(() => content === '' ? [] : content.replace(/\n$/, '').split('\n'), [content])
  const shown = lines.slice(0, limit).join('\n')
  const markdown = useMemo(() => codeFence(shown, patch ? 'diff' : codeLanguage(path)), [shown, path, patch])
  return h('div', { className: 'bt-extra-tool-file', 'data-preview': patch ? 'patch' : 'write' },
    h(FileHeader, { path, kind: 'write', disabled, onCopy: () => onCopy(content) }, h('span', { className: 'bt-extra-file-count' }, text('{count} lines', { count: lines.length }))),
    content === '' ? h('p', { className: 'bt-extra-tool-limit' }, text('Empty file content'))
      : h('div', { className: 'bt-extra-file-code' }, h(MarkdownText, { text: markdown, variant: 'compact' })),
    limit < lines.length ? h('div', { className: 'bt-extra-file-more' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setLimit(value => value + 120) },
      text('Show more lines ({count} remaining)', { count: lines.length - limit }))) : null)
}
function EditPreview({ path, before, after, onCopy, disabled }) {
  const large = isLargeDiff(before, after)
  const sync = useMemo(() => large ? null : computeLineDiff(before, after), [before, after, large])
  const [state, setState] = useState(null)
  const [retry, setRetry] = useState(0)
  const [limit, setLimit] = useState(80)
  const [gaps, setGaps] = useState({})
  useEffect(() => {
    if (!large) return undefined
    const controller = new AbortController()
    setState(null)
    void computeLineDiffAsync(before, after, { signal: controller.signal }).then(computed => {
      if (!controller.signal.aborted) setState({ before, after, computed })
    }, () => { if (!controller.signal.aborted) setState({ before, after, error: true }) })
    return () => controller.abort()
  }, [before, after, large, retry])
  const current = state?.before === before && state?.after === after ? state : null
  const computed = sync ?? current?.computed
  const rows = useMemo(() => computed ? buildDiffHunks(computed.rows).flatMap(block => {
    const end = block.type === 'gap' ? Math.min(block.end, block.start + (gaps[block.id] ?? 0)) : block.end
    return [...computed.rows.slice(block.start, end).map((row, index) => ({ ...row, key: block.start + index })),
      ...(end < block.end ? [{ kind: 'gap', key: block.id, count: block.end - end }] : [])]
  }) : [], [computed, gaps])
  const unified = () => computed.rows.flatMap(row => [`${row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}${row.text}`,
    ...(row.noNewline ? ['\\ No newline at end of file'] : [])]).join('\n')
  return h('div', { className: 'bt-extra-tool-file', 'data-preview': 'edit' },
    h(FileHeader, { path, kind: 'edit', disabled: disabled || !computed, onCopy: () => onCopy(unified()) },
      computed ? [h('span', { key: 'add', className: 'bt-extra-file-plus' }, `+${computed.added}`), h('span', { key: 'del', className: 'bt-extra-file-minus' }, `−${computed.removed}`)] : null),
    !computed ? h('p', { className: 'bt-extra-tool-limit', role: 'status' }, current?.error
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setRetry(value => value + 1) }, text('Retry diff preview')) : text('Computing diff…'))
      : rows.length === 0 ? h('p', { className: 'bt-extra-tool-limit' }, text('No text changes'))
        : h('div', { className: 'bt-extra-file-lines' }, rows.slice(0, limit).map(row => row.kind === 'gap'
          ? h('div', { key: row.key, className: 'bt-extra-diff-gap' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => {
            setGaps(value => ({ ...value, [row.key]: (value[row.key] ?? 0) + 40 })); setLimit(value => value + 40)
          } }, text('Show unchanged lines ({count} remaining)', { count: row.count })))
          : h('div', { key: row.key }, h('div', { className: 'bt-extra-diff-row', 'data-kind': row.kind },
            h('span', { className: 'bt-extra-diff-num', 'aria-hidden': true }, row.oldNum ?? ''),
            h('span', { className: 'bt-extra-diff-num', 'aria-hidden': true }, row.newNum ?? ''),
            h('span', { className: 'bt-extra-diff-sign', 'aria-hidden': true }, row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ''),
            h('span', { className: 'bt-extra-diff-text' }, row.text || '\u00a0')),
          row.noNewline ? h('div', { className: 'bt-extra-diff-note' }, text('No newline at end of file')) : null))),
    rows.length > limit ? h('div', { className: 'bt-extra-file-more' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setLimit(value => value + 120) },
      text('Show more lines ({count} remaining)', { count: rows.length - limit }))) : null)
}
export function FileToolPreview({ value, onCopy, disabled }) {
  return h('div', null,
    h('p', { className: 'bt-extra-tool-limit' }, text(value.kind === 'edit'
      ? 'Argument preview only. Changes are not confirmed; line numbers are relative to each replacement.'
      : 'Argument preview only. This does not confirm that the file was written.')),
    value.edits.map((edit, index) => h('div', { key: index },
      value.edits.length > 1 ? h('p', { className: 'bt-extra-tool-limit' }, text('Replacement {index} of {count}', { index: index + 1, count: value.edits.length })) : null,
      value.kind === 'edit' ? h(EditPreview, { path: value.path, before: edit.before, after: edit.after, onCopy, disabled })
        : h(WritePreview, { path: value.path, content: edit.after, patch: value.kind === 'patch', onCopy, disabled }))),
    value.extra ? h('div', { className: 'bt-extra-file-options' }, h('div', { className: 'bt-extra-tool-field-head' }, text('Other arguments')), h('pre', null, value.extra)) : null)
}
