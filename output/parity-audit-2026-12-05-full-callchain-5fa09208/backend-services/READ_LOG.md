# 主审后端服务逐文件阅读记录

## 批次 01：文档、附件与 LaTeX 编译

- 完整阅读：`backend/documents/{__init__,parsers,service}.py`、`backend/attachments/{__init__,store}.py`、`backend/artifact/{__init__,media}.py`、`backend/workspace/latex_compiler.py`、`backend/plugins/bundled/latex/scripts/detect_tectonic.py`、`backend/tests/test_workspace_latex_compile_api.py`、`backend/__init__.py`。
- 逐段阅读且保留 partial：`backend/services/chat_api_service.py:560–770`，`backend/workspace/api.py:1250–1305`，`backend/subprocesses.py:1–270,420–550`，`backend/runtime_env.py:1–180,385–555`，`backend/atomic_io.py:1–90`。
- 读取依据：文档先由 `ingest_uploaded_document` 解析为安全显示文本、保留原始 Base64，再分别存 ArtifactStore 与 AttachmentStore；附件访问按会话/工作区复合授权，包含草稿提交、撤销与引用共享链。已阅读这些分支，尚需继续追上传路由/资源读取的参考实现，不能只凭内部自洽标记对齐。
- 已验证旧问题相关修复仍在：DOCX 解压真实字节预算与嵌套节点上限、XLSX 坐标保留、非文本降级、ZIP 成员截断警告、附件草稿删除/清理路径存在。这里只确认读到实现，不代替完整运行验证。
- 参考全文：当前桌面打包 `Resources/tectonic/compiler/compile_desktop.py:1–531`；参考片段：26.1120 bootstrap `2652000–2674000`（LaTeX 服务、编译队列、沙箱 RPC、诊断、SyncTeX、清理），26.1123 内存读取并复核宿主构造与相同执行路径。
- 本批确认 `AUDIT261205-SVC-001`，对旧 `W6BE2-02` 的文件系统执行边界部分提出重开；使用真实 pdfLaTeX 和自建内容复现，仅保留脚本和 JSON 证据，不修改产品代码。
- `test_workspace_latex_compile_api.py` 完整审阅：现有成功/失败测试使用 fake process，没有覆盖实际 TeX 文件系统读取边界。未运行该测试套件，不将源码阅读写作测试 PASS。
- SHA 与实际读取范围见 `coverage.jsonl`。全文阅读状态先保留 `read-not-compared`；个别确认 issue 不意味着该文件所有行为均已对账。

下一批：LaTeX 编译器发现/结果状态、上传入口与 ArtifactStore 全文、关联真实参考链；继续主清单其余服务与集成入口。

## 批次 02：存储全文与跨端编译链

- 完整读完 `backend/artifact/store.py:1–1226`：metadata schema、不可变 ID、分离内容/sidecar 原子发布、owner grant、共享/删除、读时复核、LRU、TTL 后台任务及 shutdown/flush。源码已有说明与实现不一致的注释尚不作为功能差距；真实资源消费者/原版生命周期继续追踪。
- 读取 `backend/plugins/bundled/latex/scripts/compile_latex.py:1–260`，保留 partial；`backend/services/codex_app_tools_service.py:1360–1425` 保留 partial。
- 新增参考 Rust `command_exec_processor.rs:110–344` 与协议 `command_exec.rs:1–150`，确认 Desktop profile 真正进入执行请求，补全 SVC-001 证据。
- 新增 SVC-002：W10APP-07 的编辑器单 pass 编译入口仍未升级。真实自建引用文档对当前编译函数调用两次均不收敛；参考打包 builder 的实际 latexmk 命令运行两轮，最终诊断和标签解析成功。
- 探针仅持久化代码与 JSON；临时 fixture 已清理。最初 PDF 文本提取依赖缺失已如实记录，最后证据为编译日志/辅助标签，没有把依赖失败称为产品错误。
- 根清单追加 root/build/scripts/tests/workflows/docs/prototypes/extension 代码与资源；不把用户运行数据 `data/` 或诊断压缩包计作产品源码。新增项均 pending，不虚增已读数。

## 批次 03：上传/原始资源、基础运行时与 fsmonitor 实际探测

- 继续补齐全文：`backend/plugins/bundled/latex/scripts/compile_latex.py:261–455`、`backend/subprocesses.py:271–419,551–592`、`backend/atomic_io.py:91–359`、`backend/runtime_env.py:181–384,556–1047`、`backend/services/chat_api_service.py:1–559,771–1079`；与前批 ranges 合并后这些文件均已全文阅读，但其全部参考行为尚未逐一对齐，保留 read-not-compared。
- 新增完整阅读：`backend/services/artifact_service.py:1–121`、`backend/services/conversation_resources_service.py:1–279`、`backend/conversations/visualization_resources.py:1–56`、`backend/conversations/thread_resources.py:1–373`、`backend/api/routes_chat.py:1–769`。具体阅读上传 owner 预留、取消后等解析线程写完再删孤儿、原始附件 HTTP及 Range、资源目录/队列保护、REST运行/权限装配、PR/worktree引用身份及分页；尚需参考 attachment/资源清单/归档消费者对账，不能仅以函数已存在称完成。
- 新增局部：`backend/services/workspace_api_service.py:300–395`、`backend/diff/git_integration.py:120–225`，保留 partial。
- 新增参考完整阅读：`git-utils/src/fsmonitor.rs:1–129`、`config/src/shell_environment_policy.rs:1–173`、`protocol/src/shell_environment.rs:1–337`、`git-utils/src/status.rs:1–83`、`app-server/src/request_processors/git_processor.rs:1–36`。参考 `git-utils/src/info.rs:315–445` 局部；已补读工具输出曾截断的 shell_environment 后段，不把截断计为已读。
- 确认 SVC-003：真实 Git 仓库证明同步与异步 fsmonitor 探测提前覆盖配置，虽接线但始终关闭内置 daemon；补上现装 Desktop bootstrap/worker 与 Rust实际消费者，并对旧 UNCOV-07 / W10B3G-06 / 报告71的闭合结论明确限定重开范围。
- 现装 Desktop Git 参考从 app.asar 内存读取，没有运行真实窗口；probe仅创建/清理本审计目录临时仓库，未改项目 Git 设置。环境策略的更多 Windows/path/profile/配置消费者仍在继续对账，不将相似实现当作整文件通过。

## 批次 04：认证、请求模型、目标附件与工具注册

- 已逐段完整阅读 `backend/api/auth.py:1–585`、`backend/owner_scope.py:1–258`、`backend/api/models.py:1–418`、`backend/services/goal_attachment_service.py:1–480`、`backend/services/tool_registry_factory.py:1–445`；tool_registry_factory 最后段输出截断后已补读374–445。保留 read-not-compared，不能因为鉴权/模型/工具存在就宣称完整参考对齐。
- 跨域只读全文 `frontend/src.v2/chat/archivedPreviewStore.ts:1–153`：归档预览会读取并缓存历史消息但不解档。后端 raw attachment 拒绝 archived 与前端实际点击/图片消费者还在继续追踪，尚不登记为确定差距。
- 对照当前 webview `400187.2ef54b8a93.js` 字符5346953附近完整rDNP目标附件模块，实际包含物化、解析、4000 codepoint限制、目录/URL及失败清理调用者。完整源码已读不代表跨端全部边界已完成对账。
- 补读 Rust `git-utils/src/info.rs:712–745` 的真实 diff_against_sha 消费者，确认probe结果进入diff和untracked实际命令；SVC-003证据链补齐。
- 各域新问题的独立复核片段写在根REVIEW_LOG，不冒充这些跨域大文件已全文阅读。后续继续归档附件实际入口、API装配及主清单待审文件。

## 批次 05：启动装配、存储/维护与归档附件消费者

- 完整阅读 `backend/__main__.py:1–71`、`backend/main.py:1–728`、`backend/services/conversation_goal_service.py:1–146`、`backend/api/routes_storage.py:1–84`、`backend/services/storage_settings_service.py:1–672`、`backend/services/file_disk_usage.py`、`backend/api/routes_general_maintenance.py`、`backend/api/static_files.py`、`backend/api/status_gzip.py`、`backend/services/general_maintenance.py:1–228`、`backend/bootstrap/app.py:1–1356`、`backend/api/routes_health.py:1–396`、`backend/api/_state.py`、`backend/services/health_service.py:1–202`。bootstrap 首段和 general_maintenance 尾段曾截断，已分别补读1–60与210–228，再计全文。
- 跨域只读全文 `openAttachmentPreview.ts:1–501`、`UserImageAttachments.tsx`、`UserMessageCell.tsx:1–383`、`artifact-resource.ts:1–144`、`previewRequestScope.ts:1–86`。UserMessageCell 尾部及 artifact-resource 已补齐截断。保留 read-not-compared；局部 ChatPane150–225/530–558、ChatTurn1–150、protocol/api654–695 仍为 partial。
- 启动侧追踪 API 注册、存储迁移、鉴权与 shutdown 装配；维护侧读到统计、保留策略、数据库清理与文件占用统计，尚待参考每一分支对账。不能用入口已读或启动成功代替全功能核对。
- 归档附件链：归档预览保持 archived 状态，普通用户气泡仍渲染附件；附件按钮实际调用 preview API，图片可走 owner-scoped raw。后端 `_session_attachment_payload` 将 archived 一律拒绝，正在以相同所有者 fixture 作归档前后对照；正式结论另记问题报告。
- 真实参考26.1120：808229字符32000–33400/46935/69696、49792字符1049593起完整归档hydrate；728869的UVLr/a9/turn消费者；407859字符391866/403258及GL6x494257起，附件cA510520–513887完整读到workspaceFiles/openWorkspaceFile路径。现装26.1123对应548889/MNLB100000–102485、400187/hydrate1063587、407859用户附件404179–406679与cA507722起及FbaP118155–121755、13835/FbaP74356完整模块，均未以只读状态禁用读取。偏移是解码后字符，未运行参考Electron UI。
- 以上22条coverage的哈希在登记时重新读取，均与开工清单相同；完整阅读由前一上下文的逐段工具输出完成。仅做哈希校验没有被当作新阅读。其他域新增问题仍需独立复核后进入主表。

## 批次 06：会话持久化、恢复、检索与元数据发布

- 全文读22个文件：conversations下import_export、message_sources、context_delta、compression、projection_log、transcript_projection、transcript_index、read_state、search、sidebar_order、turn_environment_state、__init__；services下session_restore_service、session_inspect_service、conversation_projection_service、conversation_search_service、conversation_directory_service、thread_metadata_service、thread_pull_request_service、workspace_history、runtime_control_service、command_target。具体长度/SHA见coverage；后三个被截断模块已重新完整输出后才计数。
- 读到导入身份重建与owner资源共享/回滚、zstd单frame校验/原子发布、projection与checkpoint偏移、页游标和可见搜索、read receipt版本、session恢复游标/模型归属、PR原host执行及sidebar项目身份。这里只记录实际阅读；参考各分支还未全部对照，保留read-not-compared。
- 真实参考全文 `thread-store/src/local/thread_history/search.rs`：持久lineage逐段扫描、pageSize+1提前停止、查询绑定游标、只查可见用户/partial/final正文、Markdown投影、lowercase到原始字符映射、UTF-16片段范围。另读app-server thread_processor3456–3524、协议thread1650–1705实际消费者。
- 当前AppServer service139–162/198–219/1123–1268/7218–7310及ChatSearch1–155/845–919仅partial。发现Unicode匹配范围、查询游标身份和Markdown显示文本的差异，正用真实两个入口的内存样本核验；未完成前不混入确认问题。旧BE-THREAD-SEARCH-OCCURRENCES为后端对应项，前端FE8-05显示范围另由前端agent核对，避免重复计数。

## 批次 07：搜索差距确认、会话模型与目录续读

- 上批搜索探针已经执行：实际 conversation_search_occurrences_page 和 handle_thread_search_occurrences，两入口均复现 Unicode/UTF-16 范围错位、错误查询游标被接受、原始 Markdown 与可见正文不一致。登记 SVC005–007 为旧 BE-THREAD-SEARCH-OCCURRENCES 三个验收子项，其中误用旧游标须调用方触发，优先级 P3；当前 ChatSearch 不消费返回 range，不能声称已经看到该 UI 高亮错误。探针与 JSON 已留存。
- 补齐全文 conversations/models.py:281–539、directory.py:276–653，与此前已读前半合并后为全文。目录中 FTS stale revision 同步、长/短查询分支、分页排序、section/attached/ephemeral 过滤、库存增量和侧栏顺序均已阅读，参考逐分支对照仍待完成。
- 跨域只读全文 threadCatalogSync.ts:1–225、revealConversationMessage.ts:1–128、provider_text_projection.py:1–259，分别用于 DESK009、FE015、CORE009 独立复核。ChatSearch 追加845–960/1050–1140，仍 partial。其余大文件只读片段写在根 REVIEW_LOG，不虚增全文覆盖。
- 根复核 FE015 读取现装898327字符260300–265200、778273字符3200–7900、400187字符4971580–4982000、544865字符15300–18100，实证原版整批搜索结果进入同一导航/水合。参考同样不续 cursor，且不消费 snippetMatchRange，因此未将这两点误报前端差距。
- CORE009 的真实 SSE adapter/生产投影 probe 与 DESK010 完整生产模块内存 probe 已读后复跑；结果与保存记录一致，范围见根 REVIEW_LOG。没有启动真实 Agent、Windows 更新或参考 UI。

## 批次 08：持久化与公开投影全文、thread/list 实际筛选链

- 已逐段完整读 public_projection.py:1–1574、repository.py:1–4299。前者覆盖任意JSON/媒体预算、tool/MCP/来源投影、消息块、turn error/diff、分页及会话公开元数据；后者覆盖创建幂等、复制/合并、消息更新/准入、projection提交、元数据/资源、manifest代际/CAS、锁、删除墓碑、压缩文件读取、损坏回退、旧格式恢复、索引和标题。public_projection首段截断部分补读1–45后才计全文；参考尚未逐分支核尽，状态均read-not-compared。
- AppServer thread/list完整handler及helper/serializer局部已读，service整文件仍partial。本轮参考完整filters.rs158行、协议thread1430–1595、thread_processor2752–2915/6069–6175、state threads1540–1665和LocalThreadStore list1–120/227–307。REST目录有部分能力而RPC独立实现漏接，不能以另一个入口覆盖。
- SVC008通过真实handler/serializer+内存摘要复现规范来源/关系参数无效，并在真实repository→directory修复边界证明useStateDbOnly同样未消费；SVC009确认已命名会话漏搜preview。includedIds/forkSource及纯标题正控有效。使用合法UUID，没有真实会话读取、网络、SQLite写入或磁盘修复；脚本/JSON留存于本域。
- 旧test_app_server_thread_list仅读1–120/240–292，未执行测试。旧Batch130筛选与搜索行修复继续有效，本轮只重开未验证的规范筛选/联合搜索子项。其它已读持久化行为继续沿参考链核对，不自动转为compared。

## 批次 09：可视化状态、输入投影与第五批交叉复核

- 全文读 visualization_passive_context119、visualization_state187、visualization_projection声明66/实现165/CLI6、untrusted_app_input376、thread_sections427、visualization_service244、routes_visualizations131、ws/passive_context74及前端projection18。首次合并输出中state/passive与thread_sections中段有截断，已单独补齐后才记全文；实际行数以coverage为准。上述文件全保留read-not-compared。
- 现装400187的D6SK实际模块（字符8923641起）已完整读取，核对16KiB状态预算、32K交互上下文、两种host/thread键、100项独立上限、owner/path检查、附件去重、131072字节被动投影及失败返回。SKgO字符2232659–2232893全文、992878的Nh13字符716696–716907和waIq字符723287–724640全文已读；Python数值JSON序列化与JS边界、路径规范化依赖和全部输入重放仍待逐一比较，未立未证实问题。IhIa只读2168009起首段，不计整个模块已读。
- 跨域完整读useConversationSearch/conversation-search/workspace-prs/provider_follow_up以复核FE016–021与CORE011；其余局部UI/API/核心/插件helper链只在根REVIEW_LOG逐范围记录，不冒领大文件全文。CORE010–012、DESK011–012及FE019–021探针均读后运行或复核实际参考后确认，无外部网络、真实远程评论/合并、插件安装或用户数据写入。
- 继续核可视化的真实读取/队列/重放消费者，以及thread sections与其他服务；本批新问题归各责任域，根没有重复编号。

## 批次 10：数值预算确认与第六批交叉复核

- visualization_state已读全文重新核49–89/145–187；host-handlers135–177、visualization-service35–68/90–153、routes90–131实际保存消费者逐段读取。前两文件本域只计partial，不因引用跨域agent全文记录而冒领全文。SVC010以完整现装D6SK/SKgO模块及真实本地保存函数内存对照确认，六组包含双向预算偏差、整数正控与当前UI先拒的interaction负控。完整probe已读后复跑。
- 根继续复核CORE013/014、无效记忆引用旧子项、FE022–024、DESK013，两端范围和受控验证边界详根REVIEW_LOG。只有实际显示完整的范围才计全文；本批未将大文件的局部issue核验升级成全文件已对齐。
- 原版可视化变体、设计交互状态保存及其实际提交/重放链继续追踪，尚未成项。没有当前状态真实截图，源码与内存行为证据明确标注，不把探针当作UI端到端验收。

## 批次 11：方案选择真实消费者、目标与记忆服务

- 完整逐段读取 memory_read/reset/settings、conversation_permission、review_delivery、goal_runtime及两份goal提示、approval_diff、diff、draft_model_selection、permission_content/rules、computer_use_controls、ws/handlers/memory；conversation_goal为已有全文记录，本批复读未重复计数。状态保留read-not-compared，各分支参考仍继续核对。
- 前端 visualization-service/host-handlers/document/owned-sender/production-owner全文已读；controller1–310/470–558、OrdinaryVisualizationFrame195–233/290–344仅partial；native templates仅第5行的nativeTemplate_b解码脚本全文，其余模板不计阅读。composer-edit-history47行全文用于FE026交叉复核。最新service/host记录保留SVC010与SVC011两个历史关联。
- SVC011：实际nativeTemplate_b producer发variants，经真实host/controller得到count0/无保存；原版现装236465实际schema、reducer、builder和effect保存selectedVariants，400187 D6SK实际存储/投影实现已读。探针两端保持边界，原版xs仅捕获调用，正确记录的本地下游投影正控有效；没有执行真实React/Electron/HTTP/model。归旧W11UI05漏子场景，不声称旧报告验收过variants。
- 参考 ext/goal/src/accounting.rs691行已分段全文读完并补齐截断；app-server/request_processors/memory_status.rs全文64行已读。目标参考Plan不计费与本地WS入口候选、普通可视化passive_context提交接线仍待等价入口验证，暂不计确认问题。AppServer目标计费已有Plan门控，不能泛化成所有入口错误。
- 其余goal测试和大文件仅读片段，未计全文。第七批FE025/026、CORE015、DESK014的根独立复核范围和验证见REVIEW_LOG，参考bundle仅实际范围，不把读取若干模块算整包完成。

## 批次 12：Plan计费、普通可视化提交与第八批交叉复核

- 补记上一上下文已逐段全文读完的official_agents/session_store、ws/turn_settings、agent/loop_session、test_goal_permission_chain、ComposerTipsBanner、useDesktopPreferences、Rust thread_store_builder、first_byte_waiter共8文件。另全文读sendChatMessage877行、useOfficialAgentSelection158、ws/handlers/realtime62、command_results30、guardian/sender_evidence170，以及参考sender messages78/sender evidence47/deadline68。逐文件SHA/实际EOF见coverage，保留read-not-compared，不把某个问题的证据当整文件已经对齐。
- SVC012确认真实agent_mode=plan经populate转collaboration_mode=plan仍创建目标计费owner；实际UI触发限定为clearGoal失败后active目标共存。真实WS捕获/计费与合成60token对照，Plan/Build都耗尽50预算，feature off/no goal正常。参考extension/accounting门控及本地AppServer正确分支已核，不重开全部目标功能。
- SVC013以已保存widget state为前提，完整真实sendChatMessage运行至内存发送边界，无passive_context；普通WS闭包不读保存记录，真实inject helper返回空。queued/显式context对照能提交2项。现装原版普通ea完整producer、D6SK完整模块及真实注入消费块执行验证，首次注入、重复key不再注入。普通调度与随后turn请求源码也已读，范围见根REVIEW_LOG。不是上批variants未保存的重复问题。
- 根复核FE027/028、DESK015/016、旧LLM01、CORE016及两个Guardian旧子项；大文件仅实际片段记在根REVIEW_LOG，没有虚增全文。新增探针只写本审计目录；有些内存fixture使用生产QueryEngine，仍未执行外部模型、真实用户会话或UI，不把它写成端到端。
- 可视化probe首次用系统Python3.9触发datetime.UTC导入错误，改项目.venv后通过；WS取消probe早期清理竞态由责任agent修probe后根复跑通过。两者均是探针运行边界，不新增产品问题。继续主清单服务与集成文件、真实参考反向调用链。

## 批次 13：跨会话工具真实执行与第九批复核

- 补记上一上下文完整逐段读完的routes_app_tools136、turn_notifications131、codex_app_tools_service1434、mcp/codex_app_tools142、bundled/codex-app-tools/server530行。server首次截断后已补读145–535；service至1434 EOF。desktop/codex-app-pipe本轮1–214及215–245补读只作partial引用，不计整文件。
- SVC014：HTTP/MCP生产handler和真实隔离repository执行3个场景，只写公开历史而无运行时调用、异步任务或队列；source self-send负控正确。现装完整QhQG/whfw/KBsB和follow-up准备函数动态执行到内存协调器边界，两组都有结构化toolOutput提交，拒绝正确向上传播。两端创建消费者及Rust动态工具TurnStart实际链已读，具体范围见问题报告。
- 本地probe首次负控写错ERR_SELF_SEND名称，参考probe首次disposal fixture未抛栈中error；分别修正探针后通过，不计产品问题。无真实用户消息、网络模型、UI或产品文件写入。
- 根独立复核FE029/030和旧PAC/GCP消费者子项，具体两端范围与受控验证写根REVIEW_LOG；全文阅读状态仍read-not-compared，等待/交接/其他app tools行为继续逐支核对。


## 批次 14：实际等待状态、Hook设置与交接服务全文

- 完整逐段读取turn_wait_state122、hook_settings_service217、conversation_worktree_handoff_service476；跨域完整读取ComposerHooksReviewBanner396、desktop/browser-bookmarks216。分别核交互lane、registry/hash/配置写入、Git快照与交接preflight/恢复操作、组件owner生命周期、书签真实持久化。所有全文仍read-not-compared，未把对应issue确认等同所有分支对齐。
- Rust dynamic_tools791–1105的真实wait分支完整读取；现装337991完整rX/helper46670–60629、分发111141起至wait分支结束、400187完整SqiK2159331–2160728均实际输出读取。MCYz整模块/泛化O属性搜索曾输出截断，只把实际wait schema附近与精确再次输出范围当证据，不登记整个模块已读。
- SVC015通过真实隔离repo、HTTP handler、运行注册、approval_handler和部分投影提交验证；参考完整等待类内存事件验证。正文例从初版append样本加强为实际commit_turn_projection(partial=True)，复跑仍提前唤醒；没有以手塞record.status制造差异。6本地/5参考情形的验证边界见ISSUES。
- 继续读取交接WS preflight/execute2666–2785与runtime blocker220–267；服务只做preflight的候选仍需真实执行参考与受控入口确认，尚未登记。run_manager、approval_runtime、agent_runner只计实际片段，run_manager cleanup定义漏的一行已补读，不虚计全文。
- 第十批根复核FE032、DESK018、model_catalog归属、CORE017两端消费者及probe已读后复跑。源码、内存React/JSX/原生session边界与真实HTTP分开记录；无真实UI截图、用户会话、书签或设置变更。详根REVIEW_LOG。

## 批次 15：跨会话交接执行核验、十一项服务全文与第十一批交叉复核

- 完整逐段读取 `agent_editor_service`（166行）、`projectless_directory_service`（119行）、`git_settings_service`（91行）、`env_vault_service`（51行）、`dictation_history`（84行）、`misc_command_service`（38行）、`replay_service`（199行）、`bedrock_service`（245行）、`llm_settings_service`（154行）、`preview_service`（117行）、`scheduler_service`（241行）共11个服务文件；全部保留 `read-not-compared`，未在逐分支参考核对前宣称已对齐，也没有运行会写入用户设置或调度的生产方法。
- 合并并登记实际局部阅读范围：`ws/handlers/conversation.py`（220–267、2666–2950、3000–3170、3950–4030）核实已有 UI 交接执行器与记忆模式设置拒绝分支；跨域局部阅读 `ComposerExtendedModals.tsx`（70–150、225–280）、`GeneralTab.tsx`（765–835）、`mini-quick-chat.js`（350–470）用于独立复核 FE033 与 DESK019/020；既有全文 `codex_app_tools_service.py` 与 `conversation_worktree_handoff_service.py` 补充 SVC016 参考与受控验证关联。
- SVC016 确认：HTTP/MCP 入口经 `codex_app_tools_service.py` 仅调用 `build_handoff_preflight` 并写内存 `_HANDOFF_STATUS`，返回 `ready` 但不调用已有执行链、不消费 `followUpPrompt`、不拒绝 self handoff，标准 `get_handoff_status({operationId})` 也无法查询。现装 26.1123 `400187.2ef54b8a93.js` 的完整 `QDwu`、`DKhY`、`f5n5` 模块已全文读取并在内存 fixture 边界执行对照；前端责任 agent 已独立交叉复核本地与参考两份探针。
- 主审完成第十一批 FE033、DESK019、DESK020、CORE018、CORE019 的两端消费者源码核对与探针结果复核，详根 `REVIEW_LOG.md`。上一会话中断前 `coverage.jsonl`（累计194条/172唯一路径）与各域 `ISSUES.md` 已在检查点 `87155817` 落盘，本节补齐对应阅读日志及12个受控探针入库登记；随后工作树推进至 `14611bba`，本域过期 SHA 文件与既有问题闭合状态转入下一批逐项重核。
