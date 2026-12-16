// 原生队列也包含群聊、隐藏工作和交接包。只有当前 Bot 的前台回执能进入私聊。
export function isForegroundReply(source, botId) {
  if (!botId || source?.kind !== 'bot' || source.form !== 'relay' || source.role !== 'reply'
    || typeof source.replyTo !== 'string' || !source.replyTo || typeof source.senderSessionId !== 'string'
    || !source.senderSessionId || source.senderSessionId === botId || source.audience === 'user'
    || source.taskId || source.workId || source.roomId || source.senderRoomId || source.silent || source.handoff || source.retried) return false
  const foreground = `fg:${botId}`
  return (source.work === undefined || source.work === foreground)
    && (source.coordWorkId === undefined || source.coordWorkId === foreground)
}
