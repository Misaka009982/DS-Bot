// 保留旧模块导出供已有接线透传；当前增补安装不再注册消息方式覆盖。
export function install(rt) {
  rt.extraSendPrompt = (request, send) => send(request)
}
