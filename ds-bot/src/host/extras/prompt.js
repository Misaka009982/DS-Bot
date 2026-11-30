import { AsyncLocalStorage } from 'node:async_hooks'
import { messageMode } from './settings.js'

const MODES = new Set(['queue', 'steer'])

export function install(rt) {
  const scope = new AsyncLocalStorage()
  rt.ctx?.effect?.(() => () => scope.disable(), 'ds-bot: 增补输入模式上下文')
  const isOwnChat = id => rt.chatOwners.has(id) && !rt.groupOwners.has(id) && !rt.taskOwners.has(id)
  const hasDefault = () => MODES.has(rt.state?.extras?.defaults?.messageMode)
  const isUserPrompt = request => request?.sessionId !== undefined && isOwnChat(request.sessionId)
    && (request.source?.kind === undefined || request.source.kind === 'user')
  rt.extraKeepForeground = (id, requested) => isOwnChat(id) && hasDefault() || MODES.has(requested)
    || scope.getStore()?.sessionId === id && MODES.has(scope.getStore()?.mode)
  rt.extraSendPrompt = (request, send) => {
    if (!isUserPrompt(request)) return send(request)
    const prompt = hasDefault() ? { ...request, mode: messageMode(request.mode, rt.state?.extras?.defaults) } : request
    // 模式沿当前异步输入链传播，供上游 inbox 插入监听使用；并发请求不共享模式。
    return scope.run({ sessionId: prompt.sessionId, mode: prompt.mode }, () => send(prompt))
  }
}
