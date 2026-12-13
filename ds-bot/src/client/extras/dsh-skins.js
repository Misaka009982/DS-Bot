// 按已挂载的皮肤识别，不能只读保存的选择：停用插件时选择记录仍会保留。
// 契约来源及固定参考提交见 addons/dsh-skins.md；背景和资源继续由皮肤自己管理。
export const DSH_SKIN_ATTRIBUTES = ['data-dsh-openbmc-skin', 'data-dsh-uefi-harness', 'data-dsh-meirenzhi-skin']
export const DSH_SKIN_EVENT = 'dsh-skins:active-changed'
export const hasDshSkin = doc => DSH_SKIN_ATTRIBUTES.some(name => doc?.body?.hasAttribute?.(name) === true)

/** 只让出当前窗口的背景绘制；保留字体、密度和持久设置，停用皮肤后可直接恢复。 */
export function dshSkinAppearance(appearance, background, active) {
  return active ? { appearance: { ...appearance, background: undefined }, background: undefined } : { appearance, background }
}

// 直接引用最终令牌，不重算皮肤滑块，也不叠加 DS-Bot 的 70% 下限。
// 卡片用三套皮肤都随滑块投影的 module-platform；输入框保留自己的最低不透明度。
// 字色随对应皮肤表面，避免自定义 Bot 主题的字色与皮肤底色相冲突。
const scope = `html body:is(${DSH_SKIN_ATTRIBUTES.map(name => `[${name}]`).join(',')})`
export const DSH_SKIN_CSS = `${scope}{
--bt-skin-main:var(--dsw-alias-bg-base);
--bt-skin-sidebar:var(--dsw-specific-sidebar-fill);
--bt-skin-card:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-base));
--bt-glass-bg:var(--dsw-specific-input-major);
--bt-bubble:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-base));
--bt-ink:var(--dsw-alias-label-primary);
--bt-ink-2:var(--dsw-alias-label-secondary);
--bt-ink-3:var(--dsw-alias-label-tertiary)
}`
