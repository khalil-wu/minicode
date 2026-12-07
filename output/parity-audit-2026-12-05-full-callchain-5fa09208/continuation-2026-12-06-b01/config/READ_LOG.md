# B01 配置读取日志

- 2026-12-06 在 `/Volumes/D/MiniCode`、`codex/wave44-dec1-parity-fixes-20261204`、`aff74ba2` 开始。原两后端产品文件、四域审计WIP保留；只写本批目录与根汇总。
- 完整显示并阅读 `config_requirements.py` 1155行、`managed_settings.py` 675行、`permissions/native_execpolicy.py` 408行、`mcp/environment_discovery.py` 202行。超长输出中被截断的 managed 平台读取片段及 native fallback 段已重新显示补齐；没有把读取脚本或搜索结果算作逐行阅读。
- 局部追踪 config_layers/config_helpers/getter/handler/ExecPolicyOwner/model_activation，实际区间与SHA在 [coverage.jsonl](coverage.jsonl)。当前这四个全文文件的所有行为仍未对照完，全部保留 read-not-compared。
- Rust 完整读 `requirements_layers/models.rs` 60行和 `rules.rs` 26行；stack仅1–225，config_processor仅登记实际片段。现装参考bundle只读明确字符范围，另存 [reference-evidence.json](reference-evidence.json)，不称整个压缩文件已读。
- 两个探针已运行：真实配置查询4组，现装审批者过滤函数5组。前者隔离磁盘状态，后者不启动UI，均无外部网络/用户设置变更。确认旧CFG-01的审批者字段投影子场景；规则合并和搜索disabled仍为候选。
