# B01：通知、记忆、远程进程与配置查询续审

基线 `aff74ba2`，产品只读。上一目标回合产生了已提交回归证据和总表更正，属于实质进展；本回合继续原4921项范围，没有将目标缩为本批四条调用链。主范围和验收标准见 [AUDIT_PLAN.md](../AUDIT_PLAN.md)。

| 问题 | 当前结论 | 分类与证据 |
| --- | --- | --- |
| 普通通知关闭后仍通过Dot投递 | 真实源函数到主进程通知消费者确认；7组条件/正控及2组回执场景 | 新P2 `AUDIT261206-B01-FE-001`；[前端报告](frontend/ISSUES.md) |
| Dot回执字段对不上前端未读消费者 | main发type/unreadDotCount，preload直传，前端等status/activeCount | 旧 `W9FDR-16` 子项重开证据；[前端报告](frontend/ISSUES.md) |
| 已完成记忆抽取的最新会话持续占用批次名额 | 在claim前截取最新N条，后续旧会话进不了领取；V1/V2×空/非空输出4组 | 新P2 `AUDIT261206-MEM-B01-001`；[记忆报告](backend-core/ISSUES.md) |
| 远程连接恢复成功，原在途进程读写仍提前失败 | read不继续，write未在原调用内保留writeId重试；4组 | 新P2 `AUDIT261206-ENV-B01-001`；[环境报告](environments/ISSUES.md) |
| 配置查询丢审批者约束 | 本地运行时保留限制，API遗漏；当前桌面过滤器将遗漏当不限制 | 旧 `CFG-01` P2子场景重开；[配置报告](config/ISSUES.md) |

本批是3个新根因和2个旧项子场景证据，不能与历史103项相加充当当前未处理总数。全部产品问题仍未由本批修复。缺失整套运行/真实系统行为的部分各自保留边界，不将probe通过写为产品通过。

主审完整阅读三个agent的探针并独立复跑：通知9场景、记忆4场景、进程恢复4场景；配置真实handler4组和现装纯过滤器5组由主审编写运行，前端agent又独立核对后者。复核关键生产/参考消费者包括完成通知fallback与回执字段、generation startup切片与SQLite claim、ExecutorProcess单次request与Rust Session重试、config getter/handler与当前权限过滤器。部分输出被截断时按必要片段补读，未将大文件全部计为根全文。

通知使用fake native Notification/IPC/focus/audio；进程使用内存transport和已接受的合成process，未启动真实子进程；记忆使用合成repository和固定抽取/phase2替身，但真实coordinator/SQLite；配置使用隔离requirements文件、真实getter/handler和参考纯函数。没有外部模型、用户数据修改或本批系统通知、原生UI验收。

并发修改在收尾时增加了桌面/browser产品WIP。根检查 `desktop/main.js` 差异仅涉及Python选择、artifact path policy及standalone browser，三个通知生产函数文本与基线完全相同，并在新内容上重跑9场景；见 [当前源复核](frontend/current-source-recheck.json)。原阅读SHA保留原样，不将其改成未全文复读的新SHA。其他作者产品和旧四域报告WIP不进入本批提交。

范围汇总由 [summarize_coverage.py](summarize_coverage.py) 结合原四域及 continuation 增量记录生成 [coverage-summary.json](coverage-summary.json)。只在内容SHA匹配时合并已记范围，文本读全也不等于行为对齐；旧compared标签仅保留为原作者声明。其未覆盖cross-review专用manifest，故不能据“未记录”断言从未有过任何片段证据。发现一条旧 `desktop/THIRD_PARTY_NOTICES.txt` 记录超出当前EOF，已排除该区间计数，未改他方WIP。

按用户新增强调，下一步的页面/组件/状态与harness清单正由独占目录建立；每个待验状态继续显式保留，当前开始“设置→常规”的同视口真实页面核查。清单不替代实际页面与完整调用链验收。
