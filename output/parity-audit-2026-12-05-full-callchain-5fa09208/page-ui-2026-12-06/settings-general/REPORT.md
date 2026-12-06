# 常规设置页：真实窗口与操作证据

> 2026-12-06 16:09 当前复核：其他任务的未提交 CSS 已将侧栏恢复为 231px、搜索输入恢复为 167px，详见 [当前源码复测](current-recheck/REPORT.md)。以下 15:43/15:48 记录与截图作为历史证据保留，不代表当前布局仍为 77px。

> 2026-12-06 16:27 交互续验：完整访问选项、默认完整视图、上下文使用显示、发送快捷键已在隔离实例中完成修改/重启回读/恢复；详见 [真实交互与持久化](interaction-validation/REPORT.md)。对应下游尚未运行的场景仍保留待验。

日期：2026-12-06，Asia/Shanghai。范围：常规页的实际打开、全部页面滚动、下拉展开/关闭、键盘焦点、悬停，以及侧栏和首屏几何。只写本目录；未修改、暂存或提交产品源码，未操作现有 Codex 窗口，也未重跑旧 Codex 采集脚本。

**结论：MiniCode 真实窗口再次证实设置侧栏压缩缺陷；本次完成当前常规页全部 34 个设置标题的截图覆盖，并实际检查了 5 个下拉菜单。不能标为 1:1 验收：参考 General 采集时没有直接记录缩放，参考用户状态隔离也未得到证明。**

## 证据入口

- [Codex 原图逐字节副本](00-reference-codex-general-original.png)、[MiniCode 首屏原图](01-minicode-general-firstscreen.png)、[向下滚动 481px 原图](02-minicode-general-scroll.png)。均为 1694×1200 PNG，没有缩放或拼接。
- [首轮完整测量 JSON](general-result.json.gz)、[扩展操作完整 JSON](details/general-result.json.gz)、[简要校验与跨批次源码变动清单](verification-summary.json)。完整 JSON 保留每个截图的控件、字体、图标、矩形、裁剪、焦点、弹层选项和源码 SHA。
- [逐行/按钮/菜单/悬停清单](INVENTORY.md)：全部 34 个标题、首屏 24 个可见控件（22 个 button）、全页按钮去重表、5 个实际下拉菜单选项。
- [可复现采集脚本](capture-general.mjs)，基础模式与 `--extended` 模式；[清单生成脚本](summarize-general.py)。

## 参考来源与可比性边界

原图来源为 `output/parity-audit-2026-12-06-live-full-914c2f27/screenshots/codex-live/06-codex-settings-general.png`。已读取同目录 `codex-live-report.json` 以及 `scripts/capture-codex-live.mjs` 的完整 443 行，复用真实截图，不从记忆重建参考页面。

原采集时间为 2026-12-06 14:01:18–14:01:35。脚本通过正常鼠标事件打开个人资料菜单和设置，使用 CDP `Page.captureScreenshot` 原尺寸截图；没有显式改变 viewport、DPR、Electron zoom 或 CSS zoom。

伴随审计标注参考应用为 **26.1201.41126 / build 33981**，本轮只读检查当前 `/Applications/ChatGPT.app/Contents/Info.plist` 也得到该版本。但原捕获 JSON 本身没有写入版本或捕获时 app/webview bundle hash，因此不能把今天的版本检查替代捕获时的完整构建证明。

| 条件 | 参考证据 | 本次 MiniCode 实测 | 判断 |
| --- | --- | --- | --- |
| 内容视口 | 原报告 home 为 847×600；General 自身没有重复测量 | 每张截图均为 847×600，原生 contentSize 也为 847×600 | PNG 与同会话 home 佐证参考尺寸；General 的直接 viewport 记录缺失 |
| DPR / PNG | 原 home DPR 2；General PNG 1694×1200 | 每张 DPR 2；PNG 1694×1200 | 像素画布尺寸相同 |
| Electron zoom | 未记录 | 1，zoomLevel 0 | 不能证明两侧相同 |
| CSS zoom | General 未记录；home header=36.8px 对应 token 46px，rail=41.6px 对应 52px，composer=32px 对应 40px | 已采 html/body、设置主容器与主要子节点 computed zoom 1、transform none；不是对所有祖先的完备审计 | 参考多处比值 0.8 强烈提示 CSS 缩放，但不能写成 General 已实测 zoom=0.8 |
| 字体 / 主题 | home 为系统字体、light；General 导航 computed 13px | zh-CN、light、系统字体；导航 computed 14px | 字号差异直接记录，视觉大小仍受参考缩放影响 |
| 保存状态 | 完整访问开、VS Code、语言自动检测 | 完整访问关、MiniCode、语言显式简中 | 状态来源不同，不作为默认值错误 |

主审进一步定位到现装主题模块通过 `electron:window-zoom` 将值写入 `--codex-window-zoom`，外层 shell 以该变量设置 CSS `zoom` 并反向补偿宽高。只测 html/body 的 computed zoom 不能排除中间祖先缩放。该消费者证据加强了 0.8 的解释，仍不补齐原 General 当时的变量取值。精确 bundle 路径、SHA 和提取片段见 [主审参考来源复核](../reference-provenance/REVIEW.md)。

**旧参考采集的用户状态隔离未证明。** 旧脚本只传 `--user-data-dir` 并继承进程环境；主审在现装 early-bootstrap 中查到应用会重新设置 userData，消费 `CODEX_ELECTRON_USER_DATA_PATH` 或默认 appData/Codex。不能凭旧命令行参数断言参考来自全新 profile。本轮不重跑它、不修改用户 Codex 偏好；原图只作为真实已保存状态下的视觉参考。旧报告的 `h1:null / rowDividers:[]` 来自 `x>260` 过滤（参考实际标题约 x=248），也不表示参考页面没有标题或分隔线。

## 实际运行与源码快照

运行链为项目 Electron → 当前 `desktop/main.js` → 独立 Python backend → 当前 Vite 前端；从个人资料菜单正常点击“设置”进入 General。Vite 在 frontend 工作目录启动，避免 Tailwind 相对路径改变样式。

- 首轮：15:43:32–15:43:42，HEAD `4421928fb217e25618f4fb1745fcebbb411fa8a8`。
- 扩展：15:48:10–15:48:37，同一 HEAD；分支 `codex/wave44-dec1-parity-fixes-20261204`。
- 工作区已有其他任务的产品 WIP。两轮分别对 `frontend/src.v2`、`desktop`、`backend` 内 4334 个跟踪文件记录起止 SHA：各轮内部均无变化，但两轮之间有 31 个文件被并行修改，主要涉及 workspace/editor/panels 和 App.tsx。**这不是一个干净 HEAD 的构建证明，也不是两轮完整源码完全一致。**
- 首轮聚合 SHA：`6d35fde350678b1b505b4987d439cf0b02860f900a6f269e5667ef8aec4ccd6c`；扩展聚合 SHA：`4d120ed6ddffe499c2c1b08934078d24bb22ed51c47fa6da20f0cc0f06a83247`。31 项逐文件差异见 `verification-summary.json.changedBetweenRuns`；设置消费者和样式本身未在两轮之间变化。

| 两轮相同的关键文件 | SHA-256 |
| --- | --- |
| SettingsCenter.tsx | `da9ba4e17a2ec833ead9b6a9ad0507861e27ed01eb73519aa75bd0a05b6b52e9` |
| SettingsCenter.css | `9c8af2bcdcebf6d52a2883e50d082591f4e58b8052e9677768a7bceca482fdc8` |
| GeneralTab.tsx | `aba71994b32000dfa620670f80c318d48e2b8d4f0d7a411d52bb62a33bddace1` |
| GeneralTab.css | `479742f1d0253ad620da840f2ad1b095e450b40f8f2632ad8ec73de7ac89d3e2` |
| styles/ui-polish.css | `0969cb39b7567ef8888d4759d6a4fdcfebbd7929289c1621c9c3d7565b3d7d4b` |
| shell/shell.css | `eab673d07ad6a484e89ecb97c8e1244a984a0eab1f95baa022c8934e8f974bd1` |

独立 profile 位于本输出目录随机 runtime 子目录。为固定语言和减少全局干扰，fixture 写入 `localeOverride=zh-CN`、关闭 Mini Quick Chat/其热键、关闭提问/完成通知，并把默认聊天目录设为该 runtime 下 tasks。`settings.json={}`，使用独立 managed/system/requirements 路径；模型地址指向本机无服务端口，未发送模型请求。Electron 进程使用 `--force-device-scale-factor=2` 和仅该进程的 light theme。这些是采集配置，不是产品默认值证据。

## 已确认的首屏几何

| 元素 | MiniCode 实测 CSS px | 参考 | 结论 |
| --- | --- | --- | --- |
| 全局 rail | x=0，width=44 | 原 home DOM width=41.6；General 图约同宽 | 存在尺度差异，受参考 CSS zoom 影响 |
| 设置 grid | x=44，width=803，列宽 `231px 572px` | General 右区从图中约 x=232 开始 | 参考位置仅为图像估计，不能直接据差值改 padding |
| 侧栏 aside | x=44，width=76.992；`max-width:min(33.333%,275px)` | 原图导航宽且文案完整 | **固定 231px 列内二次压为约三分之一，确认布局缺陷** |
| 搜索外框 / 输入 | width=60.992 / 12.992 | 原图输入区明显更宽 | 真实出现“搜”文字被截，属于侧栏压缩的结果 |
| 应用组导航 button | 布局 width=166，实际可见约 61；height=30；font=14px；icon=16×16 | 原 General 导航 h=24，font=13px；缺 icon DOM 测量 | 可见面积仅 36.7%，长标签被裁；尺寸差异需另核缩放 |
| 右区 main | x=275，width=572；scrollHeight=3386 | 原图右区 x≈232 | MiniCode 侧栏被压缩后，grid 占位仍是 231px，留出空白 |
| 常规 heading | x=309.375，y=40，font=24px，weight=400，line-height=30px | 原 report h1 selector 未命中 | 只记录 MiniCode 精确值，参考标题位置/字重不伪造 DOM 数据 |
| 描述 | x=309.375，y=74，font=14px，line-height=24px | 原图有同义描述 | 未作同缩放像素通过判定 |

此侧栏结果补足 [先前提交来源调查](../../cross-review-2026-12-06/frontend/REGRESSION_ORIGIN.md) 中“尚需实际像素确认”的部分。来源是 `SettingsCenter.css:71` 的百分比约束落在固定 grid 子元素上；本轮只加证据，未修改 CSS。

首屏右区实际显示权限组、默认权限/完整访问权限、常规组、项目外聊天文件夹、默认文件打开位置；应用语言行在 y=593.84 开始，仅行边缘进入视口，标题尚不可见。参考首屏可见语言和部分菜单栏行，不能忽略参考缩放与两侧保存状态导致的换行差异。

## 全页操作结果

滚轮位置依次为 `0,450,900,1350,1800,2250,2700,2786`，600px 高度形成覆盖重叠；最后到 `scrollTop+clientHeight=scrollHeight=3386`。所有 34 个 `.settings-row-title` 至少在一张滚动截图里完整可见，覆盖表见 INVENTORY。末尾以正常滚轮回到 0。

| 菜单 | 鼠标操作 | 键盘操作 | 值是否改变 |
| --- | --- | --- | --- |
| 默认文件打开位置 | 正常点击打开，Esc 关闭；7 项实见 | ArrowDown 打开到首项，再到 VS Code；Esc；Tab/Shift+Tab | 否 |
| 应用语言 | 正常打开，搜索框及 3 项实见；Esc | 搜索框持有焦点，ArrowDown 改变活动选项；Esc；Tab/Shift+Tab | 否 |
| 关闭窗口前确认 | 正常打开，3 项实见；Esc | 首项“从不”到“仅关闭快捷键”；Esc；Tab/Shift+Tab | 否 |
| 自动归档不活跃的聊天 | 正常打开，6 项实见；Esc | “从不”到“1 天”；Esc；Tab/Shift+Tab | 否 |
| 发送快捷键 | 正常打开，3 项实见；Esc | “按 Enter 键”到“⌘ + Enter 用于多行提示”；Esc；Tab/Shift+Tab | 否 |

全部点击均经过 Playwright 正常可操作性检查，没有 force。菜单 Escape 后焦点回到触发按钮；随后 Tab 到下一设置控件、Shift+Tab 返回。语言菜单是搜索 dialog，焦点保留在搜索输入中，不能把没有移动到 option button 当作键盘失败。完整 activeElement、弹层 option 状态和矩形均已保存。

页面状态快照（select value、aria-checked、input value）前后相等；独立 `desktop-preferences.json` 对象前后相等。没有切换权限、普通开关、分段按钮或修改热键。5 个菜单均成功展开关闭，0 次失败，页面 0 个未捕获异常。

8 次普通 hover 覆盖截断目录、5 个 select、排队/引导。记录了 title 属性并等待 1100ms 截图，但 DOM 没有 `[role=tooltip]`；Chromium/系统原生 title 浮层不保证被页面截图捕获。**只能确认 hover 输入和属性，不能宣称原生提示框绘制通过，也不能据此判缺陷。**

## 与源码核对的交接

扩展实图确认语言菜单只有“自动检测 / 简体中文 / English”；[响应速度图](details/03-page-04.png) 中是“标准 / 快速 / 弹性”（Standard/Fast/Flex）固定分段。对应现装 GeneralSettings 的 locale registry、service-tier gate/动态选项消费者，由同批 [General 源码对照](../../page-source-2026-12-06/settings-general/REPORT.md) 另行判定。本页面证据不把参考账户未显示某项直接判为缺陷。

## 明确未验证

- 参考 General 的当时 CSS zoom、设置页 viewport/DPR 的直接记录，以及旧参考 profile 的真实隔离状态。
- 参考 General 全页下半部和这 5 个菜单的相同状态截图；本次扩展部分只证明 MiniCode 实际 UI，未宣称与参考逐项一致。
- 设置值提交、跨重启持久化、所有 switch/分段点击、完整访问权限提示和授权链。
- 更改/重置目录、外部“了解更多”、许可证子页、检查/安装更新、系统启动项、全局热键录制/注册、唤起浮窗、实际区域截图、任务管理器、Trace、反馈归档、彩纸动作。
- Windows/WSL 分支、服务端 gate 后未出现在本 fixture 的可用推理强度等控件，以及所有 feature/account/provider 组合。
- 原生 tooltip 的最终绘制、非当前窗口尺寸和其他缩放。

上述未点操作保持“待点验”，不随截图覆盖或源码阅读记成已验证。

## 校验与清理

校验全部 30 张本轮 MiniCode PNG（首轮 2 张、扩展 28 张）的 SHA、PNG 1694×1200、实际 viewport 847×600、DPR 2；参考副本 hash 与原图一致。两轮各自源码 SHA 前后一致，无页面错误，独立实例关闭后无携带该 fixture 路径的残留进程，app PID 47023/48732 已不存在、backend 端口 55662/56253 已无监听，runtime 目录均已删除。未清理其他 agent 或用户文件/进程，未触碰已冻结 B01 证据。

参考 PNG SHA-256：`8583eba24c43175e1ae72c1297296478ab0d322a2514c35bae783ae658d0e10e`；参考 JSON：`a5159c05bccd6a98fe7c2624688cbb60cbc91ae602fb545da676778f32fa22ea`；参考脚本：`9494fe2c892db635585c219493d1f5f9bbb46874ea5e85a16ada8720a1f74934`。交付文件 SHA 见 `SHA256SUMS`；大体积原始 JSON 仅留本地，交付无损 gzip 与解压后 SHA，详见 [压缩与复跑](PACKING.md)。
