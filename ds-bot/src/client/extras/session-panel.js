import { createElement as h, useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { TerminalIcon } from '../icons.js'
import { t } from '../i18n.js'

const UTILITIES = 'conversation.session.header.utilities'

// 与 agent-terminals 一样，子插槽由原生标题声明，替换标题只借用指定条目的注入接口。
function panelEntry(slots) {
  try {
    if (slots.spec && !slots.spec(UTILITIES)) return null
    const entries = slots.entriesOfSlot?.(UTILITIES) ?? slots.entries(UTILITIES)
    return entries.find(item => item.options?.id === 'session-panel') ?? null
  } catch { return null }
}

function readPanel(entry, sessionId) {
  const inject = entry?.inject ?? entry?.options?.inject
  if (typeof inject !== 'function') return null
  const panel = inject(sessionId)
  const hooks = panel?.hooks
  if (typeof panel?.toggle !== 'function' || typeof panel.watchIsland !== 'function') return null
  if (![hooks?.visibility, hooks?.dockable, hooks?.island].every(store =>
    typeof store?.getSnapshot === 'function' && typeof store.subscribe === 'function')) return null
  return panel
}

function usePanelValue(store, select) {
  const subscribe = useCallback(listener => store.subscribe(listener), [store])
  return useSyncExternalStore(subscribe, () => select(store.getSnapshot()))
}

function PanelButton({ panel, sessionId }) {
  const { visibility, dockable, island } = panel.hooks
  const fits = usePanelValue(dockable, map => map.get(sessionId))
  const open = usePanelValue(visibility, state => state.overlay === sessionId)
  const activities = usePanelValue(island, map => map.get(sessionId))
  useEffect(() => panel.watchIsland(sessionId), [panel, sessionId])
  if (fits === undefined) return h('span', { hidden: true, className: 'bt-session-pending' })
  const jobs = activities?.find(part => part.id === 'background-jobs')
  const count = jobs?.count ?? 0
  const title = jobs?.title || t('Background jobs')
  const label = count > 0 ? `${title} · ${count}` : title
  return h('button', {
    type: 'button', className: 'bt-soft bt-soft-sm bt-session-toggle', title: label,
    'aria-label': label, 'aria-expanded': open, disabled: fits !== false,
    // 原生浮层在 document 的 pointerdown 上处理外部点击。按钮自身只应切换一次。
    onPointerDown: event => event.stopPropagation(),
    onClick: () => {
      // 宽度探针更新前调用 toggle 会写入全局停靠偏好。
      if (dockable.getSnapshot().get(sessionId) === false) panel.toggle(sessionId)
    },
  }, h(TerminalIcon), count > 0 ? String(count) : null)
}

export function createSessionPanelToggle(slots) {
  // 同一版本复用条目引用，避免宿主返回新包装对象时反复订阅活动源。
  let version
  let entry = null
  const subscribe = listener => slots.subscribe(UTILITIES, listener)
  const snapshot = () => {
    const next = slots.getVersion?.(UTILITIES)
    if (next === undefined || next !== version) {
      entry = panelEntry(slots)
      version = next
    }
    return entry
  }
  return function SessionPanelToggle({ sessionId }) {
    const current = useSyncExternalStore(subscribe, snapshot)
    const panel = useMemo(() => readPanel(current, sessionId), [current, sessionId])
    return panel ? h(PanelButton, { panel, sessionId }) : null
  }
}

// 仅在 Bot 标题有可用入口的主会话中取消停靠。探针仍由宿主观察，任务内容和关闭行为归宿主。
const content = '[data-bt-center]:has(.bt-head>:is(.bt-session-toggle,.bt-session-pending)) [data-conversation-content]:not([data-conversation-variant="embedded"])'
export const SESSION_PANEL_CSS = `
.bt-head>.bt-session-toggle{pointer-events:auto;gap:4px;margin-left:4px;padding:0 8px;font-variant-numeric:tabular-nums;background:var(--bt-card);box-shadow:var(--bt-glass-shadow)}
.bt-head>.bt-session-toggle:is(:hover,[aria-expanded=true]){background:var(--bt-active)}
.bt-head>.bt-session-toggle:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
${content}:has([data-session-panel-probe]){--dsh-chat-end-reserve:0px}
${content} [data-session-panel-probe]:not([data-conversation-variant="embedded"] *){max-width:0}
${content} [data-session-panel="overlay"]:not([data-conversation-variant="embedded"] *){top:60px;max-height:max(96px,calc(var(--dsh-conversation-viewport-height,100dvh) - var(--dsh-composer-height,152px) - 72px))}
`
