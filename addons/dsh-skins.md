# dsh-skins 背景与透明度适配

本适配用于 **DSH Web／DSH Desktop 内启用的 DS-Bot 插件界面**。它在 `feat/dsh-skins-background` 分支开发，未纳入已验证的 `1.12.0` 发布候选 `8efa970c5`；当前只交付源码和静态核对结果，生成客户端、运行回归及实际界面验收尚未执行。

## 使用行为

安装并启用 `@iasiv5/dsh-skins` 后，在它原有的皮肤入口选择 OpenBMC Studio、UEFI Studio 或美人志。背景图片、遮罩、模糊和通透度继续在 dsh-skins 中设置，DS-Bot 使用这些设置。

- 活动皮肤期间，DS-Bot 暂停绘制团队及当前聊天的背景，保留已保存配置；切回官方皮肤或停用插件后恢复。
- 主面板使用皮肤的 `--dsw-alias-bg-base`，侧栏使用 `--dsw-specific-sidebar-fill`，卡片和 Bot 气泡使用 `--dsw-alias-bg-module-platform`，输入框玻璃使用 `--dsw-specific-input-major`。
- 直接使用皮肤最终颜色和透明度，不再额外套用 DS-Bot 的 70% 不透明度下限；皮肤自己对侧栏／输入框设置的最低不透明度仍然有效。Windows DSH Desktop 的实色侧栏也遵循皮肤最终值。
- 调整滑块、切换深浅色及切换皮肤实时生效。正文和次要文字跟随皮肤字色；DS-Bot 的布局、字体、圆角、强调色和用户气泡设置沿用原逻辑。
- 不复制壁纸、品牌资源或皮肤算法，不读取皮肤私人配置文件，不保存第二份皮肤设置。显式编写的 DS-Bot 自定义 CSS 仍沿用上游的最后加载规则。

独立 DS Bot 桌面应用、DSBotDeck 和手机原生应用不在本次范围内。没有活动 dsh-skins 的窗口继续采用上游背景和其他皮肤的透明度桥。

## 契约与接入

只读参考仓库：[iasiv5/dsh-skins](https://github.com/iasiv5/dsh-skins)，固定提交 `372613a7b102491bec9096c98ef220dfff38a54d`。

- [runtime.js](https://github.com/iasiv5/dsh-skins/blob/372613a7b102491bec9096c98ef220dfff38a54d/src/client/runtime.js)：背景通过 `body::before`／`body::after` 绘制；颜色通过宿主 `theme.overrideTokens` 投影，切换及热更新派发 `dsh-skins:active-changed`。
- [translucency.js](https://github.com/iasiv5/dsh-skins/blob/372613a7b102491bec9096c98ef220dfff38a54d/src/client/skins/translucency.js)：滑块投影及各表面的独立下限由皮肤负责，Bot 不重算。
- 活动标记：`data-dsh-openbmc-skin`、`data-dsh-uefi-harness`、`data-dsh-meirenzhi-skin`。UEFI 的属性没有 `-skin` 后缀，不能靠通配后缀识别。
- 停用插件不一定发事件；本适配也观察上述标记。保存的 `dsh-skins:active` 和残留的 `window.__DSH_SKINS__` 都不能证明皮肤仍挂载。

`ds-bot/src/client/extras/dsh-skins.js` 定义标记、受限样式和仅用于当前绘制的背景参数。唯一原文件接入是 `client/index.js` 的 `installTheme`：释放 DS-Bot 自己的宿主令牌覆盖，清除旧透明度桥的内联值，让 CSS 引用皮肤令牌；离开皮肤后恢复覆盖。复用原观察器及逐帧合并，卸载时移除事件、取消待处理帧，迟到背景加载回调不再写样式。

## 验证

新增／扩展的回归定义：

- `ds-bot/test/extra-dsh-skins.test.js`：挂载证据、其他皮肤隔离、团队／聊天背景优先级、不发多余图片请求、保留字体和密度、停用及安全外观恢复。
- `ds-bot/test/plugin-host-smoke.test.js`：生成客户端在真实 Cordis Context 下的两种加载顺序、切换、无事件卸载、重复刷新及插件清理；DSH 服务及外部皮肤按契约模拟。
- `ds-bot/test/browser/extra-dsh-skins.test.js`：Chromium 计算实际 Bot 表面样式，覆盖三种皮肤标记、深浅色、0／20／65／100% 的基础表面 alpha、宽窄窗口和 Windows 低特效规则。侧栏、卡片、输入框分别对照各自最终令牌，并验证背景恢复。该夹具不代替真实皮肤安装验收。

本机按环境规则只做语法、UTF-8、导入、接入锚点和差异静态检查，不运行测试、构建或安装，也不手工更新 `client.js`。生成后需保留原 `skin.test.js`、`appearance.test.js`、`perf-client.test.js`、样式和界面架构检查，通过对应提交的 CI 再交付安装包。

由部署者在安装后的首轮使用中检查：先保存一份 Bot 聊天背景，再分别启用三种皮肤、改变背景和通透度、切换深浅色及 Bot／Agent 界面；确认背景来自皮肤，低于 70% 的主表面仍可继续变透明，输入框／侧栏遵循皮肤自己的下限。切回官方或停用皮肤应恢复原 Bot 聊天背景，刷新页面不丢设置。若出现皮肤不生效、背景叠加、停用后无法恢复或持续样式刷新，保留控制台错误与版本信息，先停用皮肤并退回原已验证客户端。
