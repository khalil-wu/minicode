# MiniCode 全量逐文件、真实调用链对齐审计（进行中）

用户要求：逐一阅读前端、后端源码，对照真实参考实现，查明未对齐之处并记录 issue，必要时附真实图片参考。用户明确要求多 agent 协作。此次授权写审计文档，不修改产品实现。

## 基线与范围

- 工作目录：`/Volumes/D/MiniCode`；分支：`codex/wave44-dec1-parity-fixes-20261204`；初始 HEAD：`5fa092081aec7786d25860deb4340742090954b2`。
- `baseline-worktree.txt` 保存开工时已有修改；其他任务仍在修改工作树，逐文件记录内容 SHA-256，发生变化时重新核对受影响结论。
- `scope-manifest.json` 是待核对清单，不是已读证明。收录 `backend/`、`frontend/`、`desktop/`、`bundled-skills/`、`skills/` 下 Git 跟踪及未忽略的新文件；已追加根配置、构建、scripts、tests、workflows、docs、prototypes 和 extensions 共 273 项，当前清单共 4921 项。运行时 `data/` 与诊断压缩包不作为产品源码。代码、测试、资源、锁文件、二进制分别处理；后续发现入口、构建配置、参考版本差异，继续追加，不缩减原目标。
- 参考 Codex Rust：`.tmp/codex-src/codex-rs/`。
- 当前参考 Codex Desktop：2026-12-06 实读 `/Applications/ChatGPT.app/Contents/Info.plist` 为 `26.1201.41126` / build `33981`，资源来自该安装目录的 `webview.asar` 等归档。每批记录实际成员路径、SHA 与读取区间。`.tmp/codex-desktop-reference-26.1120.50957-30866/` 和早期 26.1123 记录仅作历史参考，不能代替现装版本验收。
- 编辑器以 Cursor 为参考。VS Code 源码只能作为相关机制证据，不能冒充已验证 Cursor 的界面与行为；找不到 Cursor 实证的项保留待核验。
- 去重账本：`output/parity-audit-2026-12-04-6553db59/ISSUES.md` 及其分域、门禁报告；历史账本 `output/parity-audit-2026-12-01-continuation-e81e7656/ISSUES.md` 与相关历史记录。

## 文件分工与写入边界

| 责任方 | 主审文件 | 唯一允许写入的目录 |
| --- | --- | --- |
| frontend agent | `frontend/` 全部清单文件 | 本目录 `frontend/` |
| backend-core agent | agent/agents/app_server/llm/tools/mcp/hooks/memory/permissions/sandbox/network/realtime/official_agents | 本目录 `backend-core/` |
| desktop agent | `desktop/`、`bundled-skills/`、`skills/` | 本目录 `desktop/`；图片写自己目录下 `references/` |
| 主 agent | 其余 backend 文件、配置与集成入口；复核子报告、去重与汇总 | 本目录根文件、`backend-services/`、`references/` |

允许跨域只读追踪调用；不要修改其他责任方的审计文件。子 agent 不提交、不暂存、不切分支。主 agent 在批次校验后只提交本次审计产物。未经要求不推送、不创建 PR。

2026-12-06 并发写入补充：原四域存在其他任务未提交的报告/coverage，后续批次使用本根目录下独占 `continuation-*/<domain>/` 写入 `ISSUES.md`、`READ_LOG.md`、`coverage.jsonl`，并由根记录批次索引。它们是原4921项清单的增量证据；汇总时结合原coverage、SHA和各批记录核对，不把独占目录误当新范围，也不覆盖旧域WIP。`cross-review-*` 中的片段证据同样保留其原始边界，不能机械换算为全文完成。

## 阅读及证据标准

1. 对每个清单文件完整阅读，分段输出保证没有截断；仅搜索命中、导入列表、行数统计或脚本读入内容不算逐行审阅。
2. 每个文件记录实际读取范围、当时 SHA-256、调用入口/出口、参考位置、结论及未核实条件。完整阅读但尚未对照参考的文件标记 `read-not-compared`，不能标记完成。
3. 从参考实现反向追踪实际入口、功能开关、权限、平台、状态转换、取消/重试/失败/恢复，再对照 MiniCode，防止只在现有功能中找问题。
4. 新问题必须具备可触发条件、参考期望、当前实际行为、两端源码位置、根因及用户影响；列出与已有 issue 的差异。已覆盖的问题只关联旧 ID，不重复登记。旧 issue 标记完成但实现仍缺失，记录为复核重开候选并解释范围。
5. 源码推导与动态复现分别标注；没有动态验证不得宣称端到端验证通过。仅审计文档不触发无关构建，必要的行为验证需避免污染用户文件或与并行任务冲突。
6. 图片必须有真实参考出处与版本；优先复用并检查已有截图，无法提供真实截图时写清源码视觉依据，不能虚构参考图。
7. 每批完成后写各自 `ISSUES.md`、`READ_LOG.md`，并在 `coverage.jsonl` 逐文件写实际状态。只对真实完成的范围计数；局部阅读用 `partial` 并记录已读范围。未核对项一直保留，不能以抽查、绿测试或机械枚举宣布全量完成。
8. `coverage.jsonl` 每条至少包含 `path`、`sha256`、`read_ranges`（1-based inclusive pairs）、`status`、`reference`、`notes`、`issue_ids`。状态可用 `partial`、`read-not-compared`、`compared`、`resource-reviewed`。同文件后续记录覆盖之前记录；文件变化需记录新版本，不能沿用旧版本覆盖率。

## 页面与 harness 防漏验收（2026-12-06 用户再次明确）

- 页面按真实入口、组件和交互状态建立索引；逐项看文字、按钮、图标、字体及字重、尺寸、间距、颜色、对齐、滚动与裁切。默认、加载、空态、错误、禁用、展开、弹窗等状态分别保留待验，不能用首屏截图代替整页/整组件。
- 比较图片需注明两端版本/源码SHA、内容视口、DPR、zoom、语言、主题；不通过缩放不同比例截图冒充1:1。图片保留原图，问题标明具体元素和状态。真实点击与仅源码观察分开记录；尚未点击的控件不标交互通过。
- 后端从 Codex Rust 的真实 harness 入口反向建立链路清单，再核 MiniCode WS/AppServer 入口、共享执行层、生产者和消费者，以及权限、取消、重试、失败、恢复、持久化、子代理和后台任务的状态转换。索引和搜索只负责定位，不是全链验收证据。
- 当前仍按产品只读审计执行；确认需要修改的页面附具体截图和源码定位。`page-inventory-*`、`harness-inventory-*` 只作防漏范围索引，未实测状态继续未完成。

## 完成条件

待核对清单中的生产逻辑与交互均有逐文件、逐调用链证据，参考功能反向清单也已对账；测试和资源的审查边界有明确记录；所有确认差距已建账去重并经主审复核，当前工作树变化已处理。首批问题数量不代表本次审计范围或完成标准。

状态：进行中。
