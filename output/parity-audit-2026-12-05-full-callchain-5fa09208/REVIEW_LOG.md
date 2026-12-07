# 主审独立复核记录（进行中）

本文件记录对各域结论的独立复核，不代替逐文件 coverage。产品未改动，未执行与文档无关的构建；新审计目录由主审统一提交，其他任务的已有修改保持原样。

## 首批 14 处差距

- CORE-001/002：复核 dynamic response 原始内容、ToolResult/Responses input、终态投影、batch/stream/共享 execution gate；参考 dynamic.rs 的内容转换、完成项及 supports_parallel_tool_calls 和 parallel.rs。保留有效 data URL 条件，不把参考同样拒绝的远程图片 URL 当作差距。
- CORE-003/004：复核动态工具规范化、ToolSpec/ToolSchema 默认、catalog/strict-third-party 曝光与 exec 路由、Responses namespace description；对照 Rust dynamic.rs/spec_plan/严格第三方测试。识别的是入站或工具身份缺失，并非通用策略不存在。
- CORE-005：独立读 turn_bridge.py:1000–1035,1275–1310,2710–2770,5620–5670,5700–5730,5980–6015 及 service.py:1380–1425；对照 Rust dynamic.rs:185–285 与 Desktop 728869.3fb9466725.js 字符239850–241000,523000–524500。确认 RPC 使用注册身份，但 ThreadItem 从内部名称和业务参数重建；参考 created-thread presentation 与恢复列表确实依赖规范身份。未声称 MiniCode 在直接运行参考 bundle。
- FE-001/002：复核编译返回类型、EditorPanel 编译/打开 PDF、PdfAttachmentPreview 与 SelectedTextOverlay；对照真实参考 PDF/LaTeX viewer 的 source map、pointer/keyboard 回调、批注层与裁切图像消费者。没有把插件 synctex 参数等同为 UI 已接线。
- FE-003：独立复核 PdfAttachmentPreview 构造与 FileViewer 搜索分支，现装 webview.asar 的 135668.79e71c4713.js byte51500–54300、88200–89000。确认 PDF.js 搜索控制器、文本层、页面导航链为实际消费者，MiniCode PDF 分支未消费外层搜索。
- FE-004：独立复核 WorkbookEditor:95–140,278–350、artifact-session-client:975–1048、artifact-session-host:1203–1258,1435–1477，以及现装 757458.8aed42493d.js 字符91550–93120,102800–103400,157100–158700。确认源字节、真实 write/flush/ifMatch 与本地 markSaved/destroySession 的差异；导出不能证明 Save 已持久化。
- DESK-001：复核当前 manager 的生命周期、workbench 持久化，以及参考 tabBudget/快照/restore consumer；将后台挂起与导航栈作为共用生命周期缺失合并，避免重复计数。
- DESK-002：独立读 Rust 正式 requirements 字段及映射、当前 browser-profile-import:1–186；正式 deny 的消费路径与自定义别名不同。动态证据限于完整生产函数配内存 fixture。
- DESK-003：独立读 main.js:2190–2240 与 embedded-browser-manager:2772–2807，确认 popup 共享 partition 且绕过 owner 登记，mainFrame 被2796–2799拒绝；域报告行号已修正。
- SVC-001/002：主审全文阅读当前编译器与参考 compile_desktop.py:1–531，补读 Rust command_exec 的 profile 消费链，使用自建 fixture 与真实编译器验证宿主越界读和多轮引用解析。脚本及 JSON 结果位于 backend-services/，验证边界在报告逐项列明。

以上是逐问题复核，不是上述全部文件的完整对齐认证。coverage 中 read-not-compared / partial 状态继续有效。参考代码的版本及 offset 类型按各域记录，字符偏移与 byte 偏移不混用。

## 首批提交前校验

- 主清单 4921 个唯一路径，责任分配 frontend 2166、backend-core 545、backend-services 1827、desktop 383；分配数不是已读数。
- 四域最新 coverage 记录分别涉及 35、23、19、19 个文件，包含跨域只读引用，不能直接相加当全局唯一区域覆盖率。对应状态为 frontend：33 read-not-compared、1 compared、1 partial；backend-core：14 read-not-compared、9 partial；backend-services：12 read-not-compared、7 partial；desktop：17 read-not-compared、2 partial。
- 已检查 JSONL 必填字段、状态枚举、实际行范围、当前源文件 SHA-256；此快照的全部记录与当前源码哈希一致。所有域报告的 14 个 ID 在总表各出现一次；审计 Markdown 本地链接均存在。
- 两个 LaTeX 脚本及结构化结果已复核；当前提交只包含审计文档、待审清单、阅读证据及受控探针，不包含产品代码。编译验证早已实际执行，本次校验没有重复运行无关测试。

这些校验检查证据记录的完整性，不将尚未完成的参考对账改成 PASS。

## 第二批独立复核（进行中）

- FE-005/006：独立阅读 WorkbookEditor:30–62,95–135,345–365,462–540、artifact-session-client:535–600、FileViewerPanel:940–963；读取现装26904 worker的键盘、maxRows/maxCols、CSV/TSV导入分支，478456实际viewport/reveal消费者，697097整个CSV状态机。确认固定可视网格与导入时数据丢失是不同根因，均归旧W11SET-03子项。
- HOOKS-01 cwd：独立读tool_execution:1535–1595,1670–1700、hooks/manager:475–532,2195–2228，参考 unified_exec/exec_command.rs:330–368。本地保留command-only input而没有参考独立cwd通道；生产helper探针中六个事件均回落根目录，直接manager控制组正确。未声称已经运行真实Hook进程。
- SVC-003：主审执行生产同步、异步fsmonitor探测配真实Git仓库；两者错误返回false。核对Rust probe argv与现装Desktop实际命令构造，检查旧报告11/64/67/71对同一功能的验收范围与错误全闭合结论。
- FE-007：独立读 PresentationEditor 406–421、700–745 及 window-manager 实际 loadURL 使用的 HTML renderer；复核现装896565放映stage字符25000–27000确实挂载k，且k→requestSlideThumbnail→912757 worker→drawSlideToCtx。确认放映只保留textContent是实际内容损失，不以窗口/备注能打开当作渲染成功。
- DESK-004：独立读 window-manager450–508、main805–815/2153–2165/2703–2714；复核现装main字符3845500–3848200的最后主窗close隐藏、3828550–3829500的复用以及4106200–4106950的activate。生产handler fixture为域审动态证据；主审当前完成静态独立核对，没有再次运行真实Electron。
- W10HRS-02/03：独立读 tool_batch_execution978–983、1341–1382、2050–2155、2568–2605、2702–2745；参考process_manager1510–1545与approvals805–870。确认规范exec_command保留自身身份而两处retry及cache-key构造只匹配run_command。只是对应子范围重开，不推翻旧综合项的其他安全修复。
- FE-008/009：独立读 file-viewer-extras530–705、FileViewerPanel325–342/628–700/1024–1043；现装47609字符58752–63800完整NE0d请求生命周期，以及main2762776–2763300、2768135–2769250、2786600–2791800、2793422–2794200、2795700–2796700。真实参考TypeScript provider和请求标识检查均有消费者，当前文本正则及无条件结果写回不能替代。
- W11RPC-12环境继承：独立读environment_selection630–655/905–940、service11655–11685/11730–11755/11775–11820、turn_bridge1750–1810、agent_tools3660–3710、environment_runtime88–118/140–183。参考environment_selection303–326/600–614/1100–1125及session2210–2230/2325–2345，确认配置发布与spawn继承存在不同来源，当前别名无法保留两份状态。
- CORE-002续证：独立读Rust规范exec_command125–127与write_stdin56–58的显式并发声明，及本地command_tool450–465、monitor_tool568–583、base940–962、batch196–230和execution1255–1283。同一并发契约根因覆盖规范工具，复用已有编号。

## 第二批提交前校验

- 已核对25条主表记录与四域问题标题逐条对应，无遗漏或重复ID。该数为已确认差距范围，净新项只有9个，其余为旧功能子场景或重开依据。
- coverage最新记录：frontend56个路径（54 read-not-compared、1 compared、1 partial）；backend-core37（24 read-not-compared、13 partial）；backend-services32（28 read-not-compared、4 partial）；desktop34（27 read-not-compared、7 partial）。跨域去重共158个路径，含局部片段；4921条清单远未全部读完，不使用此数宣称已对齐。
- 本次逐条核对JSONL字段/行范围、当前SHA-256、报告ID和真实Markdown本地链接，全部一致。正则示例内的括号不是链接，已排除该假阳性。没有把只读片段或探针成功改为整文件compared。
- 本批额外保留fsmonitor与Hook cwd生产辅助函数探针及JSON结果；已有编译探针不重复执行。桌面域内存fixture的可运行脚本尚待下一批留存；报告已明确动态证据的边界。
- 本次只提交审计目录内指定文档/覆盖记录/探针；产品源码和其他任务修改未纳入。无需产品构建来验证纯文档变更，不声称运行了产品构建或端到端UI。

## 第三批独立复核（进行中）

- FE-010：独立读file-viewer-extras400–510的跨文件snippet/分类与参考47609字符12700–14300、18000–19500实际workspaceFiles读取及referenceType筛选；路径字符串确实被当作源码再次分类。
- FE-011/012：独立读DiffPanel580–640、840–910、实际行data属性，useDesktopEvents945–985及review-viewed-state的scope读取/切换；参考659530字符114800–115450、117000–117350、121500–122350真实viewed revision，400187字符7957400–7960300完整G0GT/yJ85及485661字符1171–2810完整JuDr。确认刷新作用域和PR身份/左右栏定位是不同具体子项。
- DESK-005/006/007：独立读utils177–188、pty-manager440–500、remote-desktop150–216/288–345、sandbox-services509–520/1141–1144，以及后端setup保存/查询与ConnectorsTab“清除所有”实际消费者。参考main3380200–3381300/3585820–3586400、2877500–2878250/558100–558800和app-server-host1453000–1456350/1470000–1471800/1472900–1475300；均为字符offset。检查探针全文后复跑desk004-006及desk007，结果与留存一致；没有真实窗口、SSH、shell或用户数据清理。
- CORE-006/TOOLS-10：独立读monitor规范调用与snapshot、terminal manager1101–1128，参考process_manager1600–1678消费pending；读command_tool800–834及FrozenExecCommand75–134，参考exec_command170–212的真实补丁拦截。复跑两个探针，分别观察A/A/A+B与两个生产execute入口的缺字段异常；后者发生在补丁操作前，不作为权限绕过证据。
- 两个HARNESS-RETAIN旧项：独立读turn_bridge4071–4108/1820–1855、compaction_v2的retained选择、history_store孤儿删除、context导出/恢复字段，参考turn_input1110–1148、normalize188–214、inject115–141及history序列化。复跑来源标记探针，明确区分实际conversion/SDK方法与按入口构造的RPC载体，没有将后者写成完整RPC实测。
- CORE-007：独立读admission220–303的注入后压缩顺序、compaction_v2过滤及输出顺序、execution143–198/361–381的成功后ACK，完整参考compact_pending_input49行及remote_v2 495–550。复跑production ContextBuilder+MockTransport：原始agent_message在普通请求中缺席而delivery ID仍被helper确认。只能证明原始交付/采样边界失真，不能推断加密摘要必然丢掉所有语义。
- SVC-004：补读MessageList1588–1630和当前参考cA完整消费者/B09n真实打开链；生产attachment preview/native同所有者内存样本只变archived，200/200变404/404，且未查询存储。旧UI13-03仅页面导航验收，故作子项重开。
- FE-013：独立读ChangesFileNavigation185–275、workspace normalize350–378及service67–115实际单层目录；参考ieee5270290–5271850、NS0d8124618–8125050和VPAs35000–38000按展开目录读取。旧翻译键推断的模式描述已校正，不要求参考独立Review入口不存在的All按钮。
- DESK-008：独立完整读本地两个Office serializer926–1108及exportSession1383–1444，原版842271完整8668字符的完整proto→Walnut native exporter；复核实际编辑器导出入口和内存XML探针。它与FE-004 Save及FE-007放映的消费者不同，仍归同旧W11SET-03分项验收。参考WASM与Office应用未运行。
- W8RS1-14：独立读execution84–91/445–471、token_budget_runtime全文65行、context_budget45–76、context_window219–249及loop410–428；全仓非测试代码仅定义/返回回合末阈值，无消费者。参考turn850–922确实在最终回答后执行前台压缩。复跑探针得到600/950超过50%但settlement/admission皆空、压缩次数0；保留合成usage及未跑完整回合边界。

## 第三批提交前校验

- 主表40处与分域标题40项一一对应：13旧账本遗漏、1旧功能子场景补充、26旧项部分重开；2 P1、38 P2。不把旧项多个验收子范围当作净新功能。
- 最新coverage：frontend70路径（65 read-not-compared、1 compared、4 partial），backend-core56（42 read-not-compared、14 partial），backend-services54（47 read-not-compared、7 partial），desktop78（63 read-not-compared、15 partial）；跨域去重251路径。包含局部和跨域引用，不能称251个完整对齐；4921项全量审查继续进行。
- 四域最新源码SHA、JSONL字段/状态/行范围、全部JSON解析与真实Markdown链接均通过。新增探针逐一读后复跑，结果和留存一致；随机chunk_id不作为行为断言。本文源码结论没有代替UI/Office/WASM端到端验证。
- 三域短暂冻结审计写入用于稳定提交，期间继续只读后续文件；冻结后新增阅读不计入这个快照。仅暂存本审计目录指定文档、覆盖记录和探针；已有产品/旧账本/他人测试保持原状。不推送、不创建PR。

## 第四批独立复核

- SVC005–007：根全文读取本地 conversation_search_service 与真实 Rust thread-store/src/local/thread_history/search.rs:1–501，并核对两个生产入口、Markdown 可见提取、casefold 映射、UTF-16 wire 契约和同 query cursor 校验。真实 REST 服务函数与 AppServer handler 的内存探针都确认3处差距；不把未运行传输层写成 HTTP/RPC 端到端。当前 UI 未消费 range，误用游标也非当前 UI 已触发，分别注明协议边界与 P3 触发前提。
- FE014：独立读 PdfAttachmentPreview 的120页常量及331行截断，对照现装135668字符65700–66400、86200–87000、93700–95000真实 numPages/totalPages/缩略图生成。只确认缩略图第121页以后不可达，正文及页码输入仍可访问后续页面。
- FE015：独立读 ChatSearch845–960/1050–1140和 revealConversationMessage全文128行；现装898327字符260300–265200实际持久搜索、778273字符3200–7900结果合并/ensureVisible、400187字符4971580–4982000完整TwSq、544865字符15300–18100 FindBar。整批可导航结果与本地前8按钮/DOM-only计数是实际消费者差异。原版不续cursor且不消费snippetMatchRange的事实已保留，不能依据这两点另外报错。
- CORE008：独立读 errors325–326、provider_stream_error_event242–247/406–414、loop_recovery81–88及参考 SSE451–462、error492–507、responses_retry68–87/155–178、完整content_filter_guidance。读后复跑真实adapter/策略/恢复内存探针：无害 Say hello、1本地请求、fatal=true/retry=false/recovery=false。参考指导要求不重现/不绕过拦截内容，按预算给出解释/允许替代或继续无关授权任务；其他政策拒绝仍为终态，不泛化成重试所有拒绝。
- CORE009：独立读 provider_text_projection 全文259行、dispatcher125–180、stream_attempt135–280/390–445、final orchestrator45–90、answer_commit_projection全文以及turn_kernel350–380。参考turn3180–3465、stream_events_utils400–460/540–570在每条真实 OutputItemDone 关闭/持久化消息，选择最新非空答案。读后复跑probe：adapter完成A/B，当前无phase公开项只有A且正文拼接；显式final_answer正控公开A/B且答案为B。未运行完整Agent/UI/持久历史。
- DESK009：独立读 threadCatalogSync全文225行、worker524–544、IPC1245–1268、main2533–2541；现装main字符3394189–3397350真实删除通知处理、3412950–3413650订阅与3575950–3576620注册。读后复跑真实TS/SQLite内存probe：权威删除后缓存仍1、冷启hydrate1；原版删除消费者同内存库降为0。只证明远程缓存陈旧，不声称后端内容恢复；不能把partial inventory中未出现的记录一律删除。
- DESK010：独立读 updater350–410/1100–1205、platform-resilience1–190及全模块updaterState检索；完整原版904模块1567字符。读后复跑完整真实模块：Windows EFS fixture下ReferenceError发生于logger，nativeCopy1/readdir0/pipeline0；有效logger本地helper和原版helper均streamedFiles1。原版实际调用方是插件资源复制，不伪称原版更新回滚；本地既有EFS验收要求的实际消费者未闭合。未运行真实Windows/EFS、更新安装或用户目录写入。

这些是已确认具体差距的独立复核；read-not-compared 文件的其他行为、尚未读取的文件及参考链继续待审。没有用只读片段或helper探针替代全量、真机、视觉验收。

## 第四批提交前校验

- 主表49处与四域问题逐条对应：16旧账本遗漏、1旧功能漏子场景、32旧项部分重开；2 P1、46 P2、1 P3。41个本次审计编号和8个直接复用的旧编号均唯一；审计编号不等于净新增功能。
- 稳定快照最新coverage：frontend105个路径（99 read-not-compared、1 compared、5 partial）；backend-core86（71 read-not-compared、15 partial）；backend-services83（74 read-not-compared、9 partial）；desktop113（94 read-not-compared、19 partial）。跨域去重370个路径，含局部片段，不是370个文件已完整对齐。待审4921项清单仍远未完成。
- 全部最新记录的SHA-256、必填字段、状态和行范围与当前源码一致；所有JSON解析通过，108个真实Markdown本地链接存在。首次正则链接扫描把代码里的正则表达式误当链接，排除inline/fenced code后全部通过，没有将检查器假阳性记为产品问题。
- 本批新探针均先阅读再执行或复核前一上下文的已执行记录；CORE009/DESK010本次独立复跑结果相符，其他已通过探针不做无依据重复。仅审计文档、阅读记录和受控探针变更，未运行产品构建或宣称端到端验收。
- 三域写入已短暂冻结用于精确暂存与提交，继续只读后续文件；新候选未计入这49处。已有产品源码、旧账本及其他任务测试不纳入本次提交；不推送、不创建PR。

## 第五批独立复核（进行中）

- CORE010：前一上下文已读实际 adapter1300–1440、error_event245–305、errors310–365/630–680、参考responses_error.rs全文149行、protocol/error480–512及探针所用failure-ladder夹具；本轮复跑确认policy_capacity_unavailable无header被当network重试，server_is_overloaded仅文案Try again in 123s也触发123秒重试。普通busy无header不重试、真实Retry-After=2与rate_limit文案解析两个正控仍有效。等待由内存夹具记录后跳过，未向外部provider发请求。
- CORE011：独立读answer_acceptance108–145、final orchestrator110–155、provider_follow_up全文30行、execution352–392、admission220–268、turn_input300–350、turn_kernel350–385、mailbox345–355/481–482/818–819；对照Rust turn650–683/811–849明确reopen调用，并检索本地所有reopen入口排除普通retry补偿。读后复跑生产observer/queue/两类continuation/injector：两种继续原因都next_turn、fetch0/injected0，显式reopen正控同邮件injected1。仅合成HookResult，未声称真实Hook/完整Agent运行。
- DESK011：独立读本地picker300–350/388–535、main1926–1976、后端register89–161及bootstrap/iteration实际调用；原版picker580–855、Rust elicitation265–305，现装main字符1828470–1830600/1833000–1835900、webview284189字符367800–368900、359766字符56000–63000。确认local非WSL且feature启用的实际注册、客户端预览与上传消费者。读后复跑两端完整picker VM：原版cancel/accept/upload及第二次保存询问有效，本地0客户端请求直接selected；仅非Work stdio扩展验证，未运行真实UI或MCP2026 continuation。
- FE016/017：独立全文读useConversationSearch与conversation-search协议，读取Spotlight90–125/285–365/650–730、CommandPalette325–355/1360–1448、preload458–476/IPC1268–1335。现装864349字符95100–99300实际chats入口、864字符43200–52500/58950–59680、main3672594–3679000、worker805900–815500/824969–825550，核实多host收集、search/read、合并及带host选择，更多/错误/重试消费者。当前两UI只用当前REST；Spotlight另丢第31项起、分页和查询错误。CommandPalette已有分页与错误显示，不混报；不要求云ChatGPT/Dot lane或离线host在线搜索。
- SVC008/009：主审全文读repository/public_projection后核对thread/list完整handler及真实filters/store/state SQL；实际handler内存探针确认source/关系/附属参数未消费、非空originator与互斥关系未校验、state-only仍到repair边界；includedIds/forkSource正控有效。另以useStateDbOnly=true证明有name时preview-only匹配为0、title正控1，对照state SQL的name/title/preview OR。修复边界以异常截停，未扫描磁盘或写真实DB；参考为源码，不伪称Rust服务实测。

- FE018/019：独立读CodeReviewPage1–285/450–490/545–655/860–976/1030–1100/1180–1248、workspace-prs全文、merge eligibility169–281及合并弹窗350–410、API930–1165、github_service真实_run_gh/merge/state/reply；截断的merge/state/eligibility尾段已补读。现装212937字符345400–349250/366000–368200/413500–419400（末段补读）、461191字符23800–24900/36900–47000，确认参考完整account/pullRequest及provider路由。当前远程edit/delete/reply仅setComments；GitLab模拟详情实际允许进入合并并丢失目标身份，协议固定github且后端只按cwd/number执行。后者仅在错误仓库存在同编号、权限/保护允许时可能成功，未运行真实远程写入。
- CORE012：独立读context370–480/6638–6683/7030–7082、adapter1534–1568/5510–5540/6190–6255、bridge1380–1405/3282–3340；参考stream_events_utils86–120/426–455、session3998–4035/4074–4158、rollout policy1–112、reconstruction525–550、models1090–1134。读后复跑实际SSE→continuation→export/JSON/load→input：普通原生message在导出与导入均被剔除，reasoning正控保留。可见纯文本与简单phase仍保留，不声称服务400或可见正文必丢。

- FE019动态补证：读完整probe后独立复跑，真实navigation/protocol模块配CodeReviewPage原样synthetic initializer/onMerge AST片段，HTTP只进内存stub；GitLabB17实际产生workspace GitHubA17的merge路径。没有挂载React或真实合并，源码与捕获相符。
- FE020/021：独立读github_service695–764、CodeReviewPage394–437/783–803/1224–1240、review modal555–580，现装212937字符317800–321000/416500–419400、461191字符47800–49700/54000–55000及app worker746100–747700/1102500–1104350。参考实际提交先查Head并传commit_id，行评论保留真实path/line/side；本地普通分支不用clean_sha、UI只path无line的草稿降成summary。独立复跑AST原样生产函数探针，A/B SHA生成同命令，path-only丢位置，line正控保留commit_id；未运行远端竞态。
- DESK012：独立读helper64–115/280–400/405–530（格式赋值实际451）、本地layout/source_agent_manifest、manifest65–90/484–526、package185–222及安装1010–1026；参考plugin_namespace20–100、manifest_cache55–105、manifest245–270、agent_plugin_manifest全文235行。确认根格式与legacy分流、schema/name、可选description和固定mcp.json消费者；原报告将manifest510省略文件导致歧义，已精确改为backend/plugins/manifest.py。完整内存FS探针复跑确认错误PASS/合法误FAIL及正控；不把helper误报说成后端导入守卫失效。SKILL.md仅读作为被审产品内容，没有调用plugin-creator去创建插件。

本批继续逐文件阅读和真实参考对账；以上是具体差距的复核，不代表涉及整文件的其余分支已经全部对齐。三个agent的产品文件仍只读，按用户后续“记录issue”明确授权继续写各自审计目录。

## 第五批提交前校验

- 主表62处与四域54个本次编号及8个旧编号子项一一对应：19旧遗漏、1漏子场景、42旧项部分重开；3 P1、58 P2、1 P3。没有把旧项子场景算成62个净新增功能。
- 稳定快照最新coverage：frontend120路径（113 read-not-compared、1 compared、6 partial）；backend-core116（101 read-not-compared、15 partial）；backend-services101（91 read-not-compared、10 partial）；desktop207（180 read-not-compared、27 partial）。跨域去重520路径，包含局部，不是520文件已完整对齐。4921清单仍有大量未读和未对照项。
- 提交校验发现核心域8个同SHA全文记录被后续局部核验覆盖，责任agent已补累计记录，保留每次片段的参考边界；未合并不同版本、未把read-not-compared升级为compared。检查器初次误要求非必填batch字段，按AUDIT_PLAN实际7个必填字段修正后通过，不是产品缺陷。
- 全部最新源码SHA、JSONL字段/状态/行范围、JSON与159个真实Markdown本地链接校验通过；本批3个核心、2个桌面、2个前端受控探针经主审读后复跑，结果一致。thread/list探针沿前一上下文实际执行记录，不无故重复；均明确内存边界，未宣称真机或端到端。
- 三域写入已冻结后精确暂存；同目录30个审计文件为本批提交范围，包括16个默认被ignore的新探针/结果。已有产品、旧账本、其他任务测试及运行数据不纳入；仅文档/探针无产品构建要求，不推送、不创建PR。

## 第六批独立复核

- CORE013：独立读iteration runtime84/193–197/235–260/645–648、manager180–223、context1080–1098、activation87–101/208–213及loop359–363；参考host_snapshot全文38行、turn1280–1345、skills85–150。完整probe读后复跑，刷新后context/run_context已用新快照且dirty=false，实际激活仍读runtime旧对象；启用→禁用与反向均复现，新manager正控有效。比较已发布step快照的一致消费，不要求任意配置修改立即刷新。
- CORE014：独立读code_execution324–450（截断关键369–375及420–450补齐）、store140–165、VM153–174/230–255；参考callbacks238–265、runtime308–350、cell_actor380–425、session_runtime275–310及tests90–175。完整probe读后复跑真实V8/生产runtime：baseline完成正控，A写tentative后仍running，B已读tentative；terminate A后C仍tentative。仅worker传输换同进程，未嵌套工具/网络/worker进程；不把既有cell快照或普通error Result可提交语义误报。
- W5AG2-03无效引用：完整probe读后复跑生产sanitizer→stream projection→answer commit。无效闭合与EOF body进入公开正文，合法两组只显示Answer。参考citation133–141/163–168、inline_hidden_tag123–139/167–180与实际stream_events_utils53–59先隐藏再parse，已确认可见性不应依赖解析成功。仅续证旧引用子项，不重开旧项其他已修分支。
- FE022/023：复核CodeReviewPage130–153/232–246/305–327/382–426/1128–1187及App294–304；此前已核参考212937/rW→rh、46119147800–49700、worker hs/hl真实pending创建，及94804437800–44300、333642的Tqg2、852088关联thread保存/创建、992177/lqHG实际runtime提交。本轮再次读取现装94804437800–41010与46119147800–49700。组件pending只有setComments，关联聊天只有setLinkedMessages与setDraft；实际关闭卸载，不是远程pending持久化或turn提交。未挂载UI/操作PR或模型。
- FE024：独立读SideChatPanel345–550/913–953、sendChatMessage605–675/840–880、runtime commands384起；参考现装346082124908–129900、148321完整yJ3w6651–6989、852088232800–234900真实compact action。读后复跑原样AST handlers与原版dispatcher：native completed/model accepted都清掉后输入draft/richDraft，refused/unknown/普通发送正控保留；原版同步清命令范围后，异步完成不清新草稿。未挂载React或执行compact。
- DESK013：前一上下文已独立读实际fallback/owner/capture/checker/execute/foreground/sandbox链、参考Rust逐段all allow与source加载，完整probe读后复跑六例一致。本轮另读release-before-pack130–163确认缺mac原生产物只warn且degradedFallbackAllowed=true。已批准echo前缀后的printf禁令/未批准段仍整段AUTO并升级；source-only禁令在never仍到达受限runner。最终runner只捕获内存参数，禁止任何shell执行，明确独立deny/strict/denied-read/allow_unsandboxed=false仍可阻止。
- SVC010：两端数值预算probe完整阅读后复跑，现装D6SK/SKgO实际保存入口配内存atom/storage，本地真实request model/store只替换I/O。JS16384字节合法状态变Python16385而拒；JS16387超限变Python16384而放；整数正控一致。交互32K同根因，但超限交互当前前端schema已拒，仅协议负控。追host-handlers165–170→service57–68/123–142→routes108–121→state49–89/157–182确认预算发生在真实保存消费者。没有真实HTTP、用户会话或UI。

以上8项加入主表；可视化变体/interaction接线、侧聊重建/附件恢复以及短路径命令文案仍在追证，不混入这批确认数。产品代码只读；审计写入依据用户后续明确“记录issue”，没有因早先“别改”而停下文档记录。

## 第六批提交前校验

- 主表70处与四域61个本次编号、9个旧编号子项一一对应：22旧遗漏、1漏子场景、47旧项部分重开；4 P1、65 P2、1 P3。待修/待重新验收，没有在只读审计中把问题写成已修。
- 稳定快照coverage：frontend129路径（122 read-not-compared、1 compared、6 partial）；backend-core150（133 read-not-compared、17 partial）；backend-services103（91 read-not-compared、12 partial）；desktop307（267 read-not-compared、3 resource-reviewed、37 partial）。跨域去重659路径，包含参考和跨域片段，不能当作659个已完全对齐文件。desktop主分配383中252全文、6partial、125未记录，其余域亦有大量待审。
- 最新记录SHA、必填字段、状态与JSON解析通过；182个真实Markdown本地链接存在。行范围校验发现desktop域permissions/context.py记录sed请求上界235，但实际EOF228，交责任agent按实际范围修正；这不是新增产品问题。六个新受控探针均完整读后复跑，FE022/023为源码验证，保留边界。
- 三域短暂冻结写入以稳定本批快照，冻结期继续阅读的文件暂不混入上述数字。精确提交本审计目录14个既有文件及12个被ignore的新探针/结果；不暂存已有产品修改、旧账本、其他任务测试或运行数据。不推送、不创建PR，纯审计不执行无关产品构建。

## 第七批独立复核

- FE025：根读AttachmentStrip150–212、pastedText50–95、composer-drafts178–199、Composer2035–2075及composer-slice98–151，确认重载new File可绕过WeakMap缓存进入异步路径，完成时全局事件消费当前draft。现装852088字符487500–489850/492224–493053实际pending/removed/generation/scope cleanup守卫已读。完整probe读后复跑：同owner正常，切A→B时旧A文本写入B且A附件删除；移除后仍插；原版对应守卫阻止。未挂React、真实store或IndexedDB。
- CORE015：根完整读6探针工件，读command_actions39–40/306–340、tool_events242、activityCellHelpers40–73、ExecCell182–203；参考Rust parse_command1687–1704及1209–1224，现装400187 mapping5648484–5650284/exec5659758–5661558/ivPw5762294起与407859 m88r122439–127639真实显示消费者。Python生产parser及Vitest实际消费者7/7通过，4差异为webview/src、./dist、packages/app/node_modules、app/build，3正控正常。旧26.1120偏移明确与现装分开，展开原命令无损，优先级P3。
- SVC011：根完整读真实注入document/nativeTemplate_b、host/service/owned-sender及controller217–255/550链；现装236465 uB7x4870–6335、callTool76100–76600、ex26500–27800、eb22936–26226、builder29559–30209、effect30375–30415、挂载93400–93800和400187完整D6SK。真实producer输出warm/cool均count0/writes0，平面旧格式正控能记录；参考原样reducer/builder/effect发两个正确save calls，xs只捕获边界，其真实实现另核源码。queued实际重读不能补回未保存的选择；普通提交是否读取已存状态留作独立候选，不混为已证。本项经前端交叉复核归旧功能漏子场景。
- DESK014：根读完整probe与browser-webmcp、manager2085–2122/5101–5153、tool_registry_factory263–280、cua_selection55–100、browser_control355–426、embedded_browser_service435–480，并确认CUA_BROWSER_ACTIONS排除WebMCP两个action，触发须显式browser_control或默认CUA不可用。当前browser-service-core实际fetchTools390170–392090、注册1199700–1201840、VG1671371–1673619、hv/limits/rK1673619–1678392、nK1679481起完整范围已读；复跑完整本地模块及原版限额消费者，80→本地64/参考80，101及2×60参考禁用而本地返回，70k字节及第11次注册变化同样缺停用。原版缩小后仍禁用，本地恢复；原版真实主frame导航重置源码已核。未执行浏览器、网络、shell或端到端审批。
- FE026：根读完整probe、Composer2035–2080/2890–2925、composer-slice74–105、RichComposerEditor340–417/730–767与composer-edit-history全文。现装579325的createTextInsertionTransaction和insertRestoredPastedTextAtSelection字符60873–62430全文读后复跑，同owner/plain模式/相同PM历史下两端文本相同；本地undoDepth1→0/caret19，原版1→2/caret14且undo恢复。真实view/store为内存fixture，history插件为真实实现，不称React挂载或真实UI验证。与FE025所有者竞态为不同根因。

本批五处均为具体分支的证据复核；跨workspace引用、目标Plan计费、普通可视化上下文、WS取消复用与压缩配置仍有待核候选，未计入已确认数。未生成或冒用参考界面截图。

## 第七批提交前校验

- 总表75处与域内问题对应：23旧账本遗漏、2旧功能漏子场景、50旧项部分重开；4 P1、69 P2、2 P3。跨workspace引用探针明确是候选留档，不计确认数。
- 稳定快照最新coverage：frontend171路径（150 read-not-compared、1 compared、20 partial）；backend-core195（173 read-not-compared、22 partial）；backend-services127（114 read-not-compared、13 partial）；desktop411（328 read-not-compared、43 resource-reviewed、40 partial）。跨域去重860，含参考、跨域及片段，绝非860个全对齐文件。desktop主分配中337文本全文、12二进制资源检查、4partial、30未记录；43 resource-reviewed中31是文本资源、12是二进制。
- 4921项总清单仍未核尽；各域主分配未记录数为frontend1995、core364、services1730、desktop30。跨域已读可能覆盖其他域主分配项，以上只表示责任域记录缺口，不能直接相加声称全局剩余数。
- 最新SHA-256、行范围、状态全部通过，45份JSON可解析，202个真实Markdown本地链接存在，git diff --check通过。本批未改产品代码；不用产品构建代替源码/真实消费者核对，也不声称Electron/视觉验收。
- 三域短暂冻结审计写入用于稳定快照；精确纳入本审计目录14个既有文件和16个新增探针/结果，保护产品WIP、旧总账、其他测试与运行数据。提交后继续下一批，不推送、不创建PR。

## 第八批独立复核

- SVC012：根读Footer458–468、GoalControls.chain.test163–174及实际Plan共存/发送链；sendChatMessage558–586→dispatcher1830–1834/1984–1990→runner1663/4535→loop_session263–283→ContextBuilder4137–4147确认真实协作Plan，排除permission同名。runner4316–4328/4750与loop211–212/411–418仍只按feature计费；Rust ext/goal extension265–276、accounting93–110/284–303/403–409/592–600及tests47–61明确排除Plan。真实WS capture/owner/prompt、合成usage和原样loop块探针通过；clearGoal成功无目标、feature off/no goal不触发，AppServer3898/4409–4421已有门控。仅token，不混报wallclock。
- 旧LLM01取消复用：全文读first_byte_waiter及完整probe，读provider_stream_wait63–70、responses_websocket175–178/305–352/383–389、openai_adapter3740–3777/3808–3851。参考common426–444、turn3759–3765、endpoint920–945/990–1030/408–440、pending_input1700–1810确认普通回合取消契约。首次根复跑暴露probe过早aclose，agent保留生产250ms等待、只给cleanup owner有界收尾后根复跑4/4：accepted先到及wrong-id均把旧text/usage11交给NEW QUESTION；completed先到/failed退役连接得到FRESH/22。真实loopback TCP和生产parser，未跑供应商/完整Agent/UI。
- DESK015：根完整读probe并复跑四配置组合、未设config的gate对照和UI toggle；本地GeneralTab350–378、useDesktopPreferences全文、preferences275–306/367–410、IPC1510–1600、main2502–2526、maintenance89–127、REST全文及backend维护179–206已核。现装完整eME、378472的t9/s3A1与400187完整Gg2s、key helper真实callback确认config/read与config/batchWrite实际消费features；Rust thread_store_builder全文、feature1457–1463、config processor169–192/298–315与manager296–357/475–558/622–639核配置层。根未读manager136–211读端，不冒领agent该范围。仅配置来源分裂，未执行实际压缩/用户文件/窗口。
- FE027：完整probe读后复跑，根读Composer210–293/926–1024/538–572/1737/2905–2954、Textarea182–210、thread-references112–182及sendChatMessage异步准入。现装579325 getter52801–53035，852088捕获451761–451819/解构430900–431200、ms308094–308564、消费439000–440800/清编辑器380007–382000/释放441700–443700/完成446000–448800均核。准备期新B混入旧payload，准入期新B没进旧payload却被清；无新增正控正常，原版getter/capture/ms提交只A。原版完整React生命周期只源码验证。另排除旧readThread作为“引用合法性验证”的误读，其实际补环境/标题且失败保留引用。
- SVC013：根全文读真实sendChatMessage、既有state/projection/read/helper并核host保存链；dispatcher1790–1845、runner5915–5985、bootstrap870–915、context1835–1885核普通注入和模型history消费者。现装298629普通调度9000–12700、ea15500–20300，400187 D6SK完整模块、turn消费者1186550–1195000/1195000–1216000核passiveContext解构、真实thread/inject_items与后续turn/start/addUserMessage。probe执行完整ea/D6SK与原样注入块、本地完整sendChatMessage正常乐观追加及真实WS闭包/inject helper；真实save/records配内存FS，普通0读/0注入，queued和显式context2项/1提交，原版同key只注入一次。builder/provider只源码或fixture，不声称完整模型回合。
- FE028：根全文读hook与完整probe，读Footer275–315/600–635/1050–1138、ModelPicker245–275、routes_official_conversations95–155；现装79584的sU9s50493–53500、32118的yxal63285–65500及mE/HM实际消费前后范围、133982完整Eklu70314–71281均核。原样callbacks/atom内存probe复跑六例，本地HTTP失败与blocked显示high、权威low、accepted=true；成功清draft。原版false/throw清overlay并返回false，成功high。官方账号是扩展入口，本项只比较共有的模型设置失败显示语义，无真实账号修改/React挂载。
- CORE016与旧W8RS1-16：根完整读probe，核guardian config1–125/300–335、service120–185/415–465、runtime615–665；query_terminal215–260、runtime3410–3460和mailbox760–810真实结构error/父通知消费。参考config_toml570–620、config4750–4770、decision145–185、review_request310–355及完整deadline68行。7例复跑：20ms配置仍约90秒deadline、128ms后approved；0也有限deadline，父20ms对照timed_out；省略/default/strict三组真实V2 child均结构too_many_denials并生成要求用户确认的父通知，partial output保留。仅reviewer答复fixture，不执行shell/外部模型。
- 旧W10APP-02预算：根全文读本地sender_evidence及两个Rust参考，核turn_iteration725–765、sender_context235–325、prompt225–260。完整probe读后复跑4例，真实capture/retained/service/reviewer模型输入中中文1207bytes、emoji927bytes、配对助手总922bytes均完整保留；ASCII857bytes正控正常。RustString.len按UTF-8字节过滤，旧报告字符表述不能代替。仅P3预算续证，不重开P1来源认证；active lookup/模型回答fixture，未跑完整admission或跨会话transport。
- DESK016：根完整读两个probe并复跑，核voice1–307/325–485、main752–808、实时handler/command_errors全文、AgentEvent242–244/1935–1955、permission579–596、handler1800–1845/2030–2192、outbox485–495。现装完整eTx UTF-16 3189085–3200851及实际stop callback3574636–3574787已读。真实producer/serializer配内存socket：成功已aclose仍pending、拒绝具体原因也被丢，fake timeout后都失败；HTTP404回退同样，wrapper/HTTP200正控有效；原版真实class/回调正确按promise结算。未跑真实音频/网络/Electron，不将错误回执扩大为后端必未停止。

上述十处均为已证实具体分支的复核；新队列/历史候选继续核验，不混入确认数。所有产品文件只读，现有WIP和旧总账仍由原任务持有。没有当前状态的真实参考截图，不制作伪参考图。

## 第八批提交前校验

- 主表85处：28旧遗漏、2漏子场景、55旧项部分重开；4 P1、78 P2、3 P3。四域为FE28、CORE16及12旧ID子项、DESK16、SVC13，合计85。新队列移侧聊探针仅候选，本批不纳入确认数或提交；早先跨workspace引用候选仍不算确认问题。
- 三域冻结后的coverage：frontend202路径（178 read-not-compared、1 compared、23partial），core236（212全文、24partial），services143（130全文、13partial），desktop466（360 read-not-compared、46resource-reviewed、60partial）；跨域去重988，含参考与跨域片段，不是988文件已全对齐。desktop主分配383中335 read-not-compared、46resource-reviewed、2partial；46资源中31文本全文、3大型文本仅结构检查、12二进制仅资源检查，因此主分配实际文本全文366，不能把“0未记录”写成全量完成。
- 总清单4921仍未核尽。责任域主分配未记录分别frontend1964、core324、services1726、desktop0；跨域覆盖与上述类别不可简单相加成全局剩余。尤其文本已读的其他行为仍需真实参考逐分支对照。
- 所有最新coverage的SHA-256、状态/必填字段/行范围通过；当前55份JSON可解析（含下一批未登记候选），228个真实Markdown本地链接存在，git diff --check通过。新probe均先阅读/核源码再运行；根本轮复跑FE028、Guardian7+4、DESK016，前一上下文已复跑FE027、DESK015、旧LLM01，其余根新probe真实执行有记录，不做无依据重复测试。纯审计不以产品构建代替行为核验。
- 精确提交本审计目录14个既有文件及19个新增已确认probe/结果，共33文件；不纳入已有产品WIP、旧总账、其他任务测试/运行数据或未确认队列候选。开工与提交前cwd/branch/HEAD/工作树/暂存区已核，三域冻结期间继续只读后续，提交后解冻继续。不推送、不创建PR。

## 第九批根独立复核：执行消费者、转移上下文与设置行为

- 开工cwd/branch/HEAD/工作树/暂存区核对为项目目录、任务分支、5017c391、暂存区空；已有产品WIP/旧账本不动。三个agent各域写入明确；本批7处新证据全经根复核，未把候选model_catalog、书签或Hooks混入。
- SVC014：真实内部HTTP/MCP→service两分支→repository append/commit及插件server路由已核。service/mcp/routes/server/turn_notifications已全文，仓储既有全文本轮复读209–425、1234–1280、3162–3320；公开存储不调度。Rust dynamic_tools477–606/692–747/1240–1270；现装400187完整QhQG2298820–2302878、whfw2632622–2633627、KBsB4981841–4982504、follow-up1385886–1388468与协调器1268436–1269580均读；337991工具分发101200–103800/114100附近、创建10300–11800及worktree准备17950–21000已读。真实隔离repo与handlers三例返回成功但0运行时入口/异步task/queue文件，self-send正确拒绝。参考完整生产模块到协调器边界两例验证接受/拒绝，真实用户聊天/外部网络均未运行。首次探针负控code笔误及disposal fixture吞错已修，不记产品问题。
- FE029：完整probe读后复跑，根读Queued451–482、openSide423–508、SidePanel326–451、contextPayload1–185及sendChatMessage结构context消费；原版852088493500–495200完整transfer与645596seW7 2815–8815/10500–13300消费已核。file选段/diff comment两例转移后contextRefs空、backend仅正文，附件正控仍保留；原版完整context+restoreMessage交给真实消费者。未将quotedMessage线索或真实队列删除fixture算作已验证结果。
- FE030：完整probe与Composer869–896/2899–2936、Textarea223–324、RichEditor563–586已读，现装SIrR123723–128205整模块、editor55578–55876方法、852088418550–419450挂载已核。两端原样键盘链复跑：三种非空草稿本地被历史替换，原版保留；空/修饰/本地IME正控有效。原draft可恢复，未声称永久丢失或React/PM界面端到端。
- 旧W4LM-07：完整PAC probe读后复跑4/4，本地proxy295–393/application_network390–430及参考outbound263–302/340–382/675–699、macOS156–179/218–290均核。真实loopback分别应B/DIRECT仍由A收到；静态和首分支正控正确。OS snapshot fixture、Node执行受控脚本期望；无CFNetwork动态执行/外部provider/OS设置修改。
- 旧W8RS1-03：完整GCP probe读后复跑3/3，每例真实simple/stream请求均用ambient/default而不读显式selected。根读gcp80–166/260–325、runtime210–245、command_auth130–181、factory550–600、setup RPC2145–2188；参考model-provider-info189–194、auth300–337、external_bearer105–136、gcp33–64/115–138、account_processor/gcp_setup51–59/153–184；loopback endpoint24–88也独立读取。合成credential JSON/command/响应fixture，不接触Google或真实凭据。
- DESK017：完整probe读后复跑，根读ClearBrowsingDataDialog1–245、runtime接线位置、preload830–843、IPC1694–1717、manager4360–4565及真实Electron clearData/clearStorageData类型13100–13131/20890–20952。现装Pl/lD完整、真实注册3691594–3692804及UI24737745500–48500均读。动态只验证lastHour被换成origin整站调用；旧数据影响明确是原生API合同推导，无Chromium清理或用户数据操作。参考保留timeRange至custom session，不能简单把此字段加到本地不支持的Electron API冒充修复。
- FE031：完整probe与本地RealtimeVoiceOnboardingModal293行全文、Actions185–207/245–264已读，现装6796320–15000真实B/H→两种consumer、i66325254–28625全文、RJ8K28625–33000实际audio分支、673030138600–142550 query/selector/CZ9G已核。复跑Alloy/Coral为200ms三角波，原版对应preview_url进入audio.play，拒绝控制正确。没有真实播放或质量评价，语音设置成功与试听实现分别验证。

源码完整阅读不等于行为全部核尽；所有大文件局部复核保持上述范围，未虚增为整文件全文。没有与本轮具体状态相符的真实UI截图，不创建伪参考图。

## 第九批提交前校验

- 主表92处：29旧遗漏、2漏子场景、61旧项部分重开；6 P1、83 P2、3 P3。四域FE31、CORE16+14旧子项、DESK17、SVC14合计92，本批净增7处证据。旧账本状态没有改写。
- 冻结后coverage：frontend222最新路径（196 read-not-compared、1 compared、25partial；197单区间全文），core263（242 read-not-compared、21partial；234单区间全文），services148（136 read-not-compared、12partial），desktop471（364 read-not-compared、61partial、46resource-reviewed）。跨域去重1041，包含参考、跨域与局部文件，不称1041文件已对齐。
- 主分配未记录：frontend1944/2166、core302/545、services1723/1827、desktop0/383。desktop主分配337 read-not-compared+46resource，文本实际全文368，3大文本只结构检查、12binary资源检查；0未记录仍不代表所有行为/参考分支核完。
- 所有最新coverage SHA、必填字段及已登记范围通过；62份JSON有效，258个真实Markdown本地链接存在，git diff --check通过。第三方公告存在form-feed，行范围按既有Unicode splitlines口径校验，不把bytes.splitlines计数差异误报为越界；正则示例中的括号不是Markdown链接。只读审计不运行无关产品构建。
- 只精确暂存本审计目录14个既有文档/coverage与16个新增已确认probe/结果，共30文件。开工与提交前核对目录/分支/HEAD/工作树/暂存区，保留产品WIP、旧账修改、其他测试/数据与诊断包。三agent冻结写入期间继续只读下一组，提交后解冻；不推送、不创建PR。


## 第十批根独立复核：运行状态、配置归属和持久化消费者

- 开工目录/任务分支/HEAD/工作树/暂存区重新核对，HEAD d56d9e5f，暂存区空；已有产品WIP和旧账本修改保留。三个agent各自独占输出，本批提交冻结只限制审计写入，继续只读后续范围。
- SVC015：service450–514/710–780、实际路由/插件链已核；models已有全文，本轮复读309–420，run_manager1–180/1000–1100/1145–1265/1458–1575、approval_runtime1–110/650–825/1250–1290、TurnWaitState122全文，以及agent_runner6370–6535/6608–6660/6815–6875/6978–7010生产partial提交均读。真实HTTP→wait，真实register和approval_handler，真实partial commit；6例重现运行idle误报、漏交互唤醒、commentary误醒、默认零等待，旧cursor超时正控正常。先前append样本已替换为生产partial提交并重跑。现装337991完整rX/helper46670–60629、分发111141起等待分支与400187完整SqiK2159331–2160728已读并执行5例。Rust dynamic_tools791–1105逐段读取。运行任务和host事件为明确fixture，没启动Agent/桌面窗口或编译Rust。
- model_catalog旧W11RPC-11：完整probe读后复跑6例。本地config551–570/1507–1525、catalog244–301、config_helpers835–878、runtime248–280、definitions1025–1090、factory515–595、draft1–78真实消费已核。reference config2310–2350/4390–4406、thread_manager1100–1132/catalog140–178、provider701–726、manager497–520实际owner与StaticModelsManager均读。A/B/C真实可信配置文件轮流加载，五消费者随最后进程目录变化，删除配置仍残留。无mock生产函数、外部provider或真实用户设置；其余四个旧配置键不重开。
- DESK018：完整probe、desktop store216全文、本地管理页1–180/140–310、helper1–240实际输出可见范围、BrowserPanel719–756、Integration147–153已读；helper中一次截断不计全文。原版main xU/xq/x$/xV1143937–1153403完整、140694 editor21800–24500/manager35000–39700、135964 dispatcher/RFUB7000–11300均核。复跑编辑和JSON导入同步后丢失，新增/删除正控保留；原版实际native.update后新service重读保留。原生session/localStorage/文件系统均内存fixture，未声称原版JSON导入按钮或实际UI测试。
- FE032：完整probe/Banner396全文、后端Hook service217全文、ChatPane610–638、Composer2720–2740、Workbench122–128/440–455、切聊天928–952已核。现装383534全模块约0–7000含W3Gk真实按[host,cwd]key重挂，154206 0–10500的XrsZ实际mutation已读。复跑两种时序：新root配旧key被真实后端AST协程拒绝且0 writes；旧回执短时隐藏新root待审，随后GET恢复。React hooks/JSX/fetch及registry/config-write为fixture，非原生UI、信任绕过或永久隐藏。
- CORE017：完整probe读后复跑三模型主/侧6请求；本地policy130–178、factory678–695/750–775、adapter2990–3045实际策略消费已核。reference models350–395/510–526、client1243–1348/2020–2065/2218–2247、openai_models1140–1168确认Terra的verbosity/priority正常进入请求，即使use_responses_lite仍经同builder；本地两项缺失。Sol和未知模型正控，Terra基础500000/872000目录修复正控保留。loopback真实HTTP/SSE、合成完成数据，没有外部模型、完整Agent或NodeREPL审批消费者，其他metadata仍候选。
- 本域新增全文handoff服务476行和WS实际execute入口已读，服务只返回ready的候选留下一批；memory、浏览器iframe导航候选亦未混入本批。没有相符的真实UI图片，不伪造截图。

## 第十批提交前校验

- 主表97处：30旧遗漏、2漏子场景、65旧项部分重开；6 P1、88 P2、3 P3。四域FE32、CORE17+15旧子项、DESK18、SVC15共97，本批增加5处已独立复核证据。旧总账状态不改写。
- 冻结后coverage：frontend303 records/242路径（207 read-not-compared、1 compared、34partial；208单区间全文），core376/271（251 read-not-compared、20partial；239单区间全文），services177/158（141 read-not-compared、17partial），desktop550/477（366 read-not-compared、65partial、46resource-reviewed）。跨域去重1079，含参考/片段，不代表1079文件已对齐。
- 主分配未记录frontend1924/2166、core296/545、services1716/1827、desktop0/383；desktop主分配文本全文368，3大文本仅结构、12binary仅资源。4921项仍远未核尽，全文和逐参考行为完成分别统计。
- 最新coverage SHA、必填字段、行范围全通过；68份JSON可解析，276个真实Markdown本地链接存在，主表计数/优先级对账通过。第三方form-feed按既有Unicode splitlines口径，行内代码正则不误判链接。只读审计不跑无关产品构建。
- 精确提交本审计目录14个既有文档/coverage和12个新增已确认探针/结果，共26文件；所有临时repo/config fixtures均自动清理。提交前后核对cwd/branch/HEAD/工作树/暂存区，保留产品WIP、旧账修改、他人测试与运行数据。三域提交后解冻继续，不推送、不创建PR。

## 第十一批根独立复核：交接编排、记忆卡权威值、热键生命周期与实时语音旁路

- 本批补记上一会话（`01a246d9` 接续 `01a24523`）在快照 `ef054c79` 上已完成的6项独立复核；对应 `ISSUES.md`（103处）与四域 `coverage.jsonl` 已在提交 `87155817` 落盘，此处补齐主审复核记录与12个被 `.gitignore` 忽略的受控探针/结果文件登记。
- SVC016：主审读取 `routes_app_tools.py:39–67,114–136`、`codex_app_tools_service.py:910–953`、`conversation_worktree_handoff_service.py` 全文与 `ws/handlers/conversation.py:2666–2950,3000–3170`，对照现装 `400187.2ef54b8a93.js` 完整 `QDwu` UTF-16 `[2641670,2655074)`、`DKhY` `[5756518,5762293)`、`f5n5` `[2640879,2641669)`。`probe_handoff_dispatch.py/.json` 与 `probe_handoff_reference.cjs/.json` 确认本地 HTTP/MCP/self 仅返回 `ready` 而0执行、标准 `operationId` 查询返回 none，参考完整编排经执行消费者结算并拒绝 self；前端 agent 已完成独立交叉复核。参考原生 Git、跨 host 与 UI 未声称动态实测。
- FE033：独立读 `ComposerExtendedModals.tsx:70–150,225–280`、`ws-outbox.ts`、`ws/handlers/conversation.py:178–194,3950–4030` 及 `probe_memory_card_authority.cjs/.json`，核对现装 `852088.3d517e9177.js` 字符 `256634–263158` 与 `337991.769b9ee7ca.js` 字符 `162235–162556`。确认既有会话 authoritative `disabled` 时卡片仍按全局开关显示 `enabled`，离线发送失败与运行中后端拒绝（0 writes）后仍保留错误乐观显示；草稿正控有效。仅内存 hooks/store/handler fixture，非端到端 WS/DOM 验收。
- DESK019/020：独立读 `mini-quick-chat.js:247–256,350–470,500–512`、`GeneralTab.tsx:765–835`、`main.js:2184–2190,2669–2701`、`window-manager.js:450–503` 及两份内存探针 `desk019-memory-probe.cjs`/`desk019-memory-result.json`、`desk020-memory-probe.cjs`/`desk020-memory-result.json`；对照现装 `main` SHA `8cf69aecc1b09a8796ae3608ae5843594b2cce7bf2e3a9682527273f20774520` 的 `eta` UTF-16 `[1694629,1695950)` 与 `before-quit` `[4105614,4106506)`。确认显式 `Alt+Space` 被默认冲突回退改绑为 `CommandOrControl+Shift+Space`，以及 `before-quit` 提前注销热键后取消退出未重新注册；窗口、对话框与系统快捷键为内存 fixture。
- CORE018/019：独立核对 `realtime/runtime.py:83–120,164–170,218–219,394–401`、`realtime/transport.py:178–208,303–310`、`app_server/service.py` 实时入口与前端 `realtime-controller.ts:376–389`，全文阅读 `.tmp/codex-src/codex-rs/core/src/realtime_conversation/sideband.rs`（226行）与 `existing_call.rs`（108行），核对 `realtime_conversation.rs:2880–3093` 及 `realtime_websocket/methods.rs:457–498`。复核 `probe_realtime_transport_lifecycle.py/.json` 八组用例：V2 语音打断停了本地播放但未向上游发送 `conversation.item.truncate`（3个控制组正常）；V3 `existingCall` 停止误发 `session.close` 关闭前端自有通话，且 1011 短暂断连直接终结无退避重连。基于 loopback WS 与合成帧，未连接外部语音服务。

## 第十一批基线快照说明与工作树推进记录

- 当时快照（`87155817` 审计部分）汇总主表103处：32旧遗漏、3漏子场景、68旧项部分重开；6 P1、94 P2、3 P3。四域 coverage 当时记录数为 frontend 319/251、backend-core 403/296、backend-services 194/172、desktop 563/478（跨域去重1118路径，含参考与局部，不代表全量对齐）。
- 此后当前分支推进至 `HEAD 14611bba`（合入 `4c67cc42..14611bba` 多批修复提交），使已登记 coverage 中270个路径的内容 SHA-256 发生变化（frontend 78、backend-core 65、backend-services 48、desktop 79）。按 `AUDIT_PLAN.md` 规定，源码变更文件不沿用旧 SHA 覆盖率，已登记的103处差距及历史账本未处理项均须在当前 `HEAD 14611bba` 上重新核对真实代码与验收边界，同时继续推进4921项全量清单的逐文件与真实调用链对照。

## 2026-12-06 并发报告交叉复核与最新版来源调查

- 在 `f75d7ad5` 上重新核目录/分支/HEAD/工作树/暂存区；已存在10个域内审计WIP文件，随后另有两个后端文件并发修改，本批均不夹带提交。三个agent只写新 `cross-review-2026-12-06` 各自子目录，根只改总表验收口径和本日志。
- 独立复核前端4个新增复合项、桌面4项及live后端10项，保留有真实消费者的缺口，撤销或收窄漏读调用者、错误参考、合成fixture导致的过度结论。前端补真实Save/route/Worktree/Diff回调，桌面补真实bridge ACK、viewer拒绝、全量清空后顺序和共享请求守卫，后端7例JWT受控验证。细节及SHA范围见 [批次记录](cross-review-2026-12-06/REVIEW.md)，不冒领原作者全文或整项UI验收。
- 根使用隔离配置的真实Electron+当前Vite源码+真实后端复现两处UI问题：设置轨道231px但侧栏77px、搜索13px；正常模式切换点击被顶栏按钮拦截。首次路径笔误和一次Tailwind工作目录不对已修探针，最终无页面错误/配置警告。所有本次临时目录和进程收尾，无模型回合或用户状态修改。
- 用户追问旧版回流后，根实时ls-remote确认 `desktop-updates=e9a3a17e`，其tree与任务HEAD完全相同；三个agent进一步核合并父树、dist加载、旧参考和精确父子diff。确认3f3e6cda设置比例误植、4b3a9d4f布局补偿被内联覆盖、c8eefb1f撤回父提交菜单shadow/blur；没有整套旧界面覆盖的证据。见 [来源调查](cross-review-2026-12-06/REGRESSION_ORIGIN.md)。
- 原103项仅保留历史修复登记，删除“全部通过UI验收”的总断言；4921全量仍未完成。跨域1181最新路径包含partial/参考，过期SHA与其他作者compared状态不自动核销。本批只提交根2文件和独占新证据，不推送、不创建PR。

## 2026-12-06 B01：连续调用链核查

- 延续 `aff74ba2`，四路核通知、memory、environments和配置约束。新证据写独占 `continuation-2026-12-06-b01/`，不覆盖原四域正在写入的ISSUES/READ_LOG/coverage；统一明确全文未核完参考为read-not-compared，partial只表实际局部读取，不允许把“做过部分比较”重定义成整文件compared。
- 主审读各probe并复跑通知9、记忆4、进程恢复4场景；真实配置查询4组及现装参考审批者过滤器5组另有前端agent交叉复核。3新P2与2旧项子范围详 [B01](continuation-2026-12-06-b01/REVIEW.md)，不以“观察断言通过”冒充功能修复。
- 主审确认memory在claim前截断候选与Rust成功领取计数差异；确认进程恢复的Session级重试与普通RPC不重放必须分开；确认runtime仍保留审批者要求，缺失仅发生API投影，未写成权限绕过。配置双层rules覆写与搜索disabled字段候选保留未确认。
- 收尾发现桌面和浏览器多个新产品WIP；只读核diff并确认通知三函数未变后，在新main.js上复跑。原SHA记录保留，独立新证据见current-source-recheck。未暂存任何产品或原域WIP。
- 用户再次要求每页/每组件/字/按钮/字体/图标与全部harness，已扩充AUDIT_PLAN显式状态验收规则，并启动真实入口的页面/harness防漏索引和设置常规同视口截图。范围索引不计验收完成。

## 2026-12-06 B02：恢复关联聊天与页面/链路续验

- 从关联聊天01a246d9读取原只读授权、已完B01和待收尾清单，核cwd/分支/HEAD4421928f/索引及并发WIP，三个子审分别独占settings-general、page-inventory/page-chains、harness-inventory/harness；根补General源码报告、参考来源完整性与本批汇总。
- 恢复的General13条阅读SHA全匹配；根重读GeneralTab/serviceTierState，沿WS setter与现装默认配置调用链完成JS9+Python3观察。页面子审独立复跑并确认默认owner、66locale与fixture边界，未将ultrafast注入当实际账户授权证据。
- 查看器13例由根及harness子审独立复跑，收窄为同类侧栏实际入口绕过插件偏好；Web拒绝后回旧值且无重试，不再错误声称永远保留新值。补齐qV5Y SHA、修正remote-desktop记录超EOF，SidebarRight旧SHA保留过期并只补当前局部。
- 工具关闭7例根独立复跑；实读runner/transition全文和batch清理区间，对照Rust取消abort+await。裸async-for使关闭延后进入底层finally，普通等待中task.cancel正控正常；不宣称整个取消系统失效。
- 当前真实UI恢复231px/167px；34行5菜单重测。另4项真实设置写入/重启/恢复、实际Enter换行及权限不变验证通过，页面0异常。根查看当前/参考原图，保留参考zoom与历史隔离缺证，不做像素对齐完成断言。
- 仅提交审计产物；gzip保留原始数据字节，未提交整包参考缓存和raw重复JSON。全量4921项仍未完成；页面122条及harness36条不是完成数。详情与当前性统计见B02/REVIEW.md。
