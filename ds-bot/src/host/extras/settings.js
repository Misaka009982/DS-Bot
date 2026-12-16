const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => ({ code: 'bot/refused', message, details: {} })

function cleanSettings(value, team) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('Extra settings must be an object')
  const out = {}
  for (const [key, setting] of Object.entries(value)) {
    if (key === 'messageMode') throw invalid('增补消息发送方式已移除，请使用上游输入框的排队或插话。')
    if (team && key === 'botReplyMode') {
      if (setting !== 'steer' && setting !== 'queue') throw invalid('Bot 回执只能选择插话或排队。')
      out.botReplyMode = setting
      continue
    }
    if (key !== 'autoArchive') throw invalid('Unknown extra setting')
    if (typeof setting === 'boolean') out.autoArchive = setting
    else if (!team && (setting === null || setting === 'inherit')) out.autoArchive = null
    else throw invalid(team ? 'Choose a default archive state' : 'Choose on, off or inherit for auto archive')
  }
  if (team && Object.keys(out).length === 0) throw invalid('请选择要修改的团队设置。')
  return out
}

export const cleanBotExtras = value => cleanSettings(value, false)
export const cleanDefaults = value => cleanSettings(value, true)
export const botReplyMode = defaults => defaults?.botReplyMode === 'queue' ? 'queue' : 'steer'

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
