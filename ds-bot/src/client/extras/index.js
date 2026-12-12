// 桌面仅依赖此增补公共入口；工具详情仍按需加载，避免进入首屏依赖。
export { extraChatRead, watchExtraMessages } from './chat-read.js'
export const loadExtraTools = () => import('./tools.js')
