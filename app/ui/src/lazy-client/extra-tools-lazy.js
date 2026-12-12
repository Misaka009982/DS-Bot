// 仅桌面使用已有可重试分块加载；插件客户端仍同步打包，空工具列表不触发加载。
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'
import { loadExtraTools } from '../../../../ds-bot/src/client/extras/index.js'

const loadMod = createChunkLoader(
  loadExtraTools,
  /\/tools(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyToolSteps = createRetryableLazy(loadMod, mod => mod.ToolSteps)
const LazyNativeTools = createRetryableLazy(loadMod, mod => mod.NativeTools)
const LazyMessageNote = createRetryableLazy(loadMod, mod => mod.MessageNote)

export function ToolSteps(props) {
  if (!props.entry?.tools?.length) return null
  return h(Suspense, { fallback: null }, h(LazyToolSteps, props))
}

export function NativeTools(props) {
  if (!props.calls?.length) return null
  return h(Suspense, { fallback: null }, h(LazyNativeTools, props))
}

export function MessageNote(props) {
  return h(Suspense, { fallback: null }, h(LazyMessageNote, props))
}
