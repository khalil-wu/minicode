# 配置约束：持续核查 B01

基线 `aff74ba2`，产品只读。当前桌面参考为安装版 `26.1201.41126` / `33981`；Rust 参考单独记录 checkout HEAD，不假定它与安装包同源。全文阅读与逐行为对齐分别记录于 [coverage.jsonl](coverage.jsonl)。

## AUDIT261204-CFG-01：查询响应遗漏审批者约束（P2 子场景重开）

**触发**：管理员在 `requirements.toml` 设置 `allowed_approvals_reviewers = ["auto_review"]`，客户端随后调用标准 `configRequirements/read`。即使本地解析和执行配置均保留该限制，返回对象也没有 `allowedApprovalsReviewers`。同一个探针中的 `auto_review.required_on_models` 也被投影丢弃。

**实际链**：`config_helpers.py:2563–2641` → `config_layers.py:779–783` → `config_requirements.py:398–472` 读取并合成真实文件；`config.py:1150–1151` 提供 getter；`app_server/service.py:4556,12070–12081` 注册并执行查询。最终 `ConfigRequirements.to_codex_requirements_payload:321–372` 只返回六类旧字段，没有审批者或自动审批要求。`can_select_user_reviewer:119–121` 和 `auto_review_required_for_model:108–117` 正确返回受限制状态，因此问题是响应投影丢失，**不是已证明的运行时权限绕过**。

**参考链**：Rust `app-server/src/request_processors/config_processor.rs:141–157` 实际查询调用 `map_requirements_to_api`；`:541–546,609–614` 保留 `allowed_approvals_reviewers` 与 `auto_review`。现装 `webview/assets/async/181185.0acdcdcefc.js` 的 `vXOR` 模块中，`k` 会检查 `allowedApprovalsReviewers`，`v/b` 消费该判断过滤权限模式；字段缺失按不限制处理。已读相关 Unicode codepoint `[146000,149900)`，成员 SHA、完整函数区间见 [参考探针结果](probe_reference_reviewer.json)。这是真实客户端消费者证据，未声称 MiniCode 自身加载该 bundle。

**验证**：[本地探针](probe_requirements_projection.py) 用临时状态目录和临时 requirements.toml 调完整生产 handler/getter；只有平台策略发现和活动工作区选择为环境替身。4组断言通过：空配置返回 null；旧 approval policy 字段正常；审批者限制在解析后仍存在但 API 丢失；web search 字段原样返回。未启动监听器、模型或用户会话。

[参考消费者探针](probe_reference_reviewer.cjs) 原样提取现装的 `d/k` 函数运行5组判断：规范受限响应拒绝 `user`、接受 `auto_review` 及旧别名；本地响应却允许 `user`。与审批者无关的深比较依赖设为 fail-fast，测试路径未调用它。不是整套桌面UI或Rust二进制端到端验证。

**影响及去重**：符合现装协议的客户端无法据响应过滤不允许的审批者，可能展示运行时不接受的权限选项；不能根据此证据断言用户命令被错误放行。旧 `AUDIT261204-CFG-01` 已涵盖配置查询合同，但其报告07和门禁57仅列旧六字段，主账后来以报告62/64核销。此处作为旧项中新字段投影子场景重开，P2，不新增净新功能项，也不推翻旧字段/写入锁修复。

**验收边界**：在真实文件→查询响应→客户端过滤的调用链保留审批者与自动审批字段，保持空配置/旧字段正控；实际权限拒绝及页面交互需另行验收。

## 候选与排除

- **多层执行规则合并**：本地 `_merge_requirement_layer:1099–1101` 对 `rules` 整体替换，而 Rust `requirements_layers/stack.rs:198–220` 和完整 `rules.rs` 累加 `prefix_rules`。但本轮追到默认本地生产入口时，`normalize_minicode_policy_requirements` 并不从第二层投影 `rules`；远端 MCP 发现只请求 `mcp_servers`。尚无真实默认入口提交两个规则层的证据，保留库级差异候选，未算确认的命令授权漏洞。
- **`allowedWebSearchModes` 的 disabled**：Rust mapper 即使只允许 live 也补 disabled，本地返回 live 原数组。现装消费者还会进行版本相关归一化；本轮未完成该消费分支，保留协议候选，不将其误报为“用户无法关闭搜索”。
- **自动审批模型集合**：本地对 `required_on_models` 执行高优先级在前的去重并集，和已读 Rust `models.rs` 对应，不能把全部列表合并统一报错。未把该分支一致推广为整个配置文件全对齐。
- `managed_settings.py` 的平台来源、JSON校验、drop-in合并已全文读完；尚未取得当前Codex对每个MiniCode扩展字段的真实消费者对照，仍为 read-not-compared。
