# 常规设置真实消费者续审

接续聊天 `01a246d9-7732-7fb3-8d43-f42cf9d3d1a7` 未落盘的 General 源码报告。基线 `4421928f`，产品只读；当时的 13 条源码阅读记录与当前文件 SHA 全部一致。保留原 [reading-ledger.json](reading-ledger.json)，新增探针和本报告。该 ledger 中的全文阅读不等于整页行为或像素验收。

当前真实 UI 见 [复测](../../page-ui-2026-12-06/settings-general/current-recheck/REPORT.md)。其他任务修改了 SettingsCenter：侧栏从历史 77px 恢复到 231px，输入从 13px 恢复到 167px。本报告不把旧侧栏问题继续当成当前未修复项。当前 GeneralTab 与 serviceTierState 未变，下面两项仍可复现。

## AUDIT261206-GENERAL-B02-001 · P2 · 设置页“默认响应速度”写入当前聊天/回合，且选项未消费模型和访问能力

**已确认，产品未修。** 打开已有聊天后进入常规设置，点击“响应速度档位”的“快速”，生产组件将当前 conversationId 传给 `applyServiceTierSetting`。空闲时发 `llm.config.set(conversation_id=当前聊天)`；运行时优先发 `turn.settings.update`。其他聊天与新草稿的显示不随之改变，保存入口也没有调用持久默认配置的写入者。页面却明确描述为“统一配置聊天、子智能体与上下文压缩的默认响应速度档位”。

实际链：`GeneralTab.tsx:495–551` → `serviceTierState.ts:74–128` → `ws/handlers/misc.py:1477–1494` → `SessionCommandHandlersMixin.set_service_tier/_apply_persisted_service_tier`（`command_handlers.py:311–331`）。后者保存当前会话 model selection 及当前 session 的 `_service_tier_override`；空白页没有会话时只改 session override。新 Session 没有该 override。此处没有实际重启整个产品，不把新对象探针称为完整重启验收。

另一可见边界来自同一设置消费者：固定三个按钮 Standard/Fast/Flex，不读取服务访问权限或实际模型的 serviceTiers，即使实际模型选项提供 ultrafast 也无法呈现，并且没有参考的 loading/不可用门控。`normalizeServiceTier` 也只接受空值、fast、flex，把 ultrafast 归为空值。**不能据此声称后端绕过权限**；这里只确认设置可见选项与传参范围不对齐。

现装参考为 **26.1201.41126 / build33981**：

- `637510.b81ddb858b.js` 的 `LnMb.t7`，UTF-16 `[125591,126758)`：无参数调用 `gAqY.kg()` 获取默认配置；没有 serviceTierAccess 或选项不足两个就不显示；从 availableOptions 生成菜单并消费 loading。
- 同文件 `ae` `[126758,127852)`：显示服务端/模型选项、图标、说明和选择状态。
- `887074.b10126b9e6.js` 的完整 `gAqY` `[15146,22251)`：默认 conversationId 为 null，沿配置 host/profile 查询默认值；成功变更调用配置 setter。聊天控件走同模块的其他 owner 分支，本项不否认参考也支持单聊天覆盖。
- 同文件 `DX7P` `[22252,23378)`：调用 `setDefaultServiceTierConfig(value, activeProfile)`，刷新配置查询。现装 `710843.f4148803f3.js` `[1359323,1359408)` 的实际方法继续调用 `defaultTurnConfig.writeServiceTier`。这里没有把方法名当作整条磁盘写入的动态证据。

动态证据：[JS 探针](probe-general-controls.cjs) / [结果](probe-general-controls.json)，执行完整生产组件、serviceTierState 与原版 t7/DX7P；[Python 探针](probe-general-tier-owner.py) / [结果](probe-general-tier-owner.json)，执行真实 session 方法。JS 9 例包含本项的空闲/运行/空草稿、失败回滚正控、参考隐藏和动态选项；Python 3 观察确认 repository/session 所有权。React、store、transport、host-service 和 repo 为明确内存边界，没有真实 WebSocket、模型、用户配置写入。参考 gAqY 编排仅源码对照，不称整个 hook 已动态联通。探针的 ultrafast 选项为输入 fixture，只证明组件消费动态选项，不证明当前真实账户/模型获准使用该档。

实际外观见 [响应速度三按钮原图](../../page-ui-2026-12-06/settings-general/details/03-page-04.png)。该图证明 MiniCode 当时呈现，参考同状态截图未采；不从旧参考首屏未出现某行推断功能缺失。

去重：关联旧 `AUDIT261204-FE-05`、`W9SEAL-04`，旧项修过 wire priority 别名、会话泄漏和乱序回执；本次失败回滚正控保持有效。新发现是 General 设置消费者的持久默认范围和动态选项，不能用旧 Composer `/fast` 的通过结论核销此子项。不按多个调用层重复计数。

验收：从任何已有聊天进入 General 均读写实际默认配置及正确 host/profile，按现装参考 gate、模型与可用选项显示；持久化后新聊天/重启应生效。现有单聊天/运行回合覆盖入口保留独立语义，失败回滚、切聊天及配置失败分别验证。

## AUDIT261206-GENERAL-B02-002 · P2 · 应用语言只有中英两种，缺少参考实际语言注册表

**已确认，产品未修。** General 语言选择器只有 Auto、English、简体中文。`GeneralTab.tsx:252–267,317–326` 写死两个 locale；`desktop/preferences.js:103` 也只接受这两个值；`i18n/locale.ts:1–10` 对日语、韩语、繁体中文等自动检测一律退回英文。不是只有菜单漏列：当前 i18n 类型/目录范围本身仅中英。

现装原版 `LnMb.aA` `[156823,159721)` 通过 `W0tK.Be()` 取得真实 locale registry，加上 en-US，按母语名称排序并支持母语/英语/当前语言搜索。`475694.7a62fe1312.js` 的 `qHgF` `[73,4951)` 登记 **65** 个实际 lazy locale loader，`W0tK` `[122792,124597)` 解析、匹配和加载；加 en-US 后可选 **66 种语言**，不是据国际语言清单臆造的数量。

上面的 JS 探针直接执行真实注册表和 W0tK：`ja-JP` 得到实际记录/母语名称；生产 MiniCode picker 只有三项（含 Auto），本地 resolveLocale('ja-JP') 返回 en-US。真实本地菜单截图见 [语言菜单](../../page-ui-2026-12-06/settings-general/details/04-select-02-pointer.png)。未启动原版菜单、未加载验证 65 个翻译文件的逐条质量；不宣称所有参考文案已全文读完。

去重：旧 `I18N-02` 是英文模式残留裸中文；旧 `SETTINGS-11/UI-VOICE-LANGUAGE-01` 是听写语言。本项是应用界面的可选语言覆盖，三者分别验收，搜索能力已有正控不重新报缺失。

验收：以当前参考实际 registry 对账可选 locale、自动检测、持久化校验、加载失败、搜索与回退；不能只往菜单追加语言名而让渲染仍全部使用英文。

## 阅读、复现及剩余边界

本轮重新完整读 GeneralTab 1250 行和 serviceTierState 128 行；沿 backend setter、WS handler 和参考组件逐层核对。原 13 个已读文件继续保留原状态，精确 SHA/范围见 ledger 和本目录 coverage。参考函数提取原始范围、SHA 见 reference-functions/reference-shared-modules 及探针 sourceEvidence，未把整个 minified bundle 记为全文阅读。

沿用 [真实 UI 清单](../../page-ui-2026-12-06/settings-general/INVENTORY.md) 的 34 个标题、5 菜单和 8 hover；它们只证明列出的实际状态。权限确认、完整视图、上下文显示、发送键的新增持久化交互由 UI 续测另报。其余平台、快捷键注册、系统启动、更新安装、许可证/诊断、各 feature/account 组合仍待核。所有 34 项文字/图标/字号与参考逐项同状态对照、参考 zoom、完整后端消费者和整个 4921 项范围均未完成。

探针初轮因根路径多一级、webpack 三参数导出格式 fixture 不正确而失败，修正探针后通过；不把这两次脚本错误记成产品问题。审计未修改产品、未发模型请求。

参考片段交付完整性由 [verify-reference-artifacts.cjs](verify-reference-artifacts.cjs) 验证100项（[结果](reference-validation.json)）。reference-chunks 中以数字开头的整包文件仅为本地导航缓存，不提交；函数/模块精确片段和安装归档路径/内容SHA保留，可据此重验。
