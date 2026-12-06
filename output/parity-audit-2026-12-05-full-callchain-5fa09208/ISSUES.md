# MiniCode 全量逐文件对齐复核：历史修复登记与持续验收

本表记录逐文件阅读及真实调用链对照确认的差距；待核对清单及方法见 [AUDIT_PLAN.md](AUDIT_PLAN.md)。此次工作不修改产品代码。未完成全量审计，不宣称覆盖完整。

初始 HEAD：`5fa092081aec7786d25860deb4340742090954b2`。工作树存在其他任务的未提交修改，具体问题以证据中记录的内容版本为准。

## 当前验收边界

2026-12-06 独立复核确认：原“103/103 已闭合”不能代表全量完成，也不能覆盖后续发现的残余分支和真实 UI 回归。下表的提交号保留为历史修复登记；原问题证据不自动成为修复验收证据。新增复核、误报纠正与真实截图见 [交叉复核记录](cross-review-2026-12-06/REVIEW.md)。产品代码仍只读，其他审计者正在写入的分域记录单独保留。

先前在 `f75d7ad5` 实测的设置侧栏压缩、顶栏点击遮挡也存在于当时 `desktop-updates=e9a3a17e` 的同一源码树。版本来源与具体引入提交见 [回归来源调查](cross-review-2026-12-06/REGRESSION_ORIGIN.md)。2026-12-06 B02 在当前未提交工作树复测，设置侧栏已恢复231px、搜索167px；这项结果不证明已合入集成分支，顶栏也不能随之自动核销。

2026-12-06 B01继续核查确认3个新P2根因（普通通知设置被Dot降级绕过、记忆批次被已完成项占位、远程进程在途读写未随连接恢复继续），以及旧 `W9FDR-16` 回执字段、`CFG-01` 查询字段两个子场景重开证据。具体状态及验证边界见 [B01批次复核](continuation-2026-12-06-b01/REVIEW.md)，本批没有修复产品，也未核销这些问题。

2026-12-06 B02接续旧聊天遗留清单、General源码报告与真实交互，确认4个新P2（General默认速度/应用语言、侧栏查看器入口、工具批次关闭）及旧Web查看器保存反馈子项续证。详 [B02复核](continuation-2026-12-06-b02/REVIEW.md)。34个常规标题、5菜单及4项设置保存/重启有实际UI证据；122条页面入口/组件/状态和36条harness仍是待验索引，4921项全范围未完成。

## 历史确认问题及修复登记

下表历史累计 103 处差距：32 项旧账本遗漏、3 项已登记功能漏掉的子场景、68 项旧 issue 的部分验收范围补充。后 71 项不应再与旧条目相加，冒充 103 个净新增功能；同一个旧 issue 的不同根因分开验收。历史优先级为 6 P1、94 P2、3 P3。这是历史发现数，不是当前未处理数或全量验收通过数；本轮没有重新证明所有历史修复分支，具体结论以最新分支复核证据为准。

| ID | 优先级 | 问题 | 证据报告 | 关联旧 issue | 状态 |
| --- | --- | --- | --- | --- | --- |
| AUDIT261205-SVC-001 | P1 | LaTeX 编译直接运行宿主进程，可读取所传工作区外的文件 | [后端服务](backend-services/ISSUES.md) | W6BE2-02：文件系统执行边界部分重开 | ✅ 已闭合（`be9c40b1`）；原证据：真实编译受控复现；参考沙箱为源码核对 |
| AUDIT261205-FE-004 | P1 | 既有 XLSX/PPTX 未导入；Save 只清 dirty，关闭销毁会话后编辑丢失 | [前端](frontend/ISSUES.md) | W11SET-03：既有文件读写与持久化部分重开 | ✅ 已闭合（`bb0a441b`）；原证据：两端实际消费者源码确认 |
| AUDIT261205-CORE-001 | P2 | 动态工具图文顺序重排、模型音频缺失、完成通知丢媒体 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；与 PROTO-01/W11RPC-05 注册链区分 | ✅ 已闭合（`a0f9384c`）；原证据：源码确认，未动态复现 |
| AUDIT261205-CORE-002 | P2 | 动态工具、exec_command 与写入型 write_stdin 被强制串行，Code Mode 并行调用也受执行门阻挡 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；同根因覆盖规范命令 | ✅ 已闭合（`a0f9384c`）；原证据：源码确认，规范命令分类辅助函数已探测 |
| AUDIT261205-CORE-003 | P2 | 动态工具漏标第三方，严格 Code Mode Only 的延期和命名空间路由错误 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏 | ✅ 已闭合（`a0f9384c`）；原证据：源码确认，未动态复现 |
| AUDIT261205-CORE-004 | P2 | canonical 动态命名空间 description 入站后被丢弃，模型收到空说明 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；不同于 W5EX-14 搜索渲染 | ✅ 已闭合（`a0f9384c`）；原证据：源码确认，未动态复现 |
| AUDIT261205-CORE-005 | P2 | 动态工具执行身份正确，但开始/完成/历史项使用拼接名称和业务 namespace | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；影响依赖规范身份的桌面呈现 | ✅ 已闭合（`a0f9384c`）；原证据：源码确认，未动态复现 |
| AUDIT261205-FE-001 | P2 | LaTeX PDF 缺少基于 source map 的源文件行号跳转 | [前端](frontend/ISSUES.md) | 原账本遗漏 | ✅ 已闭合（`bb0a441b`）；原证据：源码确认，未动态复现 |
| AUDIT261205-FE-002 | P2 | PDF 批注缺少点位、矩形区域、裁切截图上下文 | [前端](frontend/ISSUES.md) | W10UX-02：补充非文字子场景 | ✅ 已闭合（`bb0a441b`）；原证据：源码确认，未动态复现 |
| AUDIT261205-FE-003 | P2 | PDF 搜索未接入文本层，无法跨页定位及高亮命中 | [前端](frontend/ISSUES.md) | 原账本遗漏 | ✅ 已闭合（`bb0a441b`）；原证据：源码确认，未动态复现 |
| AUDIT261205-DESK-001 | P2 | 浏览器缺少保留标签的闲置 renderer 挂起、快照和完整导航栈恢复 | [桌面](desktop/ISSUES.md) | 原账本遗漏；不同于 live 跨窗迁移 | ✅ 已闭合（`5107a31b, 90a5a359`）；原证据：源码确认，未动态复现 |
| AUDIT261205-DESK-002 | P2 | 正式 requirements 浏览器导入禁用键被忽略 | [桌面](desktop/ISSUES.md) | BROWSER-02：托管策略键消费部分重开 | ✅ 已闭合（`5107a31b`）；原证据：生产策略函数 + 内存 fixture 复现 |
| AUDIT261205-DESK-003 | P2 | 链接“在新窗口打开”创建未登记窗口，主导航被共享 session 守卫取消 | [桌面](desktop/ISSUES.md) | W10DW3-07：新窗口链路部分重开 | ✅ 已闭合（`5107a31b`）；原证据：生产请求守卫函数复现；未跑 Electron UI |
| AUDIT261205-SVC-002 | P2 | 编辑器 TeX Live 编译仍为单次运行，反复点击也无法解析交叉引用 | [后端服务](backend-services/ISSUES.md) | W10APP-07：既有编译入口、多 pass 部分重开 | ✅ 已闭合（`be9c40b1`）；原证据：当前函数与参考命令 builder + 真实编译器复现 |
| AUDIT261205-SVC-003 | P2 | fsmonitor 探针提前把待测配置覆盖为 false，内置加速始终关闭 | [后端服务](backend-services/ISSUES.md) | UNCOV-07 / W10B3G-06：内置 daemon 保留部分重开 | ✅ 已闭合（`be9c40b1`）；原证据：生产同步/异步函数 + 真实 Git 仓库复现 |
| AUDIT261205-FE-005 | P2 | 工作簿固定显示 A1:J20，超出范围数据不可达，缺少单元格键盘导航 | [前端](frontend/ISSUES.md) | W11SET-03：网格/交互子项重开 | ✅ 已闭合（`bb0a441b`）；原证据：两端实际渲染/事件消费者源码确认 |
| AUDIT261205-FE-006 | P2 | 富编辑器 CSV/TSV 导入丢分隔符、多行字段，静默截断到 200×40 | [前端](frontend/ISSUES.md) | W11SET-03：文本格式导入子项重开 | ✅ 已闭合（`bb0a441b`）；原证据：两端实际 parser/导入消费者源码确认 |
| AUDIT261204-HOOKS-01（cwd） | P2 | shell 调用者剥离 cwd/workdir，Hook stdin 使用错误的工作区根目录 | [后端核心](backend-core/ISSUES.md) | HOOKS-01：只重开 tool_cwd 子项 | ✅ 已闭合（`a0f9384c`）；原证据：生产辅助函数探针；未启动真实 hook |
| AUDIT261205-FE-007 | P2 | 放映窗口把完整幻灯片变为纵向文本，图片、图表、形状与版式丢失 | [前端](frontend/ISSUES.md) | W11SET-03：放映渲染子项重开 | ✅ 已闭合（`bb0a441b, 1826e0a9`）；原证据：两端实际放映 stage / worker 源码确认 |
| AUDIT261205-DESK-004 | P2 | macOS 最后主窗口关闭时销毁 renderer、PTY 与浏览器资源，缺少隐藏再唤回 | [桌面](desktop/ISSUES.md) | 原账本遗漏 | ✅ 已闭合（`5107a31b, 3ce822de`）；原证据：两端实际 close handler 内存 fixture 对照；未跑 Electron UI |
| AUDIT261204-W10HRS-02（exec_command） | P2 | 沙箱拒绝重试的两处名称门控只认 run_command，规范 exec_command 无法同调用重试 | [后端核心](backend-core/ISSUES.md) | W10HRS-02：仅规范命令重试子项重开 | ✅ 已闭合（`a0f9384c`）；原证据：两端真实编排入口源码确认；未模拟 OS 拒绝 |
| AUDIT261204-W10HRS-03（exec_command） | P2 | 规范 exec_command 无核心审批缓存键，acceptForSession 不保存或复用 | [后端核心](backend-core/ISSUES.md) | W10HRS-03：仅 AppServer 规范命令缓存子项重开 | ✅ 已闭合（`a0f9384c`）；原证据：两端审批缓存读写源码确认 |
| AUDIT261205-FE-008 | P2 | TS/JS 语义导航使用同名文本搜索，导入别名、类型定义和实现定位错误 | [前端](frontend/ISSUES.md) | W11UI-23：语义查询来源重开 | ✅ 已闭合（`e6e35a01`）；原证据：两端 UI → 服务 → 查询消费者源码确认 |
| AUDIT261205-FE-009 | P2 | 迟到的代码导航结果可重开已关闭面板、覆盖新查询或触发旧文件跳转 | [前端](frontend/ISSUES.md) | W11UI-23：异步请求失效子项重开 | ✅ 已闭合（`e6e35a01`）；原证据：两端请求标识与 close 消费者源码确认 |
| AUDIT261204-W11RPC-12（环境继承） | P2 | 配置环境与活动环境共用快照，新子代理无法继承回合中更新的线程配置 | [后端核心](backend-core/ISSUES.md) | W11RPC-12：仅 SubagentThreadEnvironments 子项重开 | ✅ 已闭合（`a0f9384c`）；原证据：settings/update → owner → spawn 与参考双存储源码确认 |
| AUDIT261205-FE-010 | P2 | 跨文件引用不读取真实代码，并把外部定义/写入/调用归为 Read | [前端](frontend/ISSUES.md) | W11UI-23：跨文件结果预览/类别子项重开 | ✅ 已闭合（`e6e35a01`）；原证据：两端真实查询结果消费者源码确认 |
| AUDIT261205-FE-011 | P2 | 独立 Changes 刷新后，未变化文件的已查看进度丢失 | [前端](frontend/ISSUES.md) | W6FE1-11：持久状态作用域子项重开 | ✅ 已闭合（`14611bba`）；原证据：参考revision与当前refresh scope调用链确认 |
| AUDIT261205-FE-012 | P2 | review深链把左/右栏误当暂存过滤，PR比较身份及行定位断链 | [前端](frontend/ISSUES.md) | W10SF2-04 / W10SELF-10：实际定位子项重开 | ✅ 已闭合（`14611bba`）；原证据：两端PR snapshot、比较、DOM定位消费者确认 |
| AUDIT261205-DESK-005 | P2 | worktree setup环境增量未进入桌面PTY，终端仍用旧PATH/虚拟环境 | [桌面](desktop/ISSUES.md) | 原账本遗漏；setup捕获已实现，消费断链 | ✅ 已闭合（`90a5a359`）；原证据：两端生产方法内存fixture复现；未启动shell |
| AUDIT261205-DESK-006 | P2 | 自动重连每次清空计数，始终按初始间隔重试且次数上限失效 | [桌面](desktop/ISSUES.md) | REMOTE-01：普通网络失败退避/上限子项重开 | ✅ 已闭合（`5107a31b`）；原证据：生产模块与内存timer/transport复现 |
| AUDIT261205-DESK-007 | P2 | MCP“清除所有应用数据”漏掉重启后尚未重开的持久分区 | [桌面](desktop/ISSUES.md) | 原账本遗漏 | ✅ 已闭合（`90a5a359`）；原证据：两次生产服务实例配内存session复现 |
| AUDIT261205-CORE-006 | P2 | write_stdin没有消费游标，后续轮询反复返回历史输出 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；区别于UI输出去重 | ✅ 已闭合（`a0f9384c`）；原证据：生产helper/manager内存复现；未启动进程 |
| AUDIT261204-TOOLS-10（shell拦截） | P2 | shell包装的apply_patch在冻结请求缺失字段处抛异常，未进入补丁执行 | [后端核心](backend-core/ISSUES.md) | TOOLS-10：shell拦截可用性子项重开 | ✅ 已闭合（`43a0ba69`）；原证据：两个生产execute入口配禁止写入桩复现 |
| HARNESS-RETAIN-CLIENT-TOOL-OUTPUTS | P2 | retain工具输出的来源标记未进入压缩选择，合法无callId输出被历史修复删除 | [后端核心](backend-core/ISSUES.md) | 同旧ID：真实入口/规范化子项重开 | ✅ 已闭合（`43a0ba69`）；原证据：生产validator/helper及SDK投影；RPC载体为内存构造 |
| HARNESS-RETAIN-CLIENT-DEVELOPER-MESSAGES | P2 | 注入developer消息标记写错位置，导出/恢复也丢失来源标记 | [后端核心](backend-core/ISSUES.md) | 同旧ID：注入/持久化子项重开 | ✅ 已闭合（`43a0ba69`）；原证据：生产conversion与snapshot内存往返复现 |
| AUDIT261205-CORE-007 | P2 | 前置压缩丢掉尚未常规采样的子代理原始通知，随后仍按已交付确认 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；不同于W5AG1-01失败时误ACK | ✅ 已闭合（`43a0ba69`）；原证据：生产压缩链+MockTransport；未跑真实推理/outbox |
| AUDIT261205-SVC-004 | P2 | 归档只读预览中上传附件文本和原始文件被后端直接404拒绝 | [后端服务](backend-services/ISSUES.md) | UI13-03：既有附件读取子项重开 | ✅ 已闭合（`be9c40b1`）；原证据：生产preview/native函数同owner内存对照复现 |
| AUDIT261205-FE-013 | P2 | Changes“全部文件”只读取根目录，未变更的嵌套文件无法浏览 | [前端](frontend/ISSUES.md) | W8FE1-21：实际目录读取子项重开 | ✅ 已闭合（`14611bba`）；原证据：两端按层目录协议与树展开消费者源码确认 |
| AUDIT261205-DESK-008 | P2 | XLSX/PPTX导出仅保留基础值/文字，丢失样式、图片、图表和布局 | [桌面](desktop/ISSUES.md) | W11SET-03：Office导出保真子项重开 | ✅ 已闭合（`5107a31b`）；原证据：生产serializer内存XML捕获；参考完整proto导出链 |
| AUDIT261204-W8RS1-14（回合末压缩） | P2 | 回合末压缩阈值已计算却没有执行消费者，最终回答后不按配置压缩 | [后端核心](backend-core/ISSUES.md) | W8RS1-14：运行时阈值子项重开；W6BE1-06互参不双计 | ✅ 已闭合（`43a0ba69`）；原证据：真实配置/状态/settlement/admission内存探针 |
| AUDIT261205-SVC-005 | P2 | 历史搜索直接使用小写字符串的 Python 索引，非 BMP/大小写扩展字符使命中范围偏移 | [后端服务](backend-services/ISSUES.md) | BE-THREAD-SEARCH-OCCURRENCES：Unicode/UTF-16 范围子项重开 | ✅ 已闭合（`ed6f59cf`）；原证据：生产 REST 服务与 AppServer handler 内存探针；当前 UI 未消费该 range |
| AUDIT261205-SVC-006 | P3 | 搜索游标未绑定查询，误用上一关键词的游标会跳过新查询前面的命中 | [后端服务](backend-services/ISSUES.md) | BE-THREAD-SEARCH-OCCURRENCES：游标查询身份子项重开 | ✅ 已闭合（`ed6f59cf`）；原证据：两个生产入口内存探针；须调用方复用旧 cursor 触发 |
| AUDIT261205-SVC-007 | P2 | 历史搜索查原始 Markdown，跨格式可见词组漏查、隐藏链接地址误命中 | [后端服务](backend-services/ISSUES.md) | BE-THREAD-SEARCH-OCCURRENCES：可见正文投影子项重开 | ✅ 已闭合（`ed6f59cf`）；原证据：真实转换/查询链内存探针；参考 Markdown 可见投影 |
| AUDIT261205-FE-014 | P2 | 普通 PDF 的缩略图静默止于第 120 页，后续页面无法从缩略图栏导航 | [前端](frontend/ISSUES.md) | W10APP-14：长 PDF 缩略图子项重开 | ✅ 已闭合（`bb0a441b`）；原证据：两端真实页数与缩略图消费者源码确认 |
| AUDIT261205-FE-015 | P2 | 历史搜索仅前 8 条可点击，上下项、Enter 和主计数未包含已返回历史命中 | [前端](frontend/ISSUES.md) | FE8-05：历史结果导航子项重开 | ✅ 已闭合（`0cd5897f`）；原证据：两端搜索结果合并、水合、导航消费者源码确认 |
| AUDIT261205-CORE-008 | P2 | 特定 Responses content_filter incomplete 直接失败，缺少参考的安全指导与有界继续机制 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；不同于网页来源隔离恢复 | ✅ 已闭合（`564c4718`）；原证据：实际 SSE adapter + 策略/恢复 helper；无害本地 MockTransport |
| AUDIT261205-CORE-009 | P2 | 两条已完成的无 phase 消息被合并成第一条，公开消息身份及最终答案选择错误 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；不同于 W5AG2-07 工具/commentary 子项 | ✅ 已闭合（`564c4718`）；原证据：实际 SSE 与生产文本/答案投影；显式 phase 正控通过 |
| AUDIT261205-DESK-009 | P2 | 删除的远程会话未从桌面 SQLite 缓存移除，下次冷启动再次出现在侧栏 | [桌面](desktop/ISSUES.md) | 原账本遗漏；仅陈旧缓存，不是后端内容恢复 | ✅ 已闭合（`90a5a359`）；原证据：真实 TS/SQLite 内存探针及参考删除通知方法对照 |
| AUDIT261205-DESK-010 | P2 | Windows 更新备份遇到 EFS 错误时，日志回调引用未声明变量，流式回退未开始就失败 | [桌面](desktop/ISSUES.md) | W8DT1-13：EFS 回退实际消费者子项重开 | ✅ 已闭合（`5107a31b`）；原证据：完整生产模块内存探针及原版 helper 正控；未安装更新 |
| AUDIT261205-FE-019 | P1 | GitLab MR 显示为可操作模拟详情，写请求却发往当前工作区的 GitHub 同编号 PR | [前端](frontend/ISSUES.md) | W8FE1-01 / W11SET-02：provider与远程目标身份子项重开 | ✅ 已闭合（`30da8d7f`）；原证据：实际navigation/protocol与原样handler片段内存请求捕获；无远程写入 |
| AUDIT261205-CORE-010 | P2 | 容量错误类型与 Retry-After 来源门控错误，无有效服务端重试许可仍重试 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；保留普通busy无header不重试正控 | ✅ 已闭合（`564c4718`）；原证据：实际 SSE adapter、分类及生产重试owner内存探针 |
| AUDIT261205-CORE-011 | P2 | final 后因 Stop Hook 或 end_turn=false 继续采样时未重开邮件队列，协作消息延后 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；不同于失败ACK或压缩过滤 | ✅ 已闭合（`43a0ba69`）；原证据：生产observer/queue/continuation/injector组合探针 |
| AUDIT261205-CORE-012 | P2 | 继续采样的原生 Responses message 被快照白名单删除，恢复后退化为普通助手文本 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；不同于客户端history导入格式或公开消息合并 | ✅ 已闭合（`564c4718`）；原证据：实际SSE、继续策略、内存JSON快照往返与模型输入投影 |
| AUDIT261205-SVC-008 | P2 | thread/list未消费规范来源、关系、附属及state-only参数，相应校验也缺失 | [后端服务](backend-services/ISSUES.md) | H-APP-THREAD-LIST-QUERY-FILTERS：规范参数消费子项重开 | ✅ 已闭合（`ed6f59cf`）；原证据：真实handler/serializer内存探针；repair边界截停 |
| AUDIT261205-SVC-009 | P2 | thread/list只搜索非空标题，已命名会话的预览关键词漏查 | [后端服务](backend-services/ISSUES.md) | 同旧query filters：state DB联合搜索谓词子项重开 | ✅ 已闭合（`ed6f59cf`）；原证据：useStateDbOnly=true生产handler探针；参考真实OR查询 |
| AUDIT261205-FE-016 | P2 | Spotlight与命令面板未接已有跨Host搜索Worker，搜索仅限当前后端 | [前端](frontend/ISSUES.md) | WORKER-01 / W8DT1-06：真实前端消费者续证 | ✅ 已闭合（`0cd5897f`）；原证据：两端实际搜索、合并及Host导航源码确认 |
| AUDIT261205-FE-017 | P2 | Spotlight聊天最多显示30条，已有分页、错误及重试状态未接入界面 | [前端](frontend/ISSUES.md) | W8FE1-04：Spotlight结果状态子项重开 | ✅ 已闭合（`0cd5897f`）；原证据：两端UI及hook消费者源码确认；CommandPalette分页不在此缺口 |
| AUDIT261205-FE-018 | P2 | 远程PR评论编辑、删除、回复只更新页面内存，重新读取后失效 | [前端](frontend/ISSUES.md) | W11SET-02：远程评论mutation子项重开 | ✅ 已闭合（`30da8d7f`）；原证据：两端实际事件处理与远程mutation消费者源码确认 |
| AUDIT261205-DESK-011 | P2 | 模板choose工具直接由模型选定，缺用户预览选择、取消及上传往返 | [桌面](desktop/ISSUES.md) | W11SET-03：模板选择交互子项重开 | ✅ 已闭合（`90a5a359`）；原证据：两端完整picker模块内存探针；原版feature启用local场景 |
| AUDIT261205-FE-020 | P2 | 普通PR审批丢弃请求中的Head SHA，未将审批绑定到用户审阅的版本 | [前端](frontend/ISSUES.md) | W11SET-02：审查提交版本保护子项重开 | ✅ 已闭合（`30da8d7f`）；原证据：生产提交函数命令捕获；参考worker真实Head校验及commit_id |
| AUDIT261205-FE-021 | P2 | 带文件标签的批量评论没有line，提交后退化为无文件位置的总结正文 | [前端](frontend/ISSUES.md) | W11SET-02：批量行内评论子项重开 | ✅ 已闭合（`30da8d7f`）；原证据：实际UI草稿字段及生产提交构造；带line正控保留位置 |
| AUDIT261205-DESK-012 | P2 | 插件创建校验误放不支持的Agent Plugins格式，也误拒合法可选字段 | [桌面](desktop/ISSUES.md) | SKL-04：plugin-creator校验脚本子项重开 | ✅ 已闭合（`90a5a359`）；原证据：完整helper/layout/resolver内存FS探针；参考Rust实际reader |
| AUDIT261205-CORE-013 | P2 | 当前迭代技能快照已刷新，显式激活仍读取runtime保存的旧manager | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；不同于目录增量或结构化skill输入 | ✅ 已闭合（`43a0ba69`）；原证据：生产prepare/snapshot/激活消费者内存探针；启用与禁用双向正控 |
| AUDIT261205-CORE-014 | P2 | Code Mode脚本尚未完成即发布store写入，取消后共享值仍残留 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；不同于工具外部副作用或terminate输出状态 | ✅ 已闭合（`43a0ba69`）；原证据：真实V8与生产runtime/store；worker传输为同进程替身 |
| AUDIT261204-W5AG2-03（无效引用） | P2 | 完整记忆引用隐藏标签的body无法解析时，控制语法仍进入公开正文 | [后端核心](backend-core/ISSUES.md) | W5AG2-03：仅引用可见性与解析解耦子项续证 | ✅ 已闭合（`43a0ba69`）；原证据：生产净化/投影/完成提交探针；有效引用正控保留 |
| AUDIT261205-FE-022 | P2 | 已提示成功添加的待提交PR评论仅存组件内存，切换或关闭即丢失 | [前端](frontend/ISSUES.md) | W11SET-02：pending review持久化子项重开 | ✅ 已闭合（`30da8d7f`）；原证据：两端实际添加、卸载及远程pending消费者源码确认 |
| AUDIT261205-FE-023 | P2 | 关联审查聊天与CI Fix只写本地列表和主输入草稿，未提交真实对话 | [前端](frontend/ISSUES.md) | W8FE1-01 / W11SET-02：关联对话执行子项重开 | ✅ 已闭合（`30da8d7f`）；原证据：两端关联thread及实际提交消费者源码确认 |
| AUDIT261205-FE-024 | P2 | 侧聊菜单命令迟到的成功回执清空用户后来输入的新草稿 | [前端](frontend/ISSUES.md) | FE8-02：菜单提交输入所有权子项重开 | ✅ 已闭合（`9c4ab4af`）；原证据：原样handler与原版action调度器内存探针；普通发送正控 |
| AUDIT261205-DESK-013 | P1 | Python execpolicy回退只看复合命令首段，忽略后段禁令并可解除整段沙箱 | [桌面](desktop/ISSUES.md) | NAT-03：缺原生引擎回退语义子项重开 | ✅ 已闭合（`5107a31b`）；原证据：生产freeze至foreground内存捕获；无shell执行，参考Rust源码 |
| AUDIT261205-SVC-010 | P2 | Python与JS数值JSON序列化不同，使可视化状态预算误拒或误放 | [后端服务](backend-services/ISSUES.md) | 原账本遗漏；不同于损坏JSON自愈 | ✅ 已闭合（`2711f706`）；原证据：真实保存入口与现装原版模块内存对照；整数正控 |
| AUDIT261205-FE-025 | P2 | 恢复的粘贴附件异步展开时，切换会话或移除附件后仍把旧文本插入当前草稿 | [前端](frontend/ISSUES.md) | W10UX-07：展开异步所有者及移除子项重开 | ✅ 已闭合（`9c4ab4af`）；原证据：实际callback与现装原版守卫内存对照；未挂React |
| AUDIT261205-CORE-015 | P3 | 命令折叠标题只取basename，src/build/dist/node_modules等路径标签失去有效父目录 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；完整展开命令不受影响 | ✅ 已闭合（`51713845`）；原证据：生产parser及实际两端显示消费者，7个受控用例通过 |
| AUDIT261205-SVC-011 | P2 | 可视化内置方案轮播发送variants，宿主按平面批注解析，选择未保存为交互上下文 | [后端服务](backend-services/ISSUES.md) | W11UI-05：补充方案选择子场景；旧摘要条未覆盖 | ✅ 已闭合（`2711f706`）；原证据：真实producer/host/controller及原版reducer/effect内存探针 |
| AUDIT261205-DESK-014 | P2 | WebMCP按frame截断后合并，缺页面总限额及注册反复变化后的停用 | [桌面](desktop/ISSUES.md) | BROWSER-03：页面配额状态机子项重开 | ✅ 已闭合（`5107a31b`）；原证据：完整本地manager/helper和原版实际限额consumer内存对照 |
| AUDIT261205-FE-026 | P2 | 同会话展开粘贴附件重建编辑器状态，清空Undo历史并将光标移至全文末尾 | [前端](frontend/ISSUES.md) | W10UX-07：实际编辑历史与选区消费子项重开 | ✅ 已闭合（`9c4ab4af`）；原证据：两端原样方法与相同ProseMirror历史对照；纯文本分支 |
| AUDIT261205-SVC-012 | P2 | active目标仍保留时，WS对话Plan回合扣目标token预算并可被限额截停 | [后端服务](backend-services/ISSUES.md) | 原账本遗漏；AppServer已有门控，不整体重开GOAL-01 | ✅ 已闭合（`2711f706`）；原证据：真实WS设置捕获、模式投影和计费，模型用量为合成fixture |
| AUDIT261205-DESK-015 | P2 | 压缩历史开关只读写桌面JSON，未联动实际features配置 | [桌面](desktop/ISSUES.md) | 原账本遗漏；旧W7DT-02即时调度修复仍有效 | ✅ 已闭合（`90a5a359`）；原证据：两端完整配置/维护消费者及真实UI mutation内存探针 |
| AUDIT261204-LLM-01（取消复用） | P2 | WebSocket收到取消ACK即复用，旧完成文本与用量进入下一请求 | [后端核心](backend-core/ISSUES.md) | LLM-01：取消排空与response身份子项重开 | ✅ 已闭合（`564c4718`）；原证据：真实本地TCP WebSocket、生产取消waiter及OpenAIAdapter复现 |
| AUDIT261205-FE-027 | P2 | 引用列表在异步准备后才取值，发送回执又清空后来新加的引用 | [前端](frontend/ISSUES.md) | W10APP-03：提交快照和引用所有权子项重开 | ✅ 已闭合（`9c4ab4af`）；原证据：实际发送callback和原版捕获/getter/ms内存探针 |
| AUDIT261205-SVC-013 | P2 | 普通发送未读取已保存可视化状态，只有队列派发会补读 | [后端服务](backend-services/ISSUES.md) | 原账本遗漏；与SVC011从未保存variants区分 | ✅ 已闭合（`2711f706`）；原证据：真实sendChatMessage、WS闭包/注入helper和原版producer/消费块 |
| AUDIT261205-FE-028 | P2 | 官方账号推理强度修改被拒后仍显示新档位，与实际设置不符 | [前端](frontend/ISSUES.md) | 原账本遗漏；比较共有的模型设置失败显示语义 | ✅ 已闭合（`0cd5897f`）；原证据：两端原样mutation与显示消费者，HTTP/atom为内存fixture |
| AUDIT261205-CORE-016 | P2 | Guardian timeout_ms未进入真实审查截止，指定小预算和0均仍使用90秒 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；独立于旧W8RS1-16列举的6键 | ✅ 已闭合（`ed6f59cf`）；原证据：实际service/pool/reviewer QueryEngine，延迟LLM及父deadline对照 |
| AUDIT261204-W8RS1-16（熔断模式） | P2 | 默认Guardian熔断也写strict结构错误，并触发父代理错误通知 | [后端核心](backend-core/ISSUES.md) | W8RS1-16：circuit_break_action实际消费者子项重开 | ✅ 已闭合（`ed6f59cf`）；原证据：真实V2子代理至terminal/outbox，deny回答为fixture |
| AUDIT261204-W10APP-02（UTF-8预算） | P3 | 发送者证据900字节预算按字符计算，中文/emoji超预算仍完整传入 | [后端核心](backend-core/ISSUES.md) | W10APP-02：仅字节预算子项，来源认证修复不重开 | ✅ 已闭合（`ed6f59cf`）；原证据：真实capture/retained/service至reviewer模型输入，Rust源码对照 |
| AUDIT261205-DESK-016 | P2 | 语音停止WS回退误读真实回执，成功和拒绝都报等待超时 | [桌面](desktop/ISSUES.md) | W10DW3-02 / DTX-08：回退回执消费子项重开 | ✅ 已闭合（`90a5a359`）；原证据：实际后端producer/serializer和完整桌面模块内存复现 |
| AUDIT261205-FE-029 | P2 | 排队消息移到侧聊后丢失所选代码与Diff评论上下文 | [前端](frontend/ISSUES.md) | W10FW3-06：完整上下文转移子项重开 | ✅ 已闭合（`9c4ab4af`）；原证据：两端原样转移回调，本地实际侧聊提交与附件保留正控 |
| AUDIT261205-FE-030 | P2 | 非空草稿按ArrowUp被替换为旧消息，缺少历史召回入口门控 | [前端](frontend/ISSUES.md) | 原账本遗漏；草稿可用ArrowDown恢复，不声称永久丢失 | ✅ 已闭合（`9c4ab4af`）；原证据：两端实际键盘/历史回调及原版光标末尾方法内存对照 |
| AUDIT261204-W4LM-07（PAC分支） | P2 | PAC只提取首个代理字面量，未按目标URL执行脚本分流 | [后端核心](backend-core/ISSUES.md) | W4LM-07：PAC目标URL执行子项重开 | ✅ 已闭合（`51713845`）；原证据：实际client/文件/parser/cache与本地TCP四例；参考原生API为源码 |
| AUDIT261204-W8RS1-03（GCP凭据文件） | P2 | 已选credential_file没有传给真实认证命令，仍用环境或默认凭据 | [后端核心](backend-core/ISSUES.md) | W8RS1-03：配置到推理认证消费者子项重开 | ✅ 已闭合（`51713845`）；原证据：生产配置/runtime/factory/子进程与主辅HTTP请求；合成凭据 |
| AUDIT261205-SVC-014 | P1 | create_thread和send_message_to_thread只写历史，返回成功却未提交回合 | [后端服务](backend-services/ISSUES.md) | W10APP-01：实际回合执行子项重开 | ✅ 已闭合（`be9c40b1`）；原证据：真实HTTP/MCP入口与隔离仓储，原版真实准备函数到协调器边界 |
| AUDIT261205-DESK-017 | P1 | 有限时间清理按近期访问origin整站删除，旧非Cookie数据和缓存也在范围内 | [桌面](desktop/ISSUES.md) | W5FE2-01 / W10DW2-04：非Cookie存储时间语义子项重开 | ✅ 已闭合（`90a5a359`）；原证据：两端生产方法参数探针；原生删除影响为API合同/源码推导 |
| AUDIT261205-FE-031 | P2 | 音色试听只播放0.2秒三角波提示音，未播放所选语音样本 | [前端](frontend/ISSUES.md) | W11UI-29：真实试听内容子项重开 | ✅ 已闭合（`0cd5897f`）；原证据：两端实际选择/播放回调与catalog selector；未播放真实音频 |
| AUDIT261204-W11RPC-11（目录归属） | P2 | 自定义模型目录进程全局残留，影响未配置工作区，删除配置后仍生效 | [后端核心](backend-core/ISSUES.md) | W11RPC-11：仅model_catalog_json所有者与移除子项重开 | ✅ 已闭合（`51713845`）；原证据：真实配置到预算/runtime/factory/draft五消费者，六场景 |
| AUDIT261205-DESK-018 | P2 | 书签编辑和JSON导入显示成功，桌面同步后恢复旧值或丢失新增 | [桌面](desktop/ISSUES.md) | W8FE1-14：管理页持久化子项重开 | ✅ 已闭合（`5107a31b, 90a5a359`）；原证据：完整store/helper和真实UI回调内存执行，新增/删除正控 |
| AUDIT261205-FE-032 | P2 | 钩子审查切工作区仍显示旧项目，旧审批回执可短时覆盖当前待审提示 | [前端](frontend/ISSUES.md) | W11UI-10：工作区生命周期子项重开 | ✅ 已闭合（`9c4ab4af`）；原证据：完整Banner内存时序、原版owner key；后端拒错key且0写入 |
| AUDIT261205-CORE-017 | P2 | Terra请求能力目录遗漏，所选verbosity和priority未进入真实请求 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；SKL-06基础目录修复正控仍有效 | ✅ 已闭合（`51713845`）；原证据：三模型主/侧六次真实loopback HTTP，参考请求构建消费确认 |
| AUDIT261205-SVC-015 | P2 | wait_threads不读实时运行/审批状态，进度却唤醒，省略超时变成立即返回 | [后端服务](backend-services/ISSUES.md) | W10APP-01：实际等待语义子项重开 | ✅ 已闭合（`be9c40b1`）；原证据：真实注册运行/审批future/partial提交与HTTP入口；原版完整等待类内存对照 |
| AUDIT261205-FE-033 | P2 | /memories忽略当前会话权威值，发送失败或被拒后仍显示已修改 | [前端](frontend/ISSUES.md) | W11UI-14：当前会话值与失败结算子项重开 | ✅ 已闭合（`9c4ab4af`）；原证据：真实卡片/发送/后端拒绝消费者与原版模块内存对照 |
| AUDIT261205-SVC-016 | P2 | handoff_thread仅预检，不执行交接或follow-up，规范状态查询不通 | [后端服务](backend-services/ISSUES.md) | W10APP-01：实际交接执行与状态子项重开 | ✅ 已闭合（`be9c40b1`）；原证据：隔离Git/仓储的HTTP及MCP入口；原版完整编排至外部依赖fixture |
| AUDIT261205-DESK-019 | P2 | Quick Chat显式Alt+Space仍被默认冲突检测改绑，默认冲突也自行选替代键 | [桌面](desktop/ISSUES.md) | W11DESK-11：快捷键配置来源子项重开 | ✅ 已闭合（`90a5a359`）；原证据：两端真实detector内存对照，未注册OS快捷键 |
| AUDIT261205-DESK-020 | P2 | 取消退出后Quick Chat快捷键保持注销，应用继续运行但无法热键唤起 | [桌面](desktop/ISSUES.md) | W11DESK-11：退出取消漏子场景；W7DT-01互参 | ✅ 已闭合（`90a5a359`）；原证据：真实quit/close/cancel回调与完整mini模块，窗口/OS为内存fixture |
| AUDIT261205-CORE-018 | P2 | V2语音打断停了本地播放，却未向上游截断当前音频项 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；REALTIME-01接线正控仍有效 | ✅ 已闭合（`a0f9384c`）；原证据：真实AppServer/runtime/loopback WS五例，参考实际截断消费者 |
| AUDIT261205-CORE-019 | P2 | V3 existingCall停止错误关闭原通话，短暂断线直接终结且不重连 | [后端核心](backend-core/ISSUES.md) | 原账本遗漏；旁路生命周期与普通WS区分 | ✅ 已闭合（`a0f9384c`）；原证据：真实AppServer/loopback WS三例，参考detach/retry实际消费者 |

旧总账仍保留原状态；本表记录新证据与需要重新验收的具体范围，没有批量改写旧 `[x]` 或其他任务的修改。每项触发条件、影响、根因、参考版本/偏移、去重及验收边界见对应域报告。

本批未驱动参考 Electron 界面，不声称端到端或视觉验收通过。没有与具体状态匹配的真实截图时保留源码证据，不附虚构参考图。两个编译探针的临时文件已清理。

## 审查进度

- `scope-manifest.json` 仅为待核对清单；实际已读与已对照范围以各域 `coverage.jsonl` 和 `READ_LOG.md` 为准。
- 前端、后端核心、桌面/技能由三个 agent 分别审阅；主审负责后端其他服务、集成入口及独立复核。
- 当前差距均已重新核对当前工作树及真实参考消费者，不采用“旧 issue 打勾即可证明完整”的口径。
- 主审独立复核范围及审计产物校验记录见 [REVIEW_LOG.md](REVIEW_LOG.md)。尚未完成的文件、参考调用链和资源继续保留待审；发现若干问题不能代表已完成 4921 项全量核对。
