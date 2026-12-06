# 后端服务、工作区与集成入口审计（进行中）

本域从上传解析、附件存储及 LaTeX 编译调用链开始逐文件审阅。逐文件状态见 `coverage.jsonl`；完整阅读但尚未完成两端参考比对的文件保留 `read-not-compared`，不计作已对齐。

## AUDIT261205-SVC-016 — handoff_thread 仅执行预检，无交接执行或后续回合，状态协议也未接通

- **优先级/状态**：P2；两端真实消费者和受控探针确认。旧 `AUDIT261204-W10APP-01` 会话交接执行/状态子项部分重开；区别于 SVC014 的 create/send 回合准入和 SVC015 的运行状态等待。本项不声称普通 UI 交接入口也没有执行。
- **触发/影响**：另一会话绑定到干净 Git checkout，调用 `handoff_thread`，可附 `followUpPrompt`。HTTP/MCP 返回成功与 `status: ready`，但没有创建工作树、改变绑定或提交后续消息；再次查询仍 ready。标准 `get_handoff_status({operationId})` 参数被忽略且查不到操作。用户无法靠此工具完成交接或等待交接完成。
- **本地完整调用链**：内置插件 `backend/plugins/bundled/codex-app-tools/server.mjs:89,217–245,429–436` 将 handoff 交给后端，不在 desktop pipe 分流清单中；HTTP/MCP `backend/api/routes_app_tools.py:39–67,114–136` → `backend/services/codex_app_tools_service.py:910–945`，只读取记录、调用真实 `build_handoff_preflight`、写进程 `_HANDOFF_STATUS` 并返回。`followUpPrompt` 不被消费，`destinationHostId` 只抄入状态；947–953只回读该字典，没有执行者/后台任务/队列补偿消费者。目录219–230与插件90的查询签名是handoffId/threadId，缺operationId/afterRevision/waitMs。目标等于调用者也没有拒绝；该附加差异动态已证，但没有实际移动自身的副作用。
- **已有执行链未复用**：`backend/ws/handlers/conversation.py:2699–2782` 的 UI execute 在预检指纹与运行所有权检查后创建 `_handle_conversation_worktree_handoff_claimed` 任务，实际创建/绑定在2783–3090等分支。该入口与 App tool没有调用关系；原有preflight安全检查可正常阻止无工作区样本，不能用“预检通过”代替执行验收。
- **真实参考**：现装26.1123 `400187.2ef54b8a93.js` SHA-256 `90bd1238254ebca0fc275a885175682f0015d2fbc624953d68968f604b2fbd55`。完整QDwu UTF-16 `[2641670,2655074)` 先拒绝self handoff，确认host/项目/Git/queued composer及运行状态，按来源生成交接计划，发布queued/running后实际启动run；完成后更新目标thread、归档源thread并消费followUpPrompt，失败更新error及step状态。完整DKhY `[5756518,5762293)` 的本机→worktree执行器调用创建/复用工作树、createBranch、Git worker `move-thread-to-worktree`，随后fork/绑定owner并转移展示状态。完整f5n5 `[2640879,2641669)` 按operationId/revision维护状态，查询支持有界等待。这三模块均已实际全文输出阅读，范围末端不含；跨host与to-local执行器本批没有动态运行。
- **本地受控复现**：[probe_handoff_dispatch.py](probe_handoff_dispatch.py)/[结果](probe_handoff_dispatch.json)使用本审计目录下自动清理的真实临时Git仓库、真实ConversationRepository、HTTP/MCP handler及完整preflight。三组（HTTP、MCP、self）均allowed/ready、0 runtime入口/新async task、worktree_count仍1、绑定未变、destination不存在、0 transcript消息；标准operationId查询为none。无工作区负控正确blocked。只隔离鉴权、repo owner查找、用户偏好文件与managed worktree根；未mock preflight/Git快照或仓储逻辑。sys.profile先排除声明模块加载，不把类型定义初始化误计执行。没有操作用户聊天、用户Git仓库或真实worktree。
- **参考受控验证**：[probe_handoff_reference.cjs](probe_handoff_reference.cjs)/[结果](probe_handoff_reference.json)运行完整未改动QDwu/DKhY/f5n5，成功分支调用创建worktree、准备分支、move worker、fork/owner、archive及followUp；worker拒绝时状态error、没有archive/followUp；self在执行前拒绝。Git/native、host/app state、fork/archive/followUp、disposal为明确内存fixture，因此只证明真实编排会调用执行消费者和正确结算，不声称原版原生Git、真实回合、UI或跨host端到端通过。首版模块边界字符串误截断和微任务观察过早均修正于探针，不算产品缺陷。
- **去重/验收**：旧报告61:79/91–95明确要求会话交接，131:13只验证真实repository签名零异常便宣称闭环，没有验证工作树变化/目标thread/后续回合/终态。应通过可用实际执行owner完成准入、交接、错误回滚与状态查询，校验operationId/revision、有界等待和self拒绝；分别核本机及显式启用的跨host分支，保留预检拒绝正控。没有真实状态对应截图，本条提供源码和受控行为证据。

## AUDIT261205-SVC-015 — wait_threads 没有接入实时运行/交互状态，等待及唤醒条件不一致

- **优先级/状态**：P2；两端源码与生产方法受控执行确认。旧 `AUDIT261204-W10APP-01` 的实际等待语义部分重开，关联 W10APP-03，不重复计算 SVC014 的消息准入/执行缺口。
- **触发与结果**：目标已有真实注册运行但尚无 afterCursor，指定非零 timeout 仍立即以 `idle` 返回；真实审批/提问future已登记，快照仍 `needsApproval=false/needsUserInput=false`；若持久cursor没有变化，携带上次cursor会等到超时；运行中的 commentary 部分投影更新 cursor 时，等待反而提前结束。省略 timeoutMs 默认为0，也与参考默认120000不一致。影响是观察方无法据此可靠等到完成或需注意状态。
- **本地调用链与根因**：内置插件 `server.mjs:85,217–245,429–436` 将 wait 送到后端，`routes_app_tools.py:39–67` → `codex_app_tools_service.py:730–780`。`:479–514` 从 ConversationRecord 取不存在的 `status/pending_approval/pending_user_input`，默认 idle/false；record完整定义 `conversations/models.py:309–379` 没有这些运行字段。真正运行所有者是 `SessionRunManager.register/running_task_for`（`run_manager.py:1017–1073`），交互等待由 `approval_runtime.py:697–825` 的真实 approval_handler 登记到 `TurnWaitState` 独立lane。wait既未查询这些owner，也未订阅它们；`:755–766`把任意cursor变化当作ready，cursor仅由消息数/末项ID/updatedAt组成。
- **实际部分投影生产者**：`agent_runner.py:6370–6513` 在回合未结束时构造 `terminal_status=partial, termination_reason=run_in_progress`，经带context_delta的 `commit_turn_projection(partial=True)` 发布；`:6608–6660,6998–7000`等事件入口会请求这条持久化链。`repository.py:1383–1520`会更新transcript和updatedAt；wait未检查partial状态。不能用“正文已保存”推断回合完成。
- **现装 Desktop 实际参考**：26.1123 `337991.769b9ee7ca.js` SHA-256 `7bfeec515fbe39fab6b31f9b5fe054c9df6a2b598a034bfd0a0d1fd93ac1d5be`，工具分发111141起验证targets并以 `timeoutMs ?? 120000` 调用rX，实际host adapter使用 `readThreadActivity` 与 `turn/completed/thread/status/changed`订阅。完整rX及helper UTF-16范围46670–60629：运行中无flag继续等；审批/输入activeFlags唤醒；commentary虽改revision却不满足rQ终止谓词；按host/thread存projection、处理host更换/删除/取消。`400187.2ef54b8a93.js`完整SqiK2159331–2160728负责turn摘要，SHA同SVC014。这里范围为UTF-16且末端不含，不冒称完整bundle核尽。
- **codex-src 对照**：`tui/src/dynamic_tools.rs:791–1105`实际read_thread、ThreadTurnsList和ThreadItemsList读取状态，943–971按ThreadStatus/TurnStatus/activeFlags判定，1093订阅status_updates。普通Active无flag不因为新正文而醒；默认使用MAX_WAIT_TIMEOUT_MS。Desktop和TUI对已交付终态的细节不完全相同，本项只登记两者共有的实时状态/正常运行等待缺口及默认值。
- **受控验证**：[本地探针](probe_wait_threads_runtime.py)及[结果](probe_wait_threads_runtime.json)用真实隔离repo、HTTP handler、完整SessionRunManager注册Event等待任务、实际approval_handler建立审批/输入future、真实partial投影提交。6例含旧cursor无变化超时正控，均符合上述错误/正确边界；完整事件路径若同时落盘改变cursor，可能因任意变化而提前醒，但仍无法报告真实交互状态，不把所有审批都描述为必然超时；未在record上人为伪造status字段。鉴权、仓储owner查找、UI通知为fixture；无真实Agent/provider、WebSocket连接或用户会话。commentary样本直接进入生产partial提交方法，闭包事件调度本轮只读源码，未称整段Agent运行。
- **参考验证**：[参考探针](probe_wait_threads_reference.cjs)及[结果](probe_wait_threads_reference.json)执行完整现装rX/helper/SqiK，host活动数据、订阅事件、promise依赖和ID生成用内存fixture。5例中活动/正文变化等到受控超时，审批与输入事件正确唤醒；省略timeout在25ms时仍pending后显式abort，120000值来自实际源码，未等待120秒或运行真实参考窗口。完成turn payload分支、远程host、用户新输入取消、旧final正文去重等仍待独立核验，不以这5例宣称整项功能已穷尽。
- **旧账与验收**：旧61报告79明确首个完成/需审批/需输入即唤醒；主账1159据Gate131标闭环，但131第13行只证明真实仓储调用零异常，没有运行中或交互等待语义证据。验收需从实际运行owner观察状态，带cursor时仍能捕获新审批/提问；commentary与partial落盘继续等待，真正终态可醒，默认和显式timeout均遵循接口合同。只mock record.status或只验返回结构不能关闭本子项。没有真实界面截图，本条保留源码和方法执行证据。

## AUDIT261205-SVC-001 — LaTeX 编译没有参考实现的文件系统沙箱，旧 W6BE2-02 需部分重开

- **优先级/状态**：P1；当前代码与真实本地编译均确认；关联旧 `AUDIT261204-W6BE2-02`，作为既有安全边界未完全闭合的复核问题，不重复计为全新能力。
- **触发**：用户在本地工作区编译 `.tex`，所选编译器为支持的 pdfLaTeX/XeLaTeX 路径。该文档通过 TeX 文件读取原语引用工作区外、宿主用户可读取的文件。显式 `MINICODE_LATEX_COMPILER=pdflatex` 是现有正常配置；未设置时，当更高优先级的编译器不可用也会进入此路径。
- **参考行为**：Codex Desktop 26.1123 `app.asar` 中 `.vite/build/early-bootstrap-916-a10132c76362bf99.js` 字符 offset `2687324` 的 `codex_latex_preview` 宿主连接，使用独立 permission profile 经 `command/exec` 启动编译；非 Windows 以 `:minimal=read` 为基础，项目与编译器依赖目录只读，编译/缓存目录可写，并限制网络域名。`2691693` 调用打包 `compile_desktop.py --desktop-preview`。该文件 `/Applications/ChatGPT.app/Contents/Resources/tectonic/compiler/compile_desktop.py:34–50,176–196` 在调用者沙箱之内再加 `-no-shell-escape` 和私有 TeX 缓存；这些参数不是沙箱本身。真实构造入口 `3691101` 把 LaTeX 服务接到桌面服务对象。旧版 `.tmp/.../early-bootstrap-916-5cf181a62de3d3c8.js` 的 `2659000–2666000` 同样可读到权限配置、连接、初始化及执行过程。上述 offset 均为解码后的字符位置。
- **codex-src 执行闭环**：`app-server-protocol/src/protocol/v2/command_exec.rs:95–108` 定义 `permissionProfile`；`app-server/src/request_processors/command_exec_processor.rs:202–241` 用请求指定 profile 重新加载有效权限，`:317–328` 将其传给 `codex_core::exec::build_exec_request` 后再启动。不是只有桌面端构造了一个无消费者的权限字段。
- **MiniCode 调用链**：`backend/workspace/api.py:1277–1288` → `backend/workspace/latex_compiler.py:82–161` → `backend/subprocesses.py:188–197` → `asyncio.create_subprocess_exec`。路径验证只限制主 `.tex` 的位置；Tectonic 分支加 untrusted 标记，TeX Live 分支加 `-no-shell-escape`、`openout_any=p`，随后直接启动宿主子进程。没有把编译进程接入已有 sandbox/executor，也没有项目读取白名单。`backend/runtime_env.py:506–530` 清理环境变量，不提供文件系统访问约束。
- **真实验证**：运行本目录 [latex-host-read-probe.py](latex-host-read-probe.py)，使用项目 `.venv/bin/python -B` 调用当前 `compile_latex_file()` 以及机器已有的真实 `pdflatex`。探针只创建自己的 `workspace/probe.tex` 与该工作区外的 `outside-workspace-canary.txt`，二者均位于本审计目录的临时子目录；没有读取真实用户文件。编译结果 `ok=true`，日志出现 `AUDIT-OWNED-READ:MINICODEAUDITOWNEDCANARY20261205`，证明实际越出所传 workspace 读取成功。完整结构化结果见 [latex-host-read-result.json](latex-host-read-result.json)。临时 TeX/PDF/log/canary 均已清理。
- **影响与根因**：打开并编译来自其他来源的文档时，文档的读取权限扩大到宿主用户权限；工作区外内容可进入编译日志或生成的 PDF。关闭 shell escape 和检查最终 PDF 的符号链接，并未限制 TeX 自身的文件读取。
- **旧条目去重/重开依据**：报告 34 的 `W6BE2-02` 已引用参考只读目录白名单与沙箱；报告 120/122 的闭合证据集中在编译标记、临时目录、输出符号链接处理，Gate122 行 13 据此宣称全闭合。当前仍无参考沙箱，且本轮已经真实复现越界读取。保留这些已有修复的有效性，仅重开文件系统执行边界部分。
- **验收**：真实编译过程通过与参考等价的权限执行边界；正常工程内引用和合法编译依赖能读，工程外未授权 canary 的读取被拒绝；编译失败、超时、取消的进程清理与诊断仍正确。不得仅检查参数字符串或用 fake process 的成功返回判定闭合。
- **验证边界**：当前 MiniCode 的受控实际编译已验证；Codex 侧依据桌面源码与打包 helper，本轮没有驱动 Codex UI 或运行其沙箱作双端实测。问题代码 SHA-256：`96501c09b0bf82edc007c0378c5332eefd9a3decb3879b4d7910700071c09ef9`。

## AUDIT261205-SVC-002 — 编辑器 LaTeX 编译仍为单 pass，W10APP-07 的既有编译入口未闭合

- **优先级/状态**：P2；源码与受控实际编译确认；旧 `AUDIT261204-W10APP-07` 的多 pass/既有编译入口部分重开，不计新能力。
- **触发**：机器有可用 pdfLaTeX 和 latexmk，现有配置选择 pdfLaTeX（或编译器发现回退到 TeX Live）；`.tex` 含需再次编译解析的交叉引用，例如前文 `\ref{sec:target}`、后文 `\section{Target}\label{sec:target}`。
- **参考真实链**：26.1123 桌面 LaTeX 宿主 `early-bootstrap-916-a10132c76362bf99.js @2691693` 调用打包 `compile_desktop.py --desktop-preview`。`compile_desktop.py:399–415` 检测到可用 TeX Live 时选择该实现；`:34–50` 复用打包 `compile_latex.build_texlive_command`，存在 latexmk 时由其多轮编译并生成 `.fls` / SyncTeX。本机实际 helper 构造出的命令以 `latexmk -norc -pdf` 开头，并带禁用 shell 的桌面参数。
- **当前实际链**：`EditorPanel.tsx:2798` → `compileWorkspaceLatex` → `backend/workspace/api.py:1277–1288` → `backend/workspace/latex_compiler.py:118–161`，仅启动一次所选 engine。每次调用都重新创建临时输出目录，返回时清除 `.aux`；因此用户再次点击编译也无法利用上一轮辅助文件。`:211–230` 仅按退出码和是否产生 PDF 返回 `ok=true`，不解析 unresolved-reference 警告。另 `backend/services/codex_app_tools_service.py:1370–1377` 同样仍调用此旧编译器。
- **可复用实现已经存在但未接入**：`backend/plugins/bundled/latex/scripts/compile_latex.py:158–199` 包含 latexmk 构造和 fallback，但编辑器 REST 路径不经过它。旧报告 61 `:215–218` 明确把基础 REST 的单次编译作为差距，并要求“复用并增强 backend/workspace/latex_compiler.py 支持多 pass/latexmk”；Gate164b 只校验了插件路径安全修正，不能证明这一编译入口已升级。
- **真实验证**：[latex-multipass-probe.py](latex-multipass-probe.py) 对同一自建文档调用当前 `compile_latex_file` 两次；两次均 `ok=true`，且两次都保留 `There were undefined references` / `Rerun to get cross-references right`。随后使用当前安装的参考 `compile_desktop.build_texlive_command` 生成命令，在另一临时输出目录调用真实 latexmk；日志证明执行了第 1、第 2 轮，最终 TeX 日志不再有 undefined references，辅助文件已解析目标为第 1 节。结果见 [latex-multipass-result.json](latex-multipass-result.json)。
- **影响**：按钮显示编译成功，生成内容中的章节/图表等引用仍未解析；重复点击不能收敛。Tectonic 自带多轮行为并不能覆盖已经支持的 TeX Live engine 路径。
- **验收**：同一真实文档从编辑器入口与 app-tool 服务入口可完成多轮引用解析；诊断和产物属于同次工程编译；已有插件策略被统一使用或落实等价链路；失败/取消时不以旧 PDF 冒充成功。
- **边界**：验证的是本地实际编译函数与参考打包命令 builder + 真实 latexmk，不是驱动参考 Electron UI、自动 discovery 或沙箱的端到端测试。探针首轮因本环境无 PyMuPDF 未提取 PDF 文本，随后改为真实编译日志和 `.aux` 标签证据；不声称做过视觉渲染验收。两次运行中的临时产物均已清理。

## AUDIT261205-SVC-003 — Git fsmonitor 探测覆盖了待测配置，内置 daemon 加速始终关闭

- **优先级/状态**：P2；源码与真实 Git/生产函数复现确认。旧 `AUDIT261204-UNCOV-07`、`W10B3G-06` 的安全保留内置 fsmonitor 性能子项重开，不重开已经有效的禁外部 helper 防线，不计净新增功能。
- **触发**：本地 Git 支持 `feature: fsmonitor--daemon`，仓库有效配置为 `core.fsmonitor=true`，打开 Git 状态/Diff 或其他使用探测结果的操作。
- **参考 Rust 真实链**：`git-utils/src/fsmonitor.rs:49–124` 先查询原始有效配置，再查 Git 内置 daemon 能力；`git-utils/src/info.rs:385–411` 的真实 probe runner 只加 `safe.bareRepository=explicit`，没有提前覆盖待查询的 fsmonitor 值。`:414–430` 在实际 Git 操作才应用探测结果。`status.rs:29–40` 与 `info.rs:712–731` 分别实际消费于状态和 diff；`app-server/src/request_processors/git_processor.rs:11–34` 连接 `git/diffToRemote` 请求。
- **参考 Desktop 真实链**：现装26.1123 `app.asar:.vite/build/early-bootstrap-404-b2ed6611a40f1bee.js` 字符145435起的 `g` 查询配置/能力，145751之后的 `A` 将探针执行为 `["git","-c",safeBare,...probeArgs]`；153175附近真实命令再带 `core.fsmonitor=${Q}`。同包 `.vite/build/worker.js` 字符307121–308100的 `ng/n_` 与300305附近实际命令构造保持相同分工。不是仅有未接线 helper。
- **MiniCode 当前链**：`backend/runtime_env.py:628–637,655–679` 的异步探针和 `:706–715,732–756` 的同步探针都把 `-c core.fsmonitor=false` 放进 `base_probe`，随后用这个前缀执行 `git config --null --get core.fsmonitor`。Git 的命令行配置优先级高于仓库/全局值，因此每次读回自己注入的 false，提前返回，永远到不了 true 的能力分支。`backend/services/workspace_api_service.py:332–348,357–371` 与 `backend/diff/git_integration.py:160–182,196–215` 消费该错误结果。
- **真实验证**：[fsmonitor-probe.py](fsmonitor-probe.py) 在本目录自建临时仓库，使用已安装 `/usr/bin/git`，只设本仓库 `core.fsmonitor=true`。机器确实支持内置 daemon；参考 probe argv 查询得到 `true\0`，而生产同步/异步函数都返回 `core.fsmonitor=false`。关闭配置的控制组也为 false。完整结果见 [fsmonitor-result.json](fsmonitor-result.json)。未修改本项目 Git 配置，未启动任何 daemon 或 hook，临时仓库已清理。
- **用户影响/边界**：已经启用内置文件监视的大仓库在 MiniCode 的这些操作中仍强制关闭它，失去参考提供的安全加速。未做大型仓库耗时基准，不宣称量化的卡顿幅度；远端执行器路径需另审，不扩大本条结论。
- **去重/旧结论依据**：报告11 `UNCOV-07` 的性能项已明确要求保留内置 daemon；报告64 `W10B3G-06` 点名遗漏的消费者；报告67只因这些路径接到探测函数即宣称全闭合；报告71行209又称探测“1:1 移植/已对齐”。本轮证明共同被调用的函数本身会污染自己的测量值，故是既有验收未闭合，不再新增另一张同义功能单。
- **验收**：真实仓库 true+支持能力返回 true；false/外部 helper 路径/能力缺失返回禁用；配置变更后重新查询，保持只读 probe 与实际 Git 执行参数分开；同步、异步和实际状态/Diff消费者均核验。
- **验证边界**：运行了生产 Python 与真实 Git；参考 Rust、Desktop依据源码及其 argv 行为核对，没有编译 Rust 或驱动 Electron UI。

## AUDIT261205-SVC-004 — 归档只读预览中的上传附件被后端统一拒绝读取

- **优先级/状态**：P2；两端消费者源码及生产服务函数内存复现确认。旧 `AUDIT261204-UI13-03` 归档只读预览的附件读取子项部分重开，不计净新功能。
- **触发**：会话中已有上传文档或需从持久存储取回原始字节的图片，将会话归档后进入只读预览，点击文档附件或加载对应图片。附件、归属会话和工作区均仍存在，当前会话连接有效。
- **参考行为与实际消费者**：现装26.1123 `webview.asar` 的 `548889.fb0b8513ff.js` 字符57500–58700把归档页传为 `isReadOnly:K, shouldResume:!K`，保留 transcript；同包 `400187.2ef54b8a93.js` 字符1063587起 `hydrateArchivedThreadPreview` 读取 turns 且不 resume。`407859.5bc662e7bb.js` 字符404179–406679用户气泡仍渲染GL6x上传图片及附件，507722–511350的完整cA消费者可打开上传文件或调用 `B09n.openWorkspaceFile`。后者在400187字符5258889–5266770实际打开预览/读取metadata或委派本地文件打开，没有将归档作为拒绝读取条件；GL6x字符491000附近图片路径还直接消费 `workspaceFiles.getMetadata/readBinary`。旧26.1120同链已核对，见READ_LOG批05。只读意味着不修改对话，不能据此禁用既有附件读取。
- **MiniCode真实链**：`archivedPreviewStore.ts:34–117`获取历史而不取消归档；`ChatPane.tsx:159–169,537–544`传预览会话ID；`MessageList.tsx:1596,1622`向ChatTurn传readOnly；`ChatTurn.tsx:100–122`将其传给历史气泡。`UserMessageCell.tsx:153–175,205–235`的附件按钮仍可操作并携带正确owner，实际经 `openAttachmentPreview.ts:165–235` → `protocol/api.ts:654–675` → `routes_chat.py:512–539` → `attachment_preview_payload`。
- **根因/结果**：`backend/services/chat_api_service.py:918–920`把“会话存在且archived”与不存在等同，直接返回404，尚未调用已具备conversation/workspace复合授权的AttachmentStore。preview与native共用该拒绝条件。`UserImageAttachments.tsx:38–57`使用artifactResourceUrl获取字节；没有内联dataUrl兜底的持久图片同样受raw读取拒绝影响。这里不扩大到所有生成资源或资源列表，它们的UI和参考边界另审。
- **动态证据**：[archived-attachment-probe.py](archived-attachment-probe.py)调用真实 `attachment_preview_payload` / `attachment_native_payload`，同一内存会话、附件和所有权，只将archived从false改为true。未归档两项均成功且内容一致；归档后两项均404、存储读取次数为0。结构化结果见 [archived-attachment-result.json](archived-attachment-result.json)。没有连接真实会话、启动HTTP/Electron、访问真实附件或网络。
- **去重依据**：旧总账UI13-03打勾引用77b报告行16，其证据仅证明解除transcript inert、退出预览和归档标题；没有覆盖后端附件读取。历史77报告明确要求只读仍可查看/复制/翻页。本项保留已修的页面和导航，只补其已启用附件消费者仍失败的具体范围。
- **验收**：归档预览中仍能读取属于该会话/工作区的现有附件文本与原始字节；跨会话/工作区资源依旧拒绝；不需取消归档、不允许通过读取隐式修改历史；同时检查图片加载与文件点击的真实前后端路径。
- **版本/验证边界**：当前服务文件SHA-256 `196de21aa119ca13d4e6488d42116139c9ce102e70ec17575f8c7dcf79d3072a`。参考548889 / 400187 / 407859 SHA分别为 `ead9971d8068ffd91d6cdc61c40dc6f010402597503287636a4a8f1bebde69d5`、`90bd1238254ebca0fc275a885175682f0015d2fbc624953d68968f604b2fbd55`、`a2c6c6367ee0f83fb0634b1dae1769feff9693423909a6ae2067522a0163f31d`。参考偏移为Unicode字符；未运行参考UI，不附概念图冒充截图。

## AUDIT261205-SVC-005 — 会话搜索使用错误的字符坐标，Unicode命中范围偏移

- **状态/优先级**：P2；旧 `BE-THREAD-SEARCH-OCCURRENCES` 的精确匹配范围子项重开。真实REST服务函数和AppServer handler均已在内存复现；未启动传输层。
- **触发/实际结果**：搜索 `😀 target` 中的target，两个入口都返回range 2–8，规范UTF-16应为3–9，现有范围指向` targe`。搜索 `İ target` 时，小写转换把İ扩为两个codepoint，两个入口返回3–9而应2–8，范围指向`arget`。后者即使没有Emoji也会错。
- **参考真实链**：`app-server-protocol/src/protocol/v2/thread.rs:1674–1695` 明确UTF-16 code-unit范围；`thread_processor.rs:3456–3518`实际转交thread store结果。`thread-store/src/local/thread_history/search.rs:411–443`将lowercase匹配映回原始字符，`:447–484`再按 `encode_utf16().count()`生成片段偏移。
- **本地根因**：`conversation_search_service.py:157–192`及`app_server/service.py:7251–7289`直接用lower后的Python索引截原文，又以Python len作为wire范围；没有大小写扩展映射或UTF-16转换。不是仅协议注释拼写差异。
- **影响/边界**：消费规范range的客户端会高亮/定位错误字串，甚至得到越出片段长度的end。当前MiniCode ChatSearch只输出纯snippet、不消费该range，故不宣称已在该UI观察到错位高亮；问题针对真实协议及两个已公开入口。
- **去重/验收**：12/01 backend-review第24行以dab66684核销旧项并声称“精确snippetMatchRange”，未覆盖非BMP及大小写扩展。补齐两种Unicode、片段截断及原字符映射，两个入口输出一致。共用 [search-occurrences-probe.py](search-occurrences-probe.py) / [search-occurrences-result.json](search-occurrences-result.json)；期望按实际参考源码推导，未运行Rust二进制。

## AUDIT261205-SVC-006 — 搜索续页游标不绑定查询，新查询会静默跳过结果

- **状态/优先级**：P3；旧 `BE-THREAD-SEARCH-OCCURRENCES` 的查询游标身份子项重开。触发需要调用方把先前查询的cursor用于新查询，不宣称当前ChatSearch存在这个调用行为。
- **触发/动态结果**：同一消息`alpha beta alpha beta`，先以alpha/limit1取cursor，再以beta/limit1复用。REST和AppServer均接受并从第二个beta（17–21）开始，遗漏第一个（6–10）；全新beta查询能正确找到第一项。
- **参考**：协议thread.rs:1666–1668规定同thread及search term；thread-store search.rs:33–39的SearchCursor持有search_term，`:282–301`实际校验，不匹配返回InvalidRequest；`:234–246`真实分页时保存该身份。
- **本地根因**：`conversation_search_service.py:129–145,199–208`与`app_server/service.py:7235–7242,7294–7302`的cursor仅包含threadId/kind/offset；共用`service.py:203–219`只校验thread和kind。新的query/case_sensitive均未参与身份，旧offset被直接应用到不同结果集。
- **去重/验收**：旧项的游标分页验收仅证明同查询续页，未包含查询隔离；复用旧功能，不新增一种搜索功能。验收应拒绝不属于当前查询条件的cursor，同查询正常续页；不要把原版首批UI不续页误报为本问题。证据共用上述生产探针，0网络/真实会话操作。

## AUDIT261205-SVC-007 — 历史搜索检索Markdown原文，可见词组漏检并命中隐藏链接地址

- **状态/优先级**：P2；旧 `BE-THREAD-SEARCH-OCCURRENCES` 的可见正文投影子项重开，关联FE8-05使用同REST结果，不重复登记入口缺失。
- **触发/动态结果**：助手回复 `Hello **world**. [Link](https://fixture.invalid/hidden-token).`，屏幕上可见Hello world。两个生产入口搜索Hello world均返回0条；搜索只在链接地址中的hidden-token却各返回1条原始Markdown命中。尚未加载历史时，前端实际消费这组结果，用户可能无法找到显示的词组，或跳向没有可见关键词的消息。
- **参考真实链**：thread-store search.rs:311–359仅从可见user及agent message取内容；`:361–397`以pulldown_cmark事件生成正文，保留强调内文字和链接标签、排除格式标记/链接目标，折叠空白；本文件前段真实query限制partial/final可见回答。此结论依据当前Rust执行路径，不把旧报告“也查工具记录”的概括当作参考行为。
- **本地根因/消费者**：`app_server/service.py:139–162`的 `_extract_item_search_text`对agentMessage直接取raw text，无Markdown投影；REST service164–182和RPC7267–7275均实际调用。`ChatSearch.tsx:845–917`在未加载历史时请求同REST、`1122–1134`将snippet列为可点击命中；已加载DOM搜索基于渲染文本，二者语义因此不一致。工具/推理条目的搜索范围另需配合产品查找scope复核，本条不扩大到其全部结果。
- **去重/验收**：旧BE-THREAD-SEARCH-OCCURRENCES以实现文字查找与分页核销，FE8-05以REST接线/水合核销；未核验Markdown可见投影。验收覆盖强调/链接/代码/换行，持久历史与实际可见正文语义一致，同时保留可回跳的turn/item身份。共用上述生产探针；没有启动真实桌面UI或外网URL。
- **本批版本边界**：当前conversation_search_service SHA `0b25feeeca03a853f027449ac40f66c6250048acccbae126005230f3a4a5e574`，app_server/service SHA `6e564f8e17bc2caf46455626e050f88510cbda2b5fdfd9cc24e01c62ce9eeaf0`；完整原始结果含每个入口及自建文本，没有读取用户历史。

## AUDIT261205-SVC-008 — thread/list 的规范来源与关系筛选在 RPC 入口被静默忽略

- **状态/优先级**：P2；旧 `H-APP-THREAD-LIST-QUERY-FILTERS` 的参数接入/校验子项重开。真实 handler 与 serializer 内存复现；未运行完整 RPC 传输或 SQLite。
- **触发/结果**：给有父线程、子线程、孙线程、无关线程及附属线程的同一目录分别传 `sourceKinds:["cli"]`、`parentThreadId`、`ancestorThreadId`、`attachedToThreadId`，四次都得到普通未筛选列表，含无关线程和父线程自身。`includeAttachedThreads:true` 配附属线程标题查询返回空；非空 `originators` 和互斥的父/祖先组合也不报错。参考应按来源/指定关系缩小结果，附属搜索显式包括目标，本地不支持的 originator 与互斥关系应拒绝。
- **参考真实链**：`app-server-protocol/src/protocol/v2/thread.rs:1436–1526` 定义参数；`thread_processor.rs:2790–2865` 拒绝非空originator并将直接子、全部后代、附属关系及IncludeAttached映射为不同store filter，`:6100–6170`将来源/关系交给真实store并后过滤。完整 `app-server/src/filters.rs:1–158` 区分交互来源与子代理类型，不是仅有类型定义。
- **当前根因**：`backend/app_server/service.py:6828–7153`整段handler没有读取以上参数；`:6969–6972`的include_attached仅由自有forkSource/listForks/includedIds控制。parentThreadId只在6880附近被当作forkSource别名保存，普通调用时没有筛选消费者。`repository.py:1035–1055`→`directory.py:585–595`得到默认排除附属的全列表，后续循环也没有规范来源/关系条件。
- **已有正确路径/影响边界**：REST目录的 `directory.py:474–481,496–501,531–540`已处理一部分关系和来源，不能据此认定RPC也生效。探针正控`includedIds:[attached]`能返回附属，forkSource能返回直属复制；本条不否认旧W10APP-14对这两个自有分支的修复。缺口会使依赖规范筛选的客户端混入无关会话或无法找回附属目标，不是授权绕过或后端数据损坏。
- **相同漏参数链的补证**：`useStateDbOnly:true`同样未消费，仍走实际repository→directory.all_summaries→`_repair`。Rust `local/list_threads.rs:244–275`明确走state DB且无DB则报错；本地REST page有该开关。本探针在真实修复边界用异常截停，false/true都到达修复，未执行磁盘扫描、未测性能，不声称发生具体卡顿。
- **去重/验收**：旧12/01总账Batch130以0b67de1f核销query filters，但列举/测试的是cwd/provider/excluded/project/section等。现有`test_app_server_thread_list.py:271–279`虽传sourceKinds/useStateDbOnly，只断言混合provider返回，不使用不同来源及修复边界做负控。复用旧筛选验收，逐项验证来源、直属/祖先/附属、互斥/不支持参数及state-only分支，分页前应用条件。没有把一个遗漏参数计成一个净新增功能。
- **证据**：[thread-list-probe.py](thread-list-probe.py) / [thread-list-result.json](thread-list-result.json)。所有输入ID为合法UUID，生产handler/序列化真实执行，仓库摘要为内存载体；参考期望由源码推导，未启动Rust服务。初版探索夹具缺少ConversationSummary时间参数产生TypeError，补齐后通过，夹具错误不计产品问题。

## AUDIT261205-SVC-009 — thread/list 搜索已命名会话时不再查预览正文

- **状态/优先级**：P2；旧 `H-APP-THREAD-LIST-QUERY-FILTERS` 的搜索谓词子项重开，互参 `H-APP-THREAD-LIST-SEARCH-ROW` 但不否认其name/preview序列化。与SVC008字段未接入不同，此处searchTerm已被消费却只选一个字段。
- **触发/结果**：以useStateDbOnly=true查询，会话标题为Roadmap、预览为needle-preview-472，搜索预览关键词返回0；搜索Roadmap返回1。该预览已存在于同一summary，不依赖历史尚未加载。参考state DB搜索应按name、title、preview的OR谓词匹配，标题存在不能使预览消失。
- **参考/本地链**：Rust `state/src/runtime/threads.rs:1624–1631`真实SQL对三个字段分别instr并OR；AppServer thread_processor及LocalThreadStore传入search_term。当前 `service.py:7052–7056`却将haystack选为非空name，否则才取preview。`_extract_thread_name:454–462`和`_extract_thread_preview:482–494`均有值，生产分支主动舍弃后者。参考该证据限定state DB列表查询，不将它泛化为整个全局全文搜索或任意Markdown语义。
- **影响/旧验收**：已命名后，用户按同一可见预览寻找会话会漏项。旧Batch130的测试只覆盖有名标题和无名预览，没有“有名但只命中预览”；纯标题、provider及分页修复仍有效。验收应保留合法字段的联合语义，覆盖标题仅命中、预览仅命中、二者均命中与默认占位标题；实际其他输入规范按真实参考核对。
- **验证边界**：共用上方真实handler/serializer内存探针，preview_only_matches=0、title_matches_control=1。未驱动桌面UI，没有截图或完整RPC声明。当前service/repository/directory SHA记录在JSON中。

## AUDIT261205-SVC-010 · P2 · 可视化状态的数值 JSON 序列化改变预算判断

- **状态/触发**：净新差距，真实生产保存函数与现装原版模块内存对照确认。组件保存含小数/科学计数数值、大小靠近16KiB限制的合法状态时，HTTP JSON到Python解析后重新序列化，尺寸已不同于原版；合法状态可能保存失败，也可能放过原版超限的状态。
- **实际链**：[visualization-host-handlers.ts](/Volumes/D/MiniCode/frontend/src.v2/chat/visualizations/visualization-host-handlers.ts:165)的updateWidgetState调用saveVisualizationState；[visualization-service.ts](/Volumes/D/MiniCode/frontend/src.v2/chat/visualizations/visualization-service.ts:129)通过JSON.stringify发送；[routes_visualizations.py](/Volumes/D/MiniCode/backend/api/routes_visualizations.py:108)将解析后的state交给VisualizationStateStore.save。[visualization_state.py](/Volumes/D/MiniCode/backend/conversations/visualization_state.py:49)的_json_text使用json.dumps，68行按其UTF-8大小验16KiB；同文件84–85行的交互状态预算也按Python pretty JSON判定32K UTF-16单位。
- **参考**：现装26.1123 `webview.asar:webview/assets/async/400187.2ef54b8a93.js`，SHA-256 `90bd1238254ebca0fc275a885175682f0015d2fbc624953d68968f604b2fbd55`。完整D6SK模块从Unicode字符8923641开始，f校验用JSON.stringify+TextEncoder，h0/T→S→持久store实际消费；SKgO字符2232659–2232893以JSON.stringify(value,null,2).length验证32K，D6SK.xs→m→S消费它。1e-7在JS为`1e-7`，Python为`1e-07`；JS的0.000001被Python缩为`1e-06`，所以误拒和误放均存在，不能以字符串/emoji预算测试证明数值边界一致。
- **受控复现**：[probe_visualization_number_budget.py](probe_visualization_number_budget.py)与[结果](probe_visualization_number_budget.json)读取现装D6SK/SKgO完整模块并执行其真实保存入口，仅schema构造使用仓库Zod、atom/storage为内存替身；本地真实VisualizationSave解析与store.save只替换文件I/O。含1e-7的16384字节状态原版写入1次，本地重算16385并拒绝；含0.000001的16387字节状态原版拒绝，本地缩到16384并写入。整数正控两端一致。
- **交互边界**：同根因还在interaction端点复现32768→32769误拒和32771→32768误放；后者原版/当前前端follow-up schema都会先拒，因此只作协议负控，不宣称当前UI会发送它。当前saveVisualizationInteraction缺实际产品调用，另沿设计调优链核对，不把这一独立接线问题混入尺寸问题。
- **去重/验收**：旧W4GD-13覆盖损坏JSON读取、自愈与绝对路径；未覆盖数值序列化预算。本次表及两份旧总账按数值/JSON/预算关键词核对没有同根因条目。验收须以与JS相同的数值、Unicode、对象预算语义判断，保存/加载/投影一致；保留非法JSON、imageIds和整数/emoji正控。未运行Electron、HTTP服务器或真实会话，不附虚构截图。

## AUDIT261205-SVC-011 · P2 · 可视化内置变体选择的实际消息被丢弃，交互状态保存与下一次输入断链

- **状态/范围**：真实注入脚本、host handler与controller消费者的受控探针确认。按旧W11UI-05可视化交互入口的未验收范围补充，避免另算一套可视化功能；这里只确认`variants`选择，不据此重开已完成的工具栏、下载、轮播与警告。
- **触发与影响**：具有`.viz-carousel[data-active-variant]`的可视化处于活动状态且有合法thread/path身份，用户切换方案后继续问“按我选的方案修改”。界面脚本发出了选择变化，但当前消费者返回成功且丢弃数据，没有保存`selectedVariants`；后续直接发送与队列重放都无法由交互状态得知用户所选方案。作者自行把同一信息写入widget state的额外脚本可以补足，不能据此当作内置链已经实现。
- **本地实际链**：`frontend/src.v2/chat/visualizations/visualization-document.ts:91–95`始终注入`nativeTemplate_b`；`native/visualization-native-templates.ts:5`实际观察`data-active-variant`，调用`__codex_visualization_annotations__`并发送`{type:"variants",selectedVariants:[...]}`，不依赖annotation feature。`visualization-host-handlers.ts:92`转发到controller；`visualization-controller.ts:550`调用`recordDesignTweaks`，217–255只解析平面label/selector/property/after对象，variants没有这些顶层字段，逐项跳过却返回`{ok:true,count:0}`。`visualization-service.ts:134–142`虽定义interaction保存接口，全生产前端检索没有调用者。
- **后续读取能力与实际重放消费者**：`visualization-state-projection.ts:15–17`具备读取服务state/interaction再投影的函数，`backend/conversations/visualization_state.py:131–154`返回已保存记录；`visualization_projection.mjs:67–92`能正确生成带interaction的untrusted_input。排队重放的实际入口`backend/ws/agent_runner.py:5937–5950`重新读取同一owner记录，也不能补回从未保存的选择。普通提交是否调用上述前端读取函数仍单独核验，不能以函数存在当作接线已完成；本项只确认variants上游丢弃与没有保存。
- **原版真实链**：现装26.1123 `236465.a5ba1ba67d.js`（SHA-256 `79fea9a5922a8e6fb60eed18069e464d055829df8c27d273ff51dfee2f01c755`）uB7x协议约4870–6335包含variants；实际callTool字符76100–76600转发`nH.handleMessage`。ex约26500–27800允许variants在annotation feature关闭时进入，eb22936–26226保存selectedVariants；29559–30209生成`{edits:[],selectedVariants}`，30375–30415实际effect在active/有效identity时调用D6SK.xs，93400–93800实际挂载该owner。`400187.2ef54b8a93.js`完整D6SK（8923641起，SHA见SVC010）将interaction记录持久保存，QG按host/thread/path投影为untrusted_input供后续提交使用。
- **探针/边界**：[probe_visualization_variant_context.cjs](probe_visualization_variant_context.cjs)与[结果](probe_visualization_variant_context.json)执行原样内置producer、完整本地host handler及AST提取的controller方法，DOM/存储/传输为内存fixture。warm→cool两次真实producer消息都被确认成功但count=0、保存0、passive context为空；平面旧格式可记录是正控。另执行现装原版完整reducer、真实context builder与save-effect，捕获到warm/cool两个正确interaction保存调用；xs持久层此探针只捕获，其真实实现另已源码核验。把该结构交给现有生产passive projection可正确输出，证明不是下游投影缺失。没有挂载React/Electron、HTTP或模型，也没有读写用户数据。
- **去重/验收**：报告69:97–108及旧W11UI-05覆盖Design Tweak摘要应用条，未覆盖variants持久化/后续上下文；当前controller.test.ts:504–532直接喂平面自造对象，仅验证record/toggle/apply，没有真实模板协议或持久交互入口。经前端agent交叉复核，记“旧功能漏掉的子场景”，关联W11UI-05但不声称这项variants验收曾经通过。W4GD-13损坏JSON自愈、W4FE1-09缓存生命周期与SVC010数值预算均是不同根因。验收应覆盖原生variants新增/更新/清空、active及身份边界，直接提交与队列重放均读到最新选择。

## AUDIT261205-SVC-012 · P2 · WS 对话 Plan 回合仍扣目标预算，预算耗尽时提前结束计划

- 状态：确认；原账本遗漏，关联但不重复旧GOAL-01（原项为AppServer续跑、set校验与资源清理）。本条只覆盖普通MiniCode WebSocket会话；官方代理绑定会先进入另一路径，AppServer已有Plan门控，不整体重开这两入口。
- 触发：features.goals启用、线程已有active目标，实际发送agent_mode=plan。生产UI可达路径为FooterRow458–468切Plan时异步clearGoal失败：catch只toast，setAgentMode仍执行；GoalControls.chain.test163–174明确保留activeGoal与plan共存。setAgentMode及普通发送没有activeGoal排斥，故后续Plan消息进入真实WS链。普通clear成功后已无目标，不触发；TipsBanner直接切Plan仅在空会话挂载，不能泛化到全部历史线程。
- 模式等价核验：sendChatMessage558–586发送agent_mode；command_dispatcher1830–1834/1984–1990规范化并保留；agent_runner1663/4535捕获、传入元数据；loop_session263–283的真实populate_prompt_context将agent_mode=plan映射为collaboration_mode=plan，ContextBuilder4137–4147消费原版Plan指令。探针使用permission=confirm，排除旧只读权限Plan的同名歧义。
- 本地根因：agent_runner4316–4328仅按goals feature创建GoalTurnAccounting，不看捕获/实际turn的collaboration mode；4750也仅feature禁用时清空。loop211–212注册实际turn_usage，411–418每轮调用account，达到budget即设置goal_budget_exhausted/partial并break。goal_runtime125–157/253–300按token增量扣账，无Plan防护。
- 真实参考：codex-rs/ext/goal/src/extension.rs265–276使用input.collaboration_mode调用start_turn，Plan明确clear_current_turn_goal并返回；accounting.rs93–110令account_tokens=false，284–303 record_token_usage和403–409 progress_snapshot拒绝计费，592–600总增量排除Plan；现有tests/accounting.rs47–61也明确该规范。本地AppServer turn_bridge3898/4409–4421已按is_plan_collaboration_mode禁止创建计费owner，证明不是全产品缺失。参考Rust本次仅源码及原有测试审阅，未编译执行。
- 受控证据：[probe_goal_plan_accounting.py](probe_goal_plan_accounting.py)/[结果](probe_goal_plan_accounting.json)执行真实SessionAgentRunnerMixin._run_agent与capture，真实prompt population、GoalTurnAccounting及原样AST抽取的loop注册/结算块。repository、执行环境、官方绑定查找为内存fixture；_run_agent_locked模型主体替换为消费合成UsageInfo。active预算50、60计费token：Plan实际collaboration=plan仍变tokens_used60/status budget_limited，并产生goal_budget_exhausted；Build正控同样正常扣费，关闭feature和无goal两个正控不扣费/不终止。query claim正常释放，无provider、模型、磁盘用户数据、工具或UI操作，不宣称完整回合端到端。
- 影响与验收：计划讨论会消耗本应保留给目标执行的token预算，低预算时被目标限额截停。修复需在真实turn模式确定后统一计费owner，覆盖显式发送模式、持久模式及队列回放；保持Default真实计费。这里只确认token，不把原版独立wall clock语义混报为时间免费。
- 去重：两旧总账及本轮域报告未见同类Plan计费条目；前端责任agent交叉核过clear失败共存及发送门控。图片不适用于此预算状态差异，保留源码与内存结果，不生成参考截图。

## AUDIT261205-SVC-013 · P2 · 普通对话提交未读取已保存的可视化状态

- 状态/触发：真实两端发送生产函数及后端注入消费者的受控探针确认。可视化通过`updateWidgetState`成功保存`modelContent`后，在同一空闲会话普通发送“按我选的颜色修改”；普通请求没有带入状态。队列派发会重读保存记录，不能据此判定普通发送也已接线。本项不要求可视化作者未保存的内容自动进入模型。
- 本地入口：`visualization-host-handlers.ts:165–170`→`visualization-service.ts:123–142`→`routes_visualizations.py:108–121`→`VisualizationStateStore.save`确实能保存状态。`visualization-state-projection.ts:10–18`定义了读取和投影helper，但全生产前端没有调用者；`sendChatMessage.ts:572–612`构造的真实`user_message`没有`passive_context`。普通Composer发送的`allowWhileStreaming=true`仅允许忙时排队，空闲时并不产生`_queued_user_message_dispatch`。
- 后端消费：`command_dispatcher.py:1812–1828`只规范化传入的上下文，不读取已存状态。`agent_runner.py:5937–5963`只在`_queued_user_message_dispatch`时调用`read_visualization_passive_context`，普通分支取不存在的`run_metadata["passive_context"]`。`ws/passive_context.py:24–26`在无context和responseItems时直接返回false；`loop_bootstrap.py:898–899`实际调用该闭包，`ContextBuilder.inject_passive_context:1854–1868`下游可写模型历史，却收不到普通发送的状态。手工协议传入有效context及队列派发是正常正控，不扩大为所有入口不可用。
- 真实参考：现装26.1123的`298629.f334e22e71.js`实际普通start producer `ea`在`start.context.passiveContext`调用`D6SK.QG(scope, managerHostId, threadId, attachments)`；`400187.2ef54b8a93.js`完整D6SK读取已存两个map并投影为成对`untrusted_input`。同包实际turn-start消费者解构passiveContext后，在会话空闲且key变化时先`thread/inject_items`再发`turn/start`/`turn/addUserMessage`，成功后记key避免重复注入。实际producer/注入片段的JS UTF-16偏移和完整bundle SHA保存在探针JSON；根另读实际普通start调度与后续请求消费者，不仅核对接口定义。
- 受控复现：[probe_visualization_regular_submission.py](probe_visualization_regular_submission.py)/[结果](probe_visualization_regular_submission.json)。本地执行完整真实sendChatMessage模块，正常乐观追加用户消息及awaitAdmission，截在内存发送边界；不是skipLocalAppend专用路径。真实store.save写内存文件map并读回，真实JS投影生成2项。原样WS闭包+真实持久化注入helper：普通command读store0次、注入0、提交0；queued对照读1次、注入2、提交1；显式context对照注入2、提交1。原版执行完整ea和D6SK模块，再执行原样实际注入块，生成并注入2项，同key重复只注入一次。
- 验证边界：两端UI/store/权限/附件依赖为内存fixture；本地builder和repository的I/O为替身，真实context builder只做源码核对，没有完整模型回合。无网络、真实用户文件、React/Electron或界面截图。初次误用系统Python3.9无法导入datetime.UTC，切到项目`.venv`后全部断言通过，环境错误不记产品问题。
- 去重/验收：两旧账本未覆盖普通发送读取链；W4GD-13只涵盖存储损坏和路径，W11UI-05是可视化操作界面，SVC011是内置variants从未保存。本条以已成功保存的widget state为前提，是独立的净新遗漏。验收应从真实widget保存→空闲普通提交→模型历史贯通，并保留host/thread所有权、队列最新重读、相同key去重及状态更新后重新注入。

## AUDIT261205-SVC-014 — 跨会话创建和发消息只写历史记录，返回成功却没有启动或提交回合

- **优先级 / 状态**：P1；旧 `AUDIT261204-W10APP-01` 的实际执行子项部分重开。当前插件、接口、祖先防护和仓储调用确实存在；本项只重开已接受消息到真实回合调度的缺口，不计净新功能。
- **触发 / 影响**：通过已安装的 `codex_app` 工具创建聊天并给出初始任务，或向已有空闲聊天发送后续任务。接口返回新 threadId/directive 或 `delivered: true`，公开历史出现用户消息，但接收方没有回合准入、执行任务或队列命令，因而不会按工具结果所称开始工作。忙会话同样没有向运行时传递 steer/queue；本次动态用空闲隔离会话，忙态仅源码结论。
- **MiniCode 真实入口**：`backend/plugins/bundled/codex-app-tools/server.mjs:217–245,434–454` 把这两个工具交 `callBackendTool`，不在 `DESKTOP_PIPE_TOOLS` 中。`backend/api/routes_app_tools.py:41–68,105–130` 的内部HTTP与Streamable HTTP MCP都直接调用同一service。`backend/mcp/codex_app_tools.py:57–74` 的TUI适配器也直接转发；本项不假定该适配器已经注册到真实TUI。
- **根因 / 存储边界**：`codex_app_tools_service.py:783–881` 仅 `create_conversation` / `append_transcript_message`，之后直接返回成功及 `turnToolOutput`，没有调度、任务创建、运行时或IPC调用。仓储 `repository.py:1234–1277` 只投影、提交、缓存；`:3162–3181` 明确公开transcript不是执行恢复日志。`turn_tool_output`被公开投影过滤，仅返回给工具调用者，不能作为已经送入接收方admission的证明。正常WS队列位于 `run_manager.py:263–285` / `DurableUserMessageQueue`，这条工具链不经过它，也不存在从公开transcript自动唤醒模型的消费链。
- **Codex Desktop 实际行为**：现装 `webview.asar:webview/assets/async/337991.769b9ee7ca.js` 字符114100附近工具分支调用 `QhQG.d`。`400187.2ef54b8a93.js` 完整QhQG（2298820–2302878）调用whfw（2632622–2633627），后者实际 `sendFollowUpMessage`；该方法内部完整函数1385886–1388468先resume，再把 `toolOutput` 放入start/steer请求并调用 `turnCoordinator.sendPreparedMessage`。1268436–1269580的协调器继续 `submission.submitPrepared`，只有sent才返回turnId。创建分支337991字符101200–103800调用实际Nw；10300–11800的创建消费者执行 `manager.startConversation`，结果有firstTurn接受状态，不把新增历史记录当作任务已启动。以上字符偏移按UTF-16 code units、end exclusive。
- **codex-src 实际行为**：`.tmp/codex-src/codex-rs/tui/src/dynamic_tools.rs:477–606` 创建/注册背景线程后调用start_turn；`:692–741`发送先resume/注册再start_turn；`:1240–1269`实际发送 `ClientRequest::TurnStart`，`TurnToolOutput`作为请求字段送入接收方，而非只存一份公开用户消息。
- **动态证据**：[本地探针](probe_cross_thread_dispatch.py)及[结果](probe_cross_thread_dispatch.json)执行真实HTTP handlers/service/仓储，在本审计目录创建后自动删除隔离库；HTTP send、MCP create、直接TUI adapter send三例都报告成功、真实append被调用，但调用追踪中运行时入口为0、新异步task为0、持久队列文件为0、context_snapshot为空。保存后的消息不含turn_tool_output。self-send负控正确拒绝，说明不是把全部工具当作无实现。
- **参考受控对照**：[参考探针](probe_cross_thread_reference.cjs)及[结果](probe_cross_thread_reference.json)加载现装完整QhQG/whfw/KBsB模块并执行真实follow-up准备函数，两个场景均把同一结构化toolOutput送到协调器边界；接受返回threadId，准入拒绝向上传递错误。host/history/telemetry/disposal和最后协调器接收器为内存fixture，未启动真实聊天或外部模型；创建和协调器下游只作源码核对。没有发送任何用户真实消息，也没有Electron端到端或UI截图。
- **去重 / 旧闭合不足**：报告61对W10APP-01明确要求创建异步启动与turnToolOutput真实投递；Gate131:13只验证真实repo签名调用零异常，却在15行宣称全栈闭环，没有验证接收方实际运行。此次按原项执行子场景重开，不与FE027引用提交时序、Guardian sender预算或原生多agent mailbox混为一项。
- **验收**：真实工具入口调用已有回合准入/启动/steer或队列消费者；空闲聊天收到任务后执行，忙聊天按规范接收；结构化授权来源随实际admission进入接收方，失败/取消/未知结果有准确回执和恢复语义。仅检查threadId、历史记录或函数无异常不足以关闭本项。

## 继续核对的范围

- 文档解析与附件存储全文已读，上传入口、资源访问、原文重取、provider 原生附件及 Desktop UI 的参考链仍在比对，不能据此宣称这部分全对齐。
- LaTeX 编译器发现、项目主文件、缓存/版本、编译结果状态与参考差异继续核对并查重；未证实候选不混入确认问题。
