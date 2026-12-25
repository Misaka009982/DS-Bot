# 增补接入与上游同步

## 固定基线

- 正式版本：`0.4.15`（`Fei-Craft/DS-Bot`）。
- 完整提交：`e818174f1d48b06150989ee21239c2ed5bf05e66`。
- 增补版本／发布 tag／包版本：统一由 `manifest.json` 记录，禁止猜测最新版。
- 依赖锁文件沿用选定的上游正式提交，不修改 DSH 安装文件或用户的 `.dsh` 数据。

## 上游功能优先

相似功能优先使用上游实现；与用户已确认需求不一致时，只保留必要的增补差异，不用旧补丁覆盖上游新机制。

| 功能 | v0.4.15 的处理 |
| --- | --- |
| 主 Bot 管理工具 | 采用上游宿主级工具／提示词过滤及会话隔离；旧版逐 Agent 监听器补丁不再保留。增补只登记 `pause_bot`／`new_bot_session`，并在叫停时暂停私聊目标 |
| Bot 协作、群目标、隐藏工作 | `dsh-adapter.js` 增补私聊委派回执的当轮读取和空闲恢复。沿用上游协作数据库、启动恢复、群聊调度和用户插话机制，不接入旧 `extraKeepForeground` 例外 |
| 消息发送与旧后台任务 | 完全沿用上游主对话内 queue／steer 及隐藏委派保护，移除增补默认方式和覆盖模块；旧 Bot 后台任务按上游保留只读历史，退役工具不重新注册 |
| 目标与换段 | 采用上游按钮、`/new-part`、`recoverNewPart` 和分段历史；移除 Manage 重复入口及独立创建逻辑。私聊目标仍由用户显式启动，手动干净换段暂停目标；主 Bot 回执与旧客户端仅作上游事务的受限调用方 |
| 聊天与工具 | 保留上游桌面 Session 分页、订阅、输入框与专用卡片；普通工具继续按用户要求默认收成一条总数、单项标题、命令与输出三层。群聊增补订阅与上游一样只在群聊且有 feed 时启用 |
| 聊天附件 | 桌面保留上游 `stage-file`／`send`；远程增补只补分片、配对设备归属和提交状态查询，最终发送复用上游 `sendUser`、DSH `fileUploads` 及落盘确认；未确认不报告成功、不自动重发 |
| 工作区、终端及委派 | 上游桌面实现及本机端点边界保持原样；额外目录新增按 Session 的原生写授权，远程资源仍使用真实父子归属、受限根和逐设备读写授权 |
| 群聊 API 与私密信息 | 采用 v0.4.7 的编排轮次／跨段结算与匿名密钥投影，移除旧 `api/runs.js` 补丁；增补日志、工具详情、修改和嵌套委派同步套用所属群的投影，不暴露 `vault_shell` 参数 |
| 记忆模型及开关 | 采用上游自动回顾的开关、取消和冷读取；增补 `memoryModel` 统一覆盖回顾／整理／摘要／学习及本地 CLI 辅助请求，优先于上游 `memoryReviewModel`，省略默认思考档位，失败不回退。清除统一配置后恢复上游路线 |
| 会话内存 | 支持新版 Registry 等宿主能力时由上游 `sessionPool` 持有会话，沿用上游空闲卸载阈值（以 v0.4.15 固定提交为准）、冷读取、租约、保活和按需恢复。旧版仍交由宿主 `sessionController` 创建／恢复／分叉。DSH 客户端按窗口对团队会话的状态预取限流 |
| 学习提案 | 复用上游提案内容、结算与批准／拒绝入口；保留用户要求的独立设备开关，并在执行前重新校验授权 |

## 独立模块

| 目录／文件 | 职责 |
| --- | --- |
| `ds-bot/src/host/extras/settings.js` | 校验团队的 Bot 回执方式、默认归档和 Bot 归档继承。旧的用户消息方式不参与运行 |
| `ds-bot/src/host/extras/memory-model.js` | 独立记忆模型与思考档位校验，模型和档位作为一项配置保存；调用前重验，显式选择失败不回退 |
| `ds-bot/src/host/extras/writable-folders.js` | 通过公开 `registerWritableRoot` 为当前模型 Bot 的 Session 登记额外目录；每步及工具执行前重验，保存撤权、释放、接管和卸载时清理；缺接口保留旧路径，不扩大部署级权限 |
| `ds-bot/src/host/extras/write-settings.js`、`access.js` | 串行设置保存、失败回退与设备消息授权 |
| `ds-bot/src/host/extras/new-session.js` | 旧客户端与主 Bot 的上游换段适配，保留空闲保护、目标暂停和提交前授权校验；不再创建 Session 或维护分段链，客户端重复组件已删除 |
| `ds-bot/src/host/extras/session-tools.js` | 仅主 Bot 使用的模型暂停与回执绑定的新建会话；执行时重验权，默认保留排队输入，拒绝未完成的旧私聊交接 |
| `ds-bot/src/host/extras/private-goal.js`、`ds-bot/src/client/extras/private-goal.js` | 用户显式启动的私聊持久目标、完成／阻塞记录、空闲续跑与停止保护；协议见 [private-goal.md](private-goal.md) |
| `ds-bot/src/host/extras/delegation-replies.js`、`ds-bot/src/shared/extras/delegation-replies.js` | 客户端和宿主共用私聊前台回执的识别规则。宿主再核对父子任务、投递编号和未读批次，直接回传则核对双方交流记录。中断通知单独核对委派仍开放、任务为 `needs_verification` 和通知去重键，读取通知不结清子任务。审批、暂停、换段进行中或来源不明时跳过 |
| `ds-bot/src/host/extras/pending-work.js` | 通过上游逻辑地址和现有协作数据库检查等待、子工作及未读结果，不创建数据库；供目标、新建会话和归档共用 |
| `ds-bot/src/host/extras/archive.js` | 24 小时归档候选、保护规则、公开归档接口和冷历史读取 |
| `ds-bot/src/host/extras/log-page.js`、`tools.js` | 所有权检查、固定真实 throughSeq 的日志分页、PTC 子调用和工具详情；截止序号只取现有 Agent 或非激活投影 |
| `ds-bot/src/host/extras/messages.js`、`todos.js` | 内部消息、失败／重试状态与真实工具待办 |
| `ds-bot/src/host/extras/delegations.js` | 基于 DSH 持久父子目录、实际子会话与结算事件的只读委派；协议见 [delegations.md](delegations.md) |
| `ds-bot/src/host/extras/resources.js`、`terminals.js`、`workspace.js`、`tool-changes.js` | 设备资源授权／短期句柄、真实用户 PTY、受限文件与实际修改记录；协议见 [resources.md](resources.md) |
| `ds-bot/src/shared/extras/` | 纯文本脱敏、增补文案与服务器配对名称校验／二维码元数据更新 |
| `ds-bot/src/client/extras/session-panel.js` | DSH `0.3.0-rc.1` 的 `conversation.session.header.utilities` 提供 `session-panel` 开关与活动计数。Bot 标题按当前会话订阅，复用原生 `conversation.chat.aside` 浮层。只在有入口的主会话中将停靠探针宽度和 `--dsh-chat-end-reserve` 归零，不写入 `dsh.sessionPanel.pinned`。宿主变更时复核 `dockable`、`visibility`、`island`、`watchIsland` 和 `toggle` |
| `ds-bot/src/client/extras/projection-prefetch.js` | 各轮团队刷新共用两个预取名额。只排当前段的 ID，主视图优先，换段移除旧段的排队请求，卸载停止派发。已发出的共享读取交由 DSH 管理 |
| `ds-bot/src/client/extras/` | 电脑设置、设备授权、折叠工具与消息读取适配；`index.js` 仅导出轻量聊天读取，工具视图由独立公共入口 `tool-views.js` 按需加载；网页文件参数由 `file-tools.js` 呈现，`file-arguments.js` 只解释完整参数 |
| `ds-bot/src/client/extras/dsh-skins.js` | DSH 内活动皮肤的背景优先级和表面令牌映射，不复制皮肤资源或修改保存设置；契约与范围见 [dsh-skins.md](dsh-skins.md) |
| `ds-bot/src/shared/extras/myers-diff.js`、`app/ui/src/myers-diff.js` | 将固定上游的纯差异算法原样提取到共享目录，桌面旧路径仅转导出；插件不再反向依赖桌面目录，开发容器只需原有插件挂载 |
| `app/ui/src/lazy-client/extra-tools-lazy.js` | 复用桌面已有的可重试分块加载，工具详情不进入首屏必需 JS；插件单包入口不变 |
| `mobile/src/extras/` | 手机安全开关、工具详情、待办与后台任务阅读 |
| `link/src/extras/device-name.ts` | 已认证设备名称清理／刷新，不参与权限判断 |
| `addons/` | 固定版本、接入检查、打包与用户验收文档 |
| `.github/workflows/release-addons.yml` | 原版／增补独立验证，npm pack 后上传 Releases |

现有源码的变更集中在 `manifest.json` 的 45 个固定接入文件（140 个唯一锚点）。已移除上游退役的 `client/bot-tasks.js` 接入，额外目录授权继续保留，群聊 API 沿用上游实现。增补路由通过 `extras/index.js` 注册到 `registerChannelRoutes`，`channel.js` 不再维护第二条增补分发路径。`rt-types.d.ts` 由云端 AST 扫描生成后提交，固定依赖和架构检查基线不放宽。测试和发布门禁另行列出。不能只复制 `extras/` 而遗漏这些接入点。

## 原文件接入点

| 文件 | 必要接入 |
| --- | --- |
| `ds-bot/index.js` | 安装一个 `extras` 模块，保留上游模块顺序 |
| `host/turns.js` | `turn/user-message` 转交宿主写入的消息 ID。用户消息先写入时，只认紧邻的同一私聊开轮事件。按会话、工具调用和任务编号匹配 `job/registered`、`job/settled` 与 `tool-jobs`。进度通知保留记录，完成通知只消费一次。`step/start` 区分同批开轮的排队回执和后续插话。结算后通知私聊目标，停止入口冻结后续续跑。阻塞绑定失败会话／轮次／事件，新成功核对开始时的阻塞后清理并记录 recovery。保留上游事件轮次和空值处理 |
| `host/channel.js` | 增补状态、端点分发、已认证调用上下文、传递 send.mode；`set-prefs.memoryModel` 原子校验模型与档位，沿用请求顺序保护；附件通过 `extraConfirmSend` 复用上游最终落盘及换段检查 |
| `host/dsh-adapter.js` | 选择「插话」时，私聊前台回执通过 `steer` 进入用户轮次、同一私聊的后台工具完成后单独唤起的轮次或当前有效的私聊目标续跑轮次，写入 `user/message` 后释放本次投递。入队时按当前引擎能力判断能否插话，避免前台任务残留的 `executionKind` 或会话激活前的能力影响回执。目标续跑需核对 `goalId`、`activation`、`runId` 和 `extraGoalView` 的启用状态。处理协作消息的轮次经 `agent/pre-step` 读取同一工作的后续结果，逐条确认。后续步骤还会复查 `next-turn` 中可核实的前台回执，包含自动换段后转交到新段的消息。仅在 `user/message` 写入后按当前会话、消息 ID 和投递编号移除原件。回归见 `ds-bot/test/delivery-durability.test.js`。巡检对唯一未读委派调用 `redriveInbox`。私聊漏结算时，从原投递所在轮次核实正文，再由上游 `reconcileDeliveryStatus({ autoSettle: true })` 统一结算、释放投递并唤醒上级。保存长回复附件前核实来源，事务中复核任务和会话状态。插件残留运行状态时，须由空闲 Agent 的 `turnBoundaryOf` 确认该轮已关闭，结算后仅清理对应轮次。回归见 `ds-bot/test/answer-work-resume-2947.test.js` 和 `ds-bot/test/stranded-running-settle-3783.test.js` |
| `host/delivery.js` | 旧任务直接回传在入队前核对已写入的双方交流记录、父子任务和前台会话，再按 `canJoinTurn` 选择插话或排队。插话时移除已核实的旧前台 `work` 标记，避免轮末再次补发。送达标记仍在会话刷盘后写入 |
| `host/local-agents/adapter.js` | 委派回执不能充当等待中的工具答复。仅有回执时保留 CLI 交付位置，待工具取得答复后一起处理；继续沿用上游分批卡片答复匹配。Codex CLI 和 Claude Code 沿用各自的插话和防丢消息处理，ACP 引擎仍排队 |
| `host/memory.js` | `botShot` 统一接入可选记忆模型；独立配置默认省略 `reasoningEffort`，显式档位经校验后发送，保留上游按实际 provider 执行的跨提供方脱敏、失败重试约束和显式配置不回退 |
| `host/session-pool.js` | 接管前检查新版 Registry 的公开 `turnBoundaryOf` 能力；旧 SDK 的模型选择由 SessionController 持有，沿用既有原生 fallback，不接管其 Agent 或安装新版钩子，不复制旧版模型路由实现 |
| `host/extra-folders.js` | 安装额外目录会话授权模块，在已有 `tools/execute` 入口同步有效目录；根据宿主公开能力更新提示词，保留旧文件工具审批路径，不代答 Shell 的全权限提权 |
| `host/phone.js` | 从真实配对记录验权，传递消息／资源授权上下文，设备列表显示独立读写授权；`phone-set.serverName` 保存服务器扫码名称，二维码与浏览器链接只变显示名，原身份／授权不变 |
| `host/remote.js` | Gateway 不得冒充已配对设备，不得修改电脑授权 |
| `host/parts.js` | 换段统一走上游 `recoverNewPart`／`startSwitch`／`moveOn`，只增加可选提交前校验、新旧 Session 租约与手动目标暂停；历史冷读取、分段标记和换段事件沿用上游。保留可选增强投影／工具字段、旧任务边界拒绝与失效目标输入检查 |
| `host/mobile.js` | 群聊增强投影放在上游逐页读取循环内，保留空白页连续扫描与历史边界；历史采用上游冷读取 |
| `host/feed.js` | 稳定命名原 SSE 会话事件回调供测试定位，不新增监听器、不改变消息发布或权限 |
| `host/constants.js`、`host/builtin-packs.js` | 登记 `pause_bot`／`new_bot_session` 并纳入原 `team-admin` 包；普通 Bot 默认不可见，执行仍由服务端校验主角色。`constants.js` 另外登记只允许更新自身私聊目标的 `bot_goal` |
| `host/tools.js` | 主 Bot 的 `stop_bot` 先冻结目标续跑，再沿用上游停止与回执路径。`syncScopedTools`、`hideBotUnusedTools` 和 `shareBotTools` 在插件卸载时停止同步和注册，避免迟到的回调把旧 `delegate_work` 挂回存活的 Agent。保留上游工具过滤、委派去重与停止后禁写保护。回归见 `ds-bot/test/scoped-tools-creation.test.js` |
| `host/learning.js`、`host/capabilities.js` | 保留上游提案应用流程，异步准备后及实际写入前重新校验设备学习审批授权 |
| `client/command-actions.js` | `extras.privateGoal.schema:1` 时，私聊裸 `/goal` 打开目标设置；群入口不变 |
| `host/prompt.js` | 主 Bot 先暂停并取得回执，再新建干净会话；禁止盲目重试、重放非幂等任务或把切换成功当作故障恢复 |
| `shared/browser-endpoints.js`、`shared/remote-endpoints.js` | 按上游权限分类逐项登记增补端点；团队默认、委派、历史 diff 与资源读写分别验权，完整消息不授予终端／文件／学习审批权限，不放开原本机端点或 DSH Agent 浏览器权限 |
| `client/settings.js`、`client/settings-palette.js` | 通用 → 基础提供默认归档和「Bot 回执」，旧宿主没有 `botReplyMode` 时隐藏回执选项。高级提供独立记忆模型。搜索和设置页共用可见性判断，设置独立记忆模型后隐藏回顾专用模型，保留回顾开关。用户发消息沿用上游入口 |
| `client/bot-settings.js`、`phone-page.js` | 额外卡片／设备消息与资源授权，私聊目标保留，移除重复新建会话行；手机连接页插入服务器名称及仅显式关闭的用户终端清理入口，旧服务器按字段门控 |
| `client/team-core/actions.js` | 设置、目标、后台任务读取及固定的用户终端清理端点；换段使用上游 `newPart`，删除 `extraNewSession` 客户端动作，`team-actions.js` 保留上游兼容导出 |
| `client/index.js`、`client/team-core/pull.js` | 原生 `toolFace` 注入公开 ChatSnapshot 的连续工具分组源。插件和桌面通过共享 `LIVE_ROSTER_FIELDS` 合并增补实时授权。`index.js` 在 `onHydrated` 更新预取队列，按 `retainedBy.mainView` 调整顺序，随团队轮询清理。活动 dsh-skins 接管背景时暂停 Bot 背景绘制、释放宿主令牌覆盖，观察热切换和无事件卸载以恢复上游主题 |
| `client/header.js`、`client/styles.js` | DSH 插件通过 `client/index.js` 的 `showCleanHistory` 启用头像旁的历史按钮。私聊 `parts` 或群聊 `ownParts` 的上一段属于 `cleanParts` 时，点击才在 `Dialog` 内挂载 `EarlierParts`。弹窗独立滚动，`client/cells.js` 仅在内联模式追加当前段分隔线。保留 `TriggerCell` 的交接包路径和独立桌面原有接线 |
| `client/queue-dock.js` | 在当前私聊按实际位置显示只读委派回执，`next-step` 显示「插话」，`next-turn` 显示「排队中」。按 `replyTo` 去重，优先显示「插话」，点击通过 `openExchange` 打开双方记录。用户消息独立计数和操作，群聊仍使用宿主投影 |
| `client/cells.js` | 复用增补工具摘要和纯文本消息组件。原生工具节点按连续段只保留一个摘要，历史 ChatRows 合并连续工具行，保留上游原位审批与 `wait_for_script` 卡片，详情格式见 [tool-display.md](tool-display.md) |
| `app/ui/src/chat-transcript.js`、`app/vite.config.js` | 群聊读取增强页、合并刷新，未知旧接口才回退；增补步骤／脱敏页保持完整读取，上游普通群聊仍用增量刷新。私聊保留上游 Session 分页与订阅；增补子目录的 UI primitives 按实际路径映射到桌面实现，保留上游设置懒加载 |
| `app/ui/src/myers-diff.js` | 保留上游公开算法导出，统一转到共享目录；模块边界清单只登记增补公共入口及共享算法，内部组件继续禁止直连 |
| `mobile/src/connection.ts` | 只增可选字段，不破坏原状态契约 |
| `mobile/src/team/link.ts`、`gate.ts` | 发送前手机门禁、增强读取、撤销时拒绝旧回包 |
| `mobile/src/screens/Settings.tsx`、`manage.tsx` | 设置组件插入；待办和旧任务历史放在现有 Bot／群聊详情，设备及授权范围变化时重新挂载 |
| `mobile/src/screens/Chat.tsx`、`chat/items.tsx` | 工具／状态行及授权缓存隔离；不在聊天列表上方增加任务栏 |
| `link/src/pairing.ts` | 原公钥匹配后才刷新名称，保留类别与配对时间 |

`manifest.json` 的 `anchor` 保留原接入检查；同一文件的新增接入由可选 `anchors` 逐项验证。换段需语义核对 `recoverNewPart` 的空闲／恢复判断、`startSwitch` 的错误／恢复流程、事务 `stage`／`beforeCommit`／`commit`、模型／权限应用和 `moveSchedules`。调用方校验使用内存函数，不写入持久状态；主 Bot 回执和设备授权必须在原子提交前重验。新段准备、提交或归档失败后释放租约，由上游清理孤立新段或保留恢复标记；不能仅凭锚点存在断言兼容。

`extra-*` 是新增协议，不把 `job_output` 名称、普通聊天文字或“未确认”当作完整工具结果。增强字段仅增强客户端使用，原 `chat`／`steps:true` 等旧调用保留原格式。

`logPage` 与归档活动读取显式传入真实 `throughSeq`，兼容旧宿主的必填分页契约；同一次增补扫描共享固定切面。旧会话只用 `sessionController.projections` 的 `sequenced/asOfSeq` 或已加载 Agent，不为补参数激活会话；无可靠序号、迁移中或授权拒绝时明确失败。此修复属于既有 `extras/` 模块，不增加原文件接入点。

PTY 与工作区已注册有限端点，只有公开服务存在时声明相应能力；配对授权默认关闭。终端使用 `subprocess.spawnTerminal` 创建插件用户 PTY，不接管 Agent／DSH 已有终端；输出读取不抢控制权。文件保存使用 `replaceIfVersion` 和单次回执，历史 diff 只取成功结果 `meta.diffs`，不从参数伪造。协议见 [resources.md](resources.md)，接口依据及跨进程／TOCTOU 的保证上限见 [resource-audit.md](resource-audit.md)。静态检查不能解除真实宿主和强文件隔离验收门禁。

资源权限更改会轮换设备资源代次、关闭读取会同时关闭写入；消息授权保持独立。句柄、保存回执和终端输入序号都绑定身份，不得在断线、撤销或切换目标后自动重放。用户终端存活时保留归档保护，换段或删除配对后仍可在电脑明确清理；关闭面板不结束进程。

团队默认通过 `extra-defaults-set` 串行保存到 `state.extras.defaults`。`autoArchive` 和 `botReplyMode` 可分别更新，回包为 `extras.defaults: { schema: 1, autoArchive, botReplyMode }`。`botReplyMode` 仅接受 `steer`（默认）或 `queue`，不能单独给某个 Bot 设置。全局和 Bot 的旧 `messageMode` 不再参与发送或目标判断，也不回传。两个设置端点写入该字段均返回 `bot/invalid`。保存时清理对应废弃字段，失败回退原值，读取不写入存储。

`canJoinTurn` 在协作调度、直接回传和后续 `agent/pre-step` 都检查团队设置。`queue` 关闭私聊回执的当轮插入，包括已排队的直接回传和处理首份回执时后到的结果。切回 `steer` 后重新核对未读回执。插话判断在上游会话激活、能力准备和实际消息入队完成后执行；已交给宿主当前轮的消息照常确认，执行方的漏结算恢复不受设置影响。

用户消息采用上游 `prefs.runningEnter`／宿主 `ui-conversation.busyEnter` 和输入框传入的 mode，不保留发送包装或异步模式上下文。当前私聊只提前读取核实过的前台委派回执，保留前台与隐藏委派隔离、旧任务只读、群聊和定时输入规则。

归档默认关闭，Bot 的显式 `true`／`false` 优先；缺失或 `null` 跟随团队默认，Web 和手机可恢复“跟随基础设置”。取消原来“选择 queue 就隐式开启归档”的关联，旧的显式归档设置保持不变；原本只靠 queue 隐式开启的 Bot 会跟随默认关闭，需要在通用基础启用默认或单独开启。仍只处理超过 24 小时的已结束旧段，执行前重新核对当前有效开关和原运行保护，不删除历史。保存失败回退，普通默认值不能混写设备授权或权限字段。

主 Bot 管理工具缺失的历史根因见上游 [#2107](https://github.com/Fei-Craft/DS-Bot/issues/2107)、[#2070](https://github.com/Fei-Craft/DS-Bot/pull/2070) 与 [#2123](https://github.com/Fei-Craft/DS-Bot/pull/2123)：Agent 上注册的监听器也可收到其他 Session 的请求。v0.4.0 已改为宿主级 `filterBuiltinTools` 与 `scopeTeamTools`，本增补沿用该实现，不再叠加 0.3.10 的逐 Agent 修补。每轮角色冻结和执行时验权保持上游行为；`bot.packs` 不控制内置 `team-admin`，不能用改团队配置代替修复。

主 Bot 工具复用现有 `cancel`／`whenIdle`，干净换段统一调用上游 `recoverNewPart(botId, sessionId, { manual: true, clean: true }, check)`；继续等待 `cancelEffortReplay` 的持久化完成，失败不得返回就绪回执，新建入口用 `effortReplayTurn` 拒绝未结束的重放。`pause_bot` 只暂停当前私聊并给出续接回执，`stop_bot` 沿用上游同时停止当前轮次和任务、静默记录原因的语义。`discard_queued` 默认 `false`，只有显式 `true` 才允许丢弃队列并报告数量；暂停回执绑定调用方、调用会话、目标当前私聊、模型／权限／工作目录和 10 分钟时效，新输入／新轮次会使其失效。同一前台线程的旧私聊仍有 `state.switching` 标记时拒绝再次操作，不误拦独立群聊或后台任务；`handoff_pending` 与 `recovery_verified` 如实反映交接和未验证恢复。

服务器扫码名称复用仅电脑本机可调用的 `phone-set`，不新增远程端点。可选 `serverName` 保存在现有 `phone.json`；空值删除覆盖并回退 `hostname()`，读取视图始终提供字符串 `phone.serverName`，旧服务器没有该字段时隐藏编辑入口。上限沿用配对／握手的 64 个 UTF-16 代码单元；名称不参与身份或授权判断，不更新手机已保存的名称。名称保存失败恢复原内存值，已有二维码只更新名称而不另开配对窗口或延长有效期；Tailscale／SSH 直连没有 `browserUri` 时保持缺省，不生成浏览器配对入口。

私聊目标由 `extra-goal-control` 按目标编号、当前会话和 revision 修改，保存在 `bot.extras.goal`，通过 `extras.privateGoal.schema:1` 宣告入口。1.5.0 起启动、恢复和续跑与消息方式无关；旧配置不参与判断。正常换段保留，停止、手动新建与重启暂停；只有待续跑且当前私聊没有其他待处理工作才追加提示。`bot_goal` 只能更新当前私聊已有目标，不能替用户开启或恢复。具体状态、并发保护和验收见 [private-goal.md](private-goal.md)。

资源读取续轮补齐三处契约：工具列表按实际调用序号消除重复事件、结果按调用区间关联，真实参数中的短说明仅在密钥保护就绪时脱敏投影；内部协作只为原交换账本中仍可核对且非私密的 Bot 对附加 `exchange`；工作区声明 `readOnlyPreview:true`，`extra-workspace-read` 的可选 `readOnly:true` 不分配编辑回执。终端关闭同时等待输出排空和 `done`，避免关闭回包缺少迟到退出事实。

恢复关联的锚点为 `const unblockBot = (botId, id, session, turn, event, watched, started) => {`，已登记到原 `turns.js` 清单。新阻塞保存 `sessionId/turn/seq`；每个已观察轮次在开始时固定当时的阻塞对象与开始序号，成功结算只能清理仍是同一条的阻塞，并核对提供方、轮次和序号，避免旧完成误清新故障。

旧版缺少来源字段，或当前私聊已换到新 Session 时，允许该 Bot 当前私聊新开始并正常完成的一轮确认恢复；后台／其他群会话和仅 `yielded` 不走这条兼容路径。v0.4.9 的阻塞同时按 `roomId` 隔离：群故障只能由该群当前成员 Session 恢复，私聊成功不消除群故障，直接重试清理也使用相同范围。跨 Session 的序号分别记录，不比较大小；`bot.recovery` 只保留真实存在的失败字段，跨会话时另外记录 `failedSessionId`。清除后沿用原保存和收件箱派生逻辑，历史错误不删除，凭据／模型变更的原清理路径不变。截图不能确定用户现场属于哪一种旧状态；源码与回归定义覆盖这两条可静态确认的残留路径，实机结果仍需新版安装后确认。

## 旧 DSH 会话恢复兼容（1.6.1）

上游 [#3109](https://github.com/Fei-Craft/DS-Bot/issues/3109) 与用户重启续跑报告一致。公开 SDK `0.2.1-rc.2` 的 `installModelSelection(agentCtx, selection)` 需要调用方持有的选择状态，`agent/pre-step` 没有 `modelSelection`；`0.2.2-rc.5` 则由 Agent 自身维护模型，单参钩子读取轮次固定的 `modelSelection`。v0.4.6 会话池采用后者，旧宿主导入旧钩子时缺少 `selection`，备用钩子在已有请求头时访问缺失的 `modelSelection.provider`。

仅收紧 `canOwnAgents` 的能力条件，以新版 Registry 的公开 `turnBoundaryOf` 为保守接管门槛。旧宿主使用既有 `sessionController.create`／`resolveAgent`／`fork`，由原生路径安装并维护选择状态；不通过省略报错字段或全局默认模型替换会话原模型。代价是旧宿主不享有本会话池的空闲卸载。此判断与三份真实 SDK 的恢复／分叉／选择行为一并验证，同步新上游时须重新核对契约。

热更新不销毁已存活 Agent，其旧钩子可能继续存在，所以安装修复包后必须完整退出并重新启动宿主。v0.4.15 的 LLM／工具／Typert 协议 peer 仍须以固定提交和 CI 声明为准；旧 SDK 专项只验证会话池保护，不承诺整包支持旧 DSH。测试、构建、打包及版本覆盖详见 [verification.md](verification.md)，不修改 DSH 安装或用户数据。

## 升级顺序

1. 用户明确选定下一份正式 Release，记录 tag 与完整提交。
2. 在独立干净目录验证原版插件、link、手机与桌面构建；不要先带入增补。
3. 比较清单中的 37 个接入文件，优先采用上游已有实现，仅保留明确需求差异；尤其核对 prompt、inbox、归档／卸载、配对、错误事件、PTC 与分页契约。锚点文本相同也不代表语义兼容。
4. 只移植独立目录和逐个固定接入点。未知协议／任务状态应失败或跳过，不静默猜测。
5. 更新 `manifest.json`、检查脚本、固定测试及 release workflow 中原版 checkout 的 SHA；重新编号增补／包版本。
6. 重新生成 `client.js`／`link.js`／`office.js`／`assets/deep-view-rich.js`，运行双方独立验证。若原版失败，优先定位上游／环境；原版成功而增补失败，再定位增补。
7. 用新 tag 发布 npm `.tgz` 和校验信息，先在数据副本验收，再用于正式数据。

## 回滚

退出全部使用同一数据的 DS Bot 宿主。保留增补源码和数据备份，不重置用户 Git 工作区、不删会话日志。重新安装原版正式包；`extras` 字段是增补字段，但不应依赖原版永久保留未知字段，重要授权和设置请备份。v0.4.3 的上游协作账本迁入 SQLite，旧版本不能按新账本继续工作，回退应使用升级前的数据副本。再次使用增补版时逐设备重新核对授权，不要仅凭名称恢复权限。

生成文件未在本机更新；当前源码本身不是已验收的可安装二进制。正式交付以 CI／用户成功构建并验证的安装包为准。
