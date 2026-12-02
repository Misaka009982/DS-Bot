const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => ({ code: 'bot/refused', message, details: {} })

export function cleanBotExtras(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('Extra settings must be an object')
  const out = {}
  for (const key of Object.keys(value)) {
    if (key === 'messageMode') throw invalid('增补消息发送方式已移除，请使用上游输入框的排队或插话。')
    if (key !== 'autoArchive') throw invalid('Unknown extra setting')
  }
  if (Object.hasOwn(value, 'autoArchive')) {
    if (value.autoArchive !== null && value.autoArchive !== 'inherit' && typeof value.autoArchive !== 'boolean') throw invalid('Choose on, off or inherit for auto archive')
    out.autoArchive = typeof value.autoArchive === 'boolean' ? value.autoArchive : null
  }
  return out
}

export function cleanDefaults(value) {
  const out = cleanBotExtras(value)
  if (typeof out.autoArchive !== 'boolean') throw invalid('Choose a default archive state')
  return out
}

export const autoArchive = (settings, defaults) => typeof settings?.autoArchive === 'boolean' ? settings.autoArchive : defaults?.autoArchive === true

// 名称和客户端自报的类别都不是授权依据；device 只能取宿主的已配对记录。
export function remotePermissionError(enabled, device, endpoint, payload) {
  if (endpoint === 'phone-extra-set') return refused('Remote access cannot change the computer authorization switch')
  if (!['update-bot', 'update-room', 'create-bot', 'create-room'].includes(endpoint)
    || payload === null || typeof payload !== 'object' || !Object.hasOwn(payload, 'permission')) return undefined
  if (device?.kind !== 'phone') return refused('Permission changes require a paired phone device')
  if (enabled !== true) return refused('Allow remote permission changes on the computer first')
  return undefined
}
