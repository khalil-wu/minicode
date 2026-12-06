# 页面、组件与状态比对起始清单

本批只完成真实入口和注册表的起始清单；**没有启动 UI，没有截图，没有把任何页面标为已比对**。下一批应按本计划逐页展开源码、在实际页面操作并采集证据。不得把入口存在、源码已读、probe 通过、页面截图通过混成同一状态。

机器可读清单：[page-state-inventory.json](page-state-inventory.json)。共 **122 条入口/组件/状态记录**，其中设置导航注册 28 项、额外设置面板 5 项、右侧静态面板 13 项、动态面板模板 5 项、底部可见选项 4 项。记录包含别名、共享宿主、内部渲染分支与状态，**不是 122 个独立页面，也不是已完成页面数**。

## 基线与证据边界

- 工作目录：`/Volumes/D/MiniCode`；任务分支：`codex/wave44-dec1-parity-fixes-20261204`；源码 HEAD：`aff74ba2e368f13e2de5823f6d23dd53c7849e0a`。本批开工暂存区为空。项目中已有其他 agent 的产品和审计修改，本批只写本目录。
- 安装版 Desktop：`/Applications/ChatGPT.app`，`26.1201.41126` / `33981`。此前锁定 main bundle `.vite/build/early-bootstrap-916-3539fd2a37f1bebe.js`，SHA256：`315d06c7a77bd4adee6d2c04041650e051449a239bd7bb04624a1dda36f26db2`。该 main bundle 不是所有 webview 组件的阅读证明；实际页面比对时继续锁定相应 UI chunk。
- 本地 Rust：`37103d7f01e82162472c6fba7b4088d5a1303321`。它只用于协议和运行时行为对照；不能用 Rust 存在某能力来证明 Desktop 页面外观或入口。
- 代码编辑界面参考 Cursor；**Cursor 版本和实际 UI 尚未锁定**，在编辑器批次开工时记录版本、构建与设置。
- 已全文读 8 个入口文件：`App.tsx`、`lib/standalone-routes.ts`、`shell/NavigationRail.tsx`、`lib/page-navigation.ts`、`overlays/spotlight-store.ts`、`lib/artifact-editor-navigation.ts`、`main.tsx`、`shell/WorkbenchShell.tsx`。状态为 `read-not-compared`。
- 另有 12 个文件仅读取清单所列区间，状态为 `partial`。SettingsCenter、SidebarRight、MainSlots、BottomDock、ChatPane 等并未全文覆盖；子组件导入和 JSX 映射不能替代子组件全文阅读。SHA 和实际行范围在 JSON 的 `source_read_scope`。
- 标签 `evidence_level=locator-only` 是搜索定位候选，不能声称已读完整行为。所有记录 `actual_ui_status=not-run`、`reference_comparison_status=not-compared`、`screenshots=[]`。

## 关联的既有审计证据

主审已将 B01 审计提交为 `4421928fb217e25618f4fb1745fcebbb411fa8a8`；本清单入口读取起于 `aff74ba2`，收尾已复核20个读取记录的源码 SHA 未变。B01 没有修复其产品问题，也没有原生 UI 验收。

- [B01 主审结果](../continuation-2026-12-06-b01/REVIEW.md)、[读取覆盖汇总](../continuation-2026-12-06-b01/coverage-summary.json)、[环境链附加读取证据](../continuation-2026-12-06-b01/environments/reading-evidence.json)。它们用于衔接调用链与probe，不替代页面比对。
- 旧交叉审阅：[后端](../cross-review-2026-12-06/backend/REVIEW.md)、[前端](../cross-review-2026-12-06/frontend/REVIEW.md)、[桌面](../cross-review-2026-12-06/desktop/REVIEW.md)。引用保留各自范围，未自动采纳为本清单源码的当前验收结论。
- [历史真实 Electron 复测](../cross-review-2026-12-06/ui/REVIEW.md)及[结果与源 SHA](../cross-review-2026-12-06/ui/layout-result.json)在 `f75d7ad5` 基线确认首页按钮遮挡和设置侧栏布局回归；这两个场景应列入 U01/U02 重放。该轮 MiniCode 1090×744/1440×900，参考847×600、DPR2，不能称作相同视口的1:1像素验收。其编辑器图为 VS Code，也不能据此判定 Cursor 已对齐。

本批未重跑历史 UI；旧截图存在不改变清单122条记录当前的 `not-run`。JSON `related_audit_evidence` 记录了证据路径、SHA和采用边界。

## 已确认的入口结构与容易漏掉的分支

| 区域 | 实际注册/挂载入口 | 比对时保留的区别 |
| --- | --- | --- |
| 根导航 | `lib/page-navigation.ts:7`；`NavigationRail.tsx:75` | home、plugins、automations、projects、models；settings 独立临时页；appMode 的 chat/cowork/code 不是三个根导航 URL |
| 普通工作台 | `WorkbenchShell.tsx:427` | Header、导航、左右侧栏、主区域、底部与 code statusbar；宽屏/窄屏 drawer、右侧展开、原生 titlebar 分支 |
| App 弹层 | `App.tsx:256` | command palette、Spotlight、QuickOpen、快捷键、实时制品、项目编辑；任务/测试/PR 三个 modal 的 Suspense 是 null，不虚构加载 spinner |
| 保留挂载页 | `App.tsx:271` | settings、models、agent editor、code review 首次访问后保留；关闭/重开、草稿、滚动、焦点与后台请求需要测试 |
| 独立 Spotlight | `App.tsx:233` | `/spotlight` 提前 return，不挂 WorkbenchShell；普通 Spotlight overlay 与此入口各有样本 |
| 其他独立 route surface | `App.tsx:351` | dictation、onboarding 三步、MCP app 别名路由、browser handoff、diff、plan summary；这些分支仍在普通 App 树中，实际窗口/遮盖效果待验 |
| 插件/代码审查路由 | 两个 `*-navigation.ts` parser | edit/manage 别名；workspace 与 GitHub PR / GitLab MR 详情；不据文件名猜 URL |
| 产物编辑器 | `App.tsx:326`；`lib/artifact-editor-navigation.ts` | spreadsheet/presentation 经 external store 进入；session/file/new 参数分支，不自创 URL |
| 设置 | `SettingsCenter.tsx:413`、`:934` | 28 项注册不等于全部默认可见。provider 跳 ModelsAccounts；marketplace 复用 PluginsTab；codeReview 实际子组件是 CodeNavigationTab |
| 设置限制 | `SettingsCenter.tsx:477`、`:498`、`:515` | 本地/远端支持集合、当前窗口主机不匹配卡片、能力开关；集成二级导航的计数条件；隐藏 visited pane |
| 额外设置 | `SettingsCenter.tsx:895` | gateways、debug、extension、chronicle、MCP extension；debug settings 与 App DebugModal 是不同宿主；browser/computerUse subpath 内容待展开 |
| 主区域 | `MainSlots.tsx:579` | chat/editor/file 三种真实 slot；editor full chrome、文件标签与分割；ImagePreviewOverlayHost |
| 右侧面板 | `SidebarRight.tsx:412`、`:1663` | 13 个静态面板受能力/调试条件约束；sources/file/automation/MCP/plan 用动态 ID 模板，不能把每条数据算新页面 |
| 底部面板 | `BottomDock.tsx:19`、`:349` | code 可见 problems/output/debug/terminal；其他模式仅 terminal。git/budget 有渲染分支但不在 TABS，用户触发入口仍未解决 |
| 聊天主区 | `ChatPane.tsx:349`、`:535` | switching、隐藏的 hydration 播报、消息、输入器、只读归档预览、搜索、summary、worktree restore、选中文本操作、变更摘要；工具/审批子注册表仍待展开 |
| 共享宿主 | `App.tsx:250`、`:420`；`DialogService.tsx:70` | MCP inline/fullscreen/panel、toast 顶/底位置、confirm/choice/alert/prompt 的 imperative root；业务调用方继续逐项追 |

## 每条记录的验收方法

1. **先补真实调用链。** 从 JSON 的 `source_entry` 和源码 snippet 进入，读组件、动作注册、状态 store、bridge/protocol、后端 handler 与 harness，记录 path、SHA、实际阅读行范围。遇到动态菜单、子弹窗、内嵌编辑器时新增子条目；保持父子关系和别名，不复制成假页面。源码未读完则保留 `partial`。
2. **锁定同一场景。** 两端记录版本/HEAD、窗口尺寸与内容 viewport、DPR、系统缩放与页面 zoom、locale、theme、系统字体设置。等字体加载完成再截；记录实际 `document.fonts` 状态、`navigator` 平台和 computed font。原生窗口边框/titlebar 与 webview 内容分别记坐标。
3. **在真实 UI 触发。** 从可见导航、键盘动作或真实 deep link 打开；记录 exact button/aria label/selector、前置数据、操作顺序和返回/关闭方式。只有 store 条件而没找到用户动作的条目继续 `pending-trace`，不注入状态后假装用户入口已通。
4. **覆盖状态并记录转移。** 至少考虑 `open/loading/empty/error/disabled`；不适用要附源码或实测理由。补 normal/populated、search/no-match、expanded/collapsed、selected/unselected、retained reopen、hover/focus、keyboard、scroll/resize 等具体场景。异步场景确认 stale response、取消、关闭重开和跨主机切换的归属。
5. **逐控件核验外观与文案。** 抽取可见标题/描述/占位符/按钮/菜单项/tooltip/空态/错误/禁用说明，比较精确文本和换行；采集字体族、字号、字重、行高、字间距、baseline、padding/gap、宽高、边框、圆角、阴影、颜色、图标尺寸及描边。图标继续比较真实 SVG/viewBox/path 或资源，不能以同名 icon 认定一致。
6. **核验动作结果。** 记录按钮启用条件、hover/focus/pressed/selected、命中范围、键盘顺序、Esc/Enter/快捷键、焦点捕获/恢复、滚动容器与位置。对改变数据的操作使用可恢复的测试数据，保护其他 agent 的草稿和未保存内容。
7. **留下可复核的双端证据。** 每个场景保存 MiniCode/参考截图、DOM/可访问名称与 computed-style 摘要、必要的请求/事件轨迹、状态进入与退出记录。动态时间/用户数据等不可比区域在 diff manifest 指定原因，不能随意掩掉差异。截图成功不代表调用链验证完成。
8. **登记结论并按批提交。** 每个问题包含触发、两端实际结果、源码定位、截图/轨迹、影响与剩余边界。修复后在同一份源码构建与必要测试、重放场景；提交前重新核对 cwd/branch/HEAD/index，仅暂存该批文件或 hunk。未要求不 push、不建 PR。

建议每个场景的证据目录为 `output/.../page-inventory-2026-12-06/ui/<entry-id>/<scenario-id>/`，内含 `minicode.png`、`reference.png`、`diff.png`（确有可比视图时）、`manifest.json`。`manifest.json` 至少记录双方基线、时间、viewport/DPR/locale/theme、进入步骤、输入数据摘要、实际控件与样式、运行结果、已知遮罩和证据文件列表。当前未创建这些截图文件。

## 分批执行顺序

| 批次 | 具体内容 | 完成门槛 |
| --- | --- | --- |
| U01 外壳与根页面 | 首页 draft/已有会话、三模式、项目空/有/搜索/错误、插件市场、定时任务、models；Header/左右侧栏、profile/explore菜单、连接状态、宽窄屏/右侧展开 | 子组件及真实入口补全；共同基线下双端逐状态证据；同名页面与版本缺项分开记录 |
| U02 设置 | 28 注册项逐项内部行与所有弹窗；5 额外 pane；licenses；本地/远端/跨窗口主机；插件启用与计数；隐藏 visited panes 和搜索 deep link | provider/marketplace 别名不重复；所有按钮/菜单/文本/字体/icon 有定位；未开放能力保持明确未验 |
| U03 弹层与独立窗口 | command palette/QuickOpen/两种 Spotlight、快捷键、实时制品、项目、任务、测试、PR、反馈、workspace overview、agent/plugin编辑、debug、onboarding、dictation、handoff、diff/plan、MCP独立页、两个产物编辑器 | open/close/return/focus/加载/空/错/禁用与键盘路径；Electron窗口创建链和其他 HTML entry 完成盘点 |
| U04 面板与代码编辑器 | 主 chat/editor/file；13右侧面板和5动态模板；4底部项；git/budget是否存在真实入口；终端分屏/会话、browser、diff、文件预览 | Cursor版本锁定；编辑器标签/菜单/未保存文件保护；终端与浏览器真实宿主行为；面板布局和 resize/focus 证据 |
| U05 聊天与 harness | MessageList真实 renderer 表、Composer全部菜单、Markdown/附件/计划/推理/工具/审批/request_user_input、执行回放、并发 agent/sidechat、失败/取消/恢复 | 每类消息 cell 与控件的完整 UI→store→WS/RPC→handler→harness→event→UI 链；真实操作/流式/恢复证据；不能用单元 probe 代替端到端 |
| U06 全局样式与回归 | main.tsx 已确认的 CSS 导入顺序、token与局部覆盖、全部字体和glyph；中英文/深浅主题/缩放；U01–U05修复后的共同场景 | 去除别名重复后确认没有未展开入口；构建、相关测试和真实 UI 回归；保留未能验证项及原因，不宣称无证据的“全部一致” |

U01–U06 是下一步验收分组，尚未执行。若多个 agent 同时做页面比对，开工前分配互斥组件/证据目录；共享 shell/token 的修改由一个 owner 集成，其他 agent 提交具体差异证据。比较他人的 CMD/报告时，先核对其版本、源码 SHA、实际截图与触发步骤，再决定采纳或修正，不能只根据结论合并。

## 当前仍未解决的重点

- `MessageList` 内消息/工具/审批 renderer、`Composer` 内部控件和 harness 全链路尚未展开；这是后续重头，不在本次入口阅读覆盖内。
- SettingsCenter 下的全部 pane 内部行、嵌套对话框，HeaderBar、SidebarLeft、ProfileAccountMenu 内部动作仍需逐项全文读与验。
- `bottom.internal.git`、`bottom.internal.budget` 仅确认渲染分支，用户触发未追到；features/scheduler 等默认导航排除项也保留入口待追。
- `dictation/setup-main.tsx`、`desktop/mini-quick-chat-main.tsx` 仅发现文件名，尚未读入口/窗口创建，不能据此宣布所有独立窗口已枚举。
- 已确认 `main.tsx` 的 CSS 引入链，但 CSS 文件、字体资源和图标资源尚未完整读取或比较；壳层 `var(--font-ui)` / `var(--text-md)` 的使用不能证明实际字体正确。
- 安装版与 Cursor 实际页面均未启动或截图；所有 122 条记录的 UI 状态保持 `not-run`。

## 本批验证

JSON 已检查唯一 ID、源文件存在及定位行不越界、28项 settings 注册数、所有 UI 状态为 `not-run`、截图列表为空。全文阅读记录与文件行数、源 SHA 一致；局部范围没有升级成全文阅读。检查过程中更正了少数初始定位行、`archivedPreview`/hydration实际条件以及“筛选 Pull Requests”的精确文案。

本批没有修改产品代码，因此没有做产品构建或 UI 运行测试；清单验证不构成产品验收。后续每批补证据和修复后，按项目约定构建验收与及时提交。

## 2026-12-06 续接后的当前性复核

在 `4421928f` 的当前工作树复核了清单唯一 ID、种类计数、28 项设置注册、路径/行界限与 20 个历史读取文件 SHA：[复核脚本](revalidate_inventory.py)、[结果](validation-current.json)。122 条入口/组件/状态结构保持。初检 3 个历史文件发生变化；收尾期间又有并发修改，最终 14 个历史读取文件 SHA 未变，`App.tsx`、`SettingsCenter.tsx`、`QuickOpen.tsx`、`MainSlots.tsx`、`SidebarRight.tsx`、`WorkbenchShell.tsx` 6 个已变，涉及 98 条历史入口定位。这些旧源码行和全文记录保留历史身份，没有自动升级成当前已读/已对齐。

对精确 snippet 的重新定位只是机械候选，不等于重新阅读行为。后续应使用结果中的 `source_changed_since_read` 和 `exact_snippet_candidate_lines` 逐个重核；原清单仍非完整穷举，全 122 条实际 UI 状态仍为 `not-run`。

本轮已继续展开非 General 的“查看器”页面及文件打开消费者：[B02 查看器调用链报告](../continuation-2026-12-06-b02/page-chains/REPORT.md)。新增完整组件/存储/helper/协议阅读、13 个受控场景与当前参考模块比对；确认侧栏文件预览跳过插件偏好和旧 Web 存储失败反馈子项。该局部证据没有替代真实页面截图和完整状态验收，也未将页面记录改为完成。
