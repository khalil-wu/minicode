# General 探针独立复核

复核对象为 `page-source-2026-12-06/settings-general/probe-general-controls.cjs` 与 `probe-general-tier-owner.py`，没有编辑它们或覆盖主审结果。Node 用仅拦截结果写入的 `fs.writeFileSync` wrapper 运行；Python 用 `runpy` 和禁止 `Path.write_text`落盘的 wrapper 运行。原断言保留，JS 9 个场景、Python 3 个观察全部通过。

实际读取：两探针全文；`serviceTierState.ts`、`i18n/locale.ts`全文；`GeneralTab.tsx:305–335,495–557`；`backend/ws/command_handlers.py:311–348`；现装引用缓存中的完整 `t7`、`gAqY`、`DX7P`、`eWgO`、语言菜单 `aA`。读取支持以下结论：

- General 默认速度说明绑定当前 conversation；`applyServiceTierSetting`选择当前 turn 或 `llm.config.set(conversation_id)`。参考 `t7`用无参 `kg()`，`gAqY.kg`将其解释为 null，通过 `DX7P.D`写默认配置；owner差异有真实消费者依据。
- 参考实际语言 registry 有 65 项，再加 en-US 共 66 locale；本地只有 zh-CN/en-US 两语言。Auto detect 是额外控制项，不计语言数量。
- 未发现会推翻这些结论的 fixture 错误。

保持的边界：`t7`注入 ultrafast 只证明页面接纳动态 availableOptions，不能证明特定当前账号或模型提供 ultrafast；Python fresh Session stub 只证明 setter ownership，不能替代完整应用重启；没有真实 DOM/WS/模型/配置写盘。

旧账核对：`W9SEAL-04`针对 priority 别名、fallback跨已有会话、代际守卫，`W9FDR-10`针对切回default的运行时缓存；当前 General 默认设置owner应单列未覆盖子项，不能宣称这些旧正控全部回退。`I18N-02`针对中英混杂，语言注册范围不足是不同根因。`FE-05`旧链可关联，不以旧单名直接视作当前结论已验证。
