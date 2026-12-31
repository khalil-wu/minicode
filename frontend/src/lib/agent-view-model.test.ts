import { describe, expect, it } from "vitest";
import {
  projectAgentViews,
  sanitizeAgentResultContent,
  visibleAgentChips,
  agentStatusSummary,
  agentsForReferences,
  agentRowPreview,
} from "./agent-view-model";
import type { ChatMessage, SubagentState } from "../stores/types";

const summaryTurn = (content: string, isStreaming = true): ChatMessage => ({
  id: "child-turn", role: "assistant", timestamp: 1, artifacts: [], content: "", isStreaming,
  blocks: [{ type: "thinking", content, source: "provider", providerReasoningType: "reasoning_summary_text" }],
});

describe("V2 task names", () => {
  it("uses the source path for row and relationship names while opening the unchanged identity after recovery", () => {
    const agents: SubagentState[] = [
      { id: "parent", agentPath: "/root/ui_commit_integration", sourceSpawnVersion: "v2", role: "subagent", status: "done",
        displayName: "ui_commit_integration", teammateName: "Earlier label" },
      { id: "child", agentPath: "/root/ui_commit_integration/terminal_osc52_validation", sourceSpawnVersion: "v2",
        role: "subagent", status: "done", parentRunId: "parent", displayName: "terminal_osc52_validation" },
      { id: "v1", agentPath: "run-incarnation/subagent-identity", sourceSpawnVersion: "v1", role: "subagent", status: "done",
        displayName: "Ada" },
    ];
    const saved = JSON.stringify(agents);
    for (const source of [agents, JSON.parse(saved) as SubagentState[]]) {
      const views = projectAgentViews(source);
      const parent = views.find((view) => view.id === "parent")!;
      const child = views.find((view) => view.id === "child")!;
      expect(parent.title).toBe("Ui commit integration");
      expect(child.title).toBe("Terminal osc52 validation");
      expect(child.identityKey).toBe("/root/ui_commit_integration/terminal_osc52_validation");
      expect(child.parent).toMatchObject({ id: "parent", title: parent.title });
      expect(parent.children).toEqual([{ id: "child", title: child.title, identityKey: child.identityKey }]);
      expect(agentsForReferences(source, [child.identityKey]).map((agent) => agent.id)).toEqual(["child"]);
      expect(views.find((view) => view.id === "v1")?.title).toBe("Ada");
      expect(JSON.stringify(source)).toBe(saved);
    }
  });
});

describe("V2 row previews", () => {
  const child: SubagentState = { id: "child", role: "explore", status: "running", sourceSpawnVersion: "v2",
    displayName: "layout_review", objective: "layout_review", currentActivity: "layout_review" };

  it.each([
    ["> ## **I'm Checking source publication dates.**", "checking source publication dates"],
    ["1. `__I am Reading the source!__`", "reading the source"],
    ["**UI layout**", "UI layout"],
    ["### 正在核对真实布局。", "正在核对真实布局。"],
  ])("projects the live typed summary %s", (content, expected) => {
    expect(agentRowPreview({ ...child, transcriptMessages: [summaryTurn(content)] })).toBe(expected);
  });

  it("uses the first meaningful typed summary and keeps raw reasoning out of the row", () => {
    const message = summaryTurn("***");
    message.blocks!.push({ type: "thinking", content: "raw reasoning", source: "provider", providerReasoningType: "reasoning_text" },
      ...summaryTurn("Checking files.").blocks!, ...summaryTurn("Checking tests.").blocks!);
    expect(agentRowPreview({ ...child, transcriptMessages: [message] })).toBe("checking files");
  });

  it("does not reuse dispatch text or an earlier turn's summary after completion or a follow-up", () => {
    expect(agentRowPreview(child)).toBeUndefined();
    const transcriptMessages = [summaryTurn("Checking files.")];
    expect(agentRowPreview({ ...child, status: "done", transcriptMessages })).toBeUndefined();
    expect(agentRowPreview({ ...child, isIdle: true, transcriptMessages })).toBeUndefined();
    expect(agentRowPreview({ ...child, transcriptMessages: [summaryTurn("Checking files.", false)] })).toBeUndefined();
    expect(agentRowPreview({ ...child, transcriptMessages: [...transcriptMessages,
      { id: "next", role: "user", content: "Review tests", timestamp: 2, artifacts: [] }] })).toBeUndefined();
  });
});

describe("agent view model", () => {
  it("resolves large agent trees with one relationship scan and preserves exact identity over ambiguous names", () => {
    let relationshipReads = 0;
    const agents = Array.from({ length: 1000 }, (_, index) => ({ id: `agent-${index}`, taskId: `task-${index}`,
      agentPath: `/root/${index}`, role: "explore", status: "running" as const, teammateName: index < 2 ? "same" : `Name ${index}`,
      get parentRunId() { relationshipReads++; return index ? "agent-0" : undefined; },
    }));
    const views = projectAgentViews(agents);
    expect(views[0].children).toHaveLength(999);
    expect(views[1].parent?.id).toBe("agent-0");
    expect(relationshipReads).toBeLessThanOrEqual(4000);
    expect(agentsForReferences(agents, ["same", "agent-1", "/root/2", "Name 3"]).map((agent) => agent.id))
      .toEqual(["agent-1", "agent-2", "agent-3"]);
  });
  it("projects only real delegated work and sorts actionable states first", () => {
    const views = projectAgentViews([
      { id: "subagent-done", role: "reviewer", status: "done", summary: "Review complete" },
      { id: "subagent-running", role: "explore", status: "running", objective: "Audit UI", currentActivity: "Checking spacing" },
      { id: "subagent-error", role: "verification", status: "error", summary: "Tests failed", resultError: "Verification failed" },
      { id: "workflow-audit", role: "workflow", status: "running", workflowName: "Audit" },
      { id: "message-audit", role: "message", status: "running", summary: "internal notification" },
    ]);

    expect(views.map((view) => view.id)).toEqual([
      "subagent-error",
      "subagent-running",
      "subagent-done",
    ]);
    expect(views[1]).toMatchObject({
      title: "Audit UI",
      summary: "Checking spacing",
      statusLabel: "运行中",
      canStop: true,
    });
  });

  it("keeps agents in creation order while progress timestamps change", () => {
    const source = [
      { id: "subagent-beijing", role: "explore", status: "running", objective: "北京明天天气", lastProgressAt: 100 },
      { id: "subagent-shanghai", role: "explore", status: "running", objective: "上海明天天气", lastProgressAt: 300 },
      { id: "subagent-guangzhou", role: "explore", status: "running", objective: "广州明天天气", lastProgressAt: 200 },
    ] as const;
    const views = projectAgentViews([...source]);

    expect(views.map((view) => view.id)).toEqual([
      "subagent-beijing",
      "subagent-shanghai",
      "subagent-guangzhou",
    ]);
    expect(source.map((agent) => agent.id)).toEqual([
      "subagent-beijing",
      "subagent-shanghai",
      "subagent-guangzhou",
    ]);
  });

  it("does not reorder the store-owned source array while ranking views", () => {
    const source = [
      { id: "done", role: "reviewer", status: "done" as const },
      { id: "running", role: "explore", status: "running" as const },
      { id: "error", role: "verification", status: "error" as const },
    ];

    expect(projectAgentViews(source).map((view) => view.id)).toEqual([
      "error",
      "running",
      "done",
    ]);
    expect(source.map((agent) => agent.id)).toEqual(["done", "running", "error"]);
  });

  it("projects stable identity and source conversation recency", () => {
    const now = Date.parse("2026-07-19T12:00:00Z");
    const [view] = projectAgentViews([{
      id: "subagent-review",
      role: "reviewer",
      status: "done",
      objective: "检查实现",
      recencyAt: now - 2 * 60 * 60 * 1000,
    }], now);

    expect(view).toMatchObject({
      identityKey: "subagent-review",
      relativeTimeLabel: "2 小时",
      status: "completed",
    });
  });

  it("uses the last assistant message start after long streaming, cleanup, and status refresh", () => {
    const now = 1_800_000_000_000;
    const [view] = projectAgentViews([{ id: "completed", role: "reviewer", status: "done", displayName: "Review layout",
      lastAssistantMessageAt: now - 2 * 60 * 60 * 1000, recencyAt: now - 60_000,
      completedAt: now - 1000, lastProgressAt: now - 100, lastEventAt: now }], now);
    expect(view.relativeTimeLabel).toBe("2 小时");
  });

  it("leaves chronology unknown when only completion or observation time exists", () => {
    const [view] = projectAgentViews([{ id: "unknown", role: "reviewer", status: "done",
      completedAt: 100, lastEventAt: 200, lastProgressAt: 150 }], 300);
    expect(view.relativeTimeLabel).toBe("");
  });

  it("counts accepted preflight separately from actual execution", () => {
    const agent = { id: "starting", role: "explore", status: "running" as const, startedAt: 0 };
    const [starting] = projectAgentViews([agent]);
    expect(starting).toMatchObject({ status: "waiting", statusLabel: "正在启动" });
    expect(agentStatusSummary([starting])).toBe("1 正在启动");
    expect(projectAgentViews([{ ...agent, startedAt: 100 }])[0]).toMatchObject({ status: "running", statusLabel: "运行中" });
  });

  it("sorts by source recency independently of message label, cleanup and status refresh", () => {
    expect(projectAgentViews([
      { id: "older", role: "reviewer", status: "done", recencyAt: 100, lastAssistantMessageAt: 99, completedAt: 500, lastEventAt: 600 },
      { id: "newer", role: "reviewer", status: "done", recencyAt: 200, lastAssistantMessageAt: 90, completedAt: 300, lastEventAt: 400 },
    ]).map((view) => view.id)).toEqual(["newer", "older"]);
  });

  it("keeps identities stable across status changes and only resolves known relationships", () => {
    const agents = [
      { id: "parent", agentPath: "/root/review", role: "reviewer", status: "running" as const, objective: "审阅界面" },
      { id: "worker", agentPath: "/root/review/layout", role: "explore", status: "blocked" as const, parentRunId: "parent", blockedBy: ["schema-task", "unknown"], objective: "优化布局" },
      { id: "schema", taskId: "schema-task", role: "explore", status: "running" as const, objective: "检查结构" },
    ];
    const view = projectAgentViews(agents).find((agent) => agent.id === "worker")!;
    expect(view.identityKey).toBe("/root/review/layout");
    expect(view.parent).toMatchObject({ id: "parent", title: "审阅界面" });
    expect(view.blockedDependencies).toEqual([{ id: "schema", title: "检查结构", identityKey: "schema" }]);
    expect(projectAgentViews([{ ...agents[1], status: "done" }])[0].identityKey).toBe(view.identityKey);
  });

  it("counts exact states without reporting stopped or failed work as running", () => {
    const views = projectAgentViews([
      { id: "a", role: "explore", status: "running" },
      { id: "b", role: "explore", status: "error" },
      { id: "c", role: "explore", status: "cancelled", terminationInitiator: "user" },
      { id: "d", role: "explore", status: "blocked", awaitingPlanApproval: true },
      { id: "e", role: "explore", status: "running", isIdle: true },
      { id: "f", role: "explore", status: "done", awaitingPlanApproval: true, needsInput: true },
    ]);
    expect(agentStatusSummary(views)).toBe("1 失败 · 1 已停止 · 1 等待批准计划 · 1 运行中 · 1 待命 · 1 已完成");
    expect(views.find((view) => view.id === "f")!.awaitingPlanApproval).toBe(false);
  });

  it("limits compact conversation previews and reports the remainder", () => {
    const result = visibleAgentChips(Array.from({ length: 5 }, (_, index) => ({
      id: `subagent-${index}`,
      role: "explore",
      status: "running" as const,
      objective: `调研目标 ${index + 1}`,
    })));

    expect(result.agents).toHaveLength(3);
    expect(result.hiddenCount).toBe(2);
  });

  it("keeps runtime diagnostics out of the ordinary UI contract", () => {
    const [view] = projectAgentViews([{
      id: "subagent-weather",
      role: "explore",
      status: "done",
      objective: "查询石家庄天气",
      summary: "石家庄天气调研完成",
      currentActivity: "Running call_0ee211964b704028a47cfbfe",
      currentTool: "call_0ee211964b704028a47cfbfe",
      currentToolCallId: "call_0ee211964b704028a47cfbfe",
      detail: "46.1s elapsed",
      iteration: 4,
      maxIterations: 8,
      toolCallCount: 12,
      nodeId: "weather-node",
    }]);

    expect(view.summary).toBe("石家庄天气调研完成");
    expect(JSON.stringify(view)).not.toMatch(/call_0ee|46\.1s|iteration|maxIterations|toolCallCount|source/);
  });

  it("does not rewrite agent titles or summaries based on their wording", () => {
    const [view] = projectAgentViews([{
      id: "subagent-a7bb47d3",
      role: "explore",
      status: "running",
      objective: "Agent 1",
      summary: "subagent-a7bb47d3",
    }]);

    expect(view.title).toBe("Agent 1");
    expect(view.summary).toBe("subagent-a7bb47d3");
  });

  it("preserves delegated result content without parsing its prose", () => {
    const source = [
      "### 天气结论",
      "",
      "Running call_a7bb47d3d431442bb8ade914",
      "46.1s elapsed",
      "Tools used (4 total):",
      "- read_file(file_path=C:\\weather.json)",
      "<task-notification>",
      "<task-id>subagent-weather</task-id>",
      "</task-notification>",
      "Ready / launched",
      "Waiting on dependencies",
      "Workflow mode: pipeline",
      "task output: [completed] weather research",
      "- 石家庄今天晴，最高 31°C",
    ].join("\n");
    expect(sanitizeAgentResultContent(source)).toBe(source);
  });

  it("preserves system reminder text in delegated results and errors", () => {
    const [view] = projectAgentViews([{
      id: "subagent-loop",
      role: "explore",
      status: "error",
      objective: "检查模块",
      summary: "执行失败\n<system-reminder>工具循环警告 repeated_exact_failure</system-reminder>",
      resultContent: "已完成部分检查。\n<system-reminder>内部恢复指令</system-reminder>",
      resultError: "检索参数重复。\n<system-reminder>工具循环警告 repeated_exact_failure</system-reminder>",
    }]);

    expect(view.summary).toBe("检索参数重复。\n<system-reminder>工具循环警告 repeated_exact_failure</system-reminder>");
    expect(view.resultContent).toContain("<system-reminder>内部恢复指令</system-reminder>");
    expect(view.resultError).toContain("<system-reminder>工具循环警告 repeated_exact_failure</system-reminder>");
  });

  it("uses the typed summary verbatim", () => {
    const [view] = projectAgentViews([{
      id: "subagent-weather",
      role: "explore",
      status: "done",
      objective: "查询北京天气",
      summary: "## 结论\n\n**北京今天晴，最高 31°C。**",
      resultContent: "## 结论\n\n**北京今天晴，最高 31°C。**\n\n## 来源\n- 官方预报",
    }]);

    expect(view.summary).toBe("## 结论\n\n**北京今天晴，最高 31°C。**");
    expect(view.title).toBe("查询北京天气");
  });

  it("preserves delegated-report envelope headings in visible results", () => {
    const content = sanitizeAgentResultContent([
      "## Result",
      "- 成都今天多云，最高 31°C。",
      "## Evidence",
      "- 已核对官方天气来源。",
      "## Changes",
      "- None.",
      "## Verification",
      "- 来源可访问。",
      "## Risks or blockers",
      "- None.",
    ].join("\n"));

    expect(content).toContain("成都今天多云，最高 31°C");
    expect(content).toContain("已核对官方天气来源");
    expect(content).toMatch(/^##\s+(?:Result|Evidence|Changes|Verification|Risks or blockers)$/m);
  });

  it("does not expose dependency ids when delegated work is waiting", () => {
    const [view] = projectAgentViews([{
      id: "subagent-review",
      role: "reviewer",
      status: "blocked",
      objective: "检查持久化方案",
      blockedBy: ["task-schema-4f9d"],
    }]);

    expect(view).toMatchObject({
      status: "waiting",
      statusLabel: "等待中",
      summary: "等待前置任务完成",
      canStop: true,
    });
    expect(JSON.stringify(view)).not.toContain("task-schema-4f9d");
  });

  it.each(["pending", "running", "blocked"] as const)("makes a %s agent's request for user input explicit and actionable", (status) => {
    const [view] = projectAgentViews([{
      id: "subagent-input",
      role: "reviewer",
      status,
      objective: "确认发布范围",
      needsInput: true,
      waitingOn: "请选择是否包含迁移脚本",
    }]);

    expect(view).toMatchObject({
      status: "attention",
      statusLabel: "等待你回复",
      summary: "请选择是否包含迁移脚本",
      canStop: true,
    });
  });

  it("offers result recovery when a terminal worker only stored whitespace", () => {
    const [view] = projectAgentViews([{
      id: "subagent-empty-result",
      role: "verification",
      status: "done",
      resultContent: "   ",
      resultError: "\n",
    }]);

    expect(view.resultContent).toBeUndefined();
    expect(view.resultError).toBeUndefined();
    expect(view.needsResult).toBe(true);
  });

  it("presents deadline, partial and cancelled states in user language", () => {
    const views = projectAgentViews([
      {
        id: "subagent-deadline",
        role: "explore",
        status: "partial",
        terminationReason: "deadline_exceeded",
      },
      {
        id: "subagent-partial",
        role: "reviewer",
        status: "partial",
      },
      {
        id: "subagent-cancelled",
        role: "verification",
        status: "cancelled",
        terminationInitiator: "user",
      },
    ]);

    expect(views.map((view) => [view.statusLabel, view.summary])).toEqual([
      ["已保留结果", "已保留可用结果"],
      ["部分完成", "已完成部分工作"],
      ["已停止", "已由你停止"],
    ]);
  });

  it("keeps a worker failure visible after the parent turn ends", () => {
    const [view] = projectAgentViews([{
      id: "subagent-weather",
      role: "explore",
      status: "error",
      objective: "查询北京天气",
      resultError: "deadline exceeded",
      activityLog: ["搜索：查询北京天气", "执行未完成"],
    }]);

    expect(view).toMatchObject({
      status: "attention",
      statusLabel: "失败",
      summary: "deadline exceeded",
      resultContent: undefined,
      resultError: "deadline exceeded",
    });
    expect(view.activityLog).toEqual(["搜索：查询北京天气", "执行未完成"]);
  });

  it("does not project the same terminal error twice", () => {
    const [view] = projectAgentViews([{
      id: "subagent-weather",
      role: "explore",
      status: "error",
      objective: "查询成都天气",
      resultError: "RuntimeError: 已达到最大迭代次数限制（12次）。",
      resultContent: "RuntimeError: 已达到最大迭代次数限制（12次）。",
    }]);

    expect(view.resultError).toBe("RuntimeError: 已达到最大迭代次数限制（12次）。");
    expect(view.resultContent).toBeUndefined();
  });

  it("keeps actionable error text that mentions a subagent id", () => {
    const [view] = projectAgentViews([{
      id: "subagent-weather",
      role: "explore",
      status: "error",
      objective: "查询成都天气",
      resultError: "Subagent subagent-weather failed: connection refused",
    }]);

    expect(view.resultError).toBe("Subagent subagent-weather failed: connection refused");
  });

  it("distinguishes blocking work from background work", () => {
    const views = projectAgentViews([
      { id: "subagent-blocking", role: "explore", status: "running", background: false },
      { id: "subagent-background", role: "explore", status: "running", background: true },
    ]);

    expect(views.map((view) => view.executionMode)).toEqual(["blocking", "background"]);
  });

  it("exposes locale-independent cleanup state and normalized cleanup reasons", () => {
    const views = projectAgentViews([
      {
        id: "cleanup-with-reason",
        role: "explore",
        status: "done",
        cleanupPending: true,
        cleanupReason: "  Original runner is still alive  ",
      },
      {
        id: "cleanup-blank-reason",
        role: "explore",
        status: "done",
        cleanupPending: true,
        cleanupReason: "   ",
      },
      {
        id: "cleanup-cleared",
        role: "explore",
        status: "done",
        cleanupPending: false,
        cleanupReason: "stale reason",
      },
    ]);

    expect(views.find((view) => view.id === "cleanup-with-reason")).toMatchObject({
      cleanupPending: true,
      cleanupReason: "Original runner is still alive",
      status: "attention",
      statusLabel: "清理未完成",
      canStop: true,
      summary: "Original runner is still alive",
    });
    expect(views.find((view) => view.id === "cleanup-blank-reason")).toMatchObject({
      cleanupPending: true,
      cleanupReason: undefined,
      status: "attention",
      statusLabel: "清理未完成",
      canStop: true,
      summary: "进程退出尚未确认，请重试停止",
    });
    expect(views.find((view) => view.id === "cleanup-cleared")).toMatchObject({
      cleanupPending: false,
      cleanupReason: undefined,
      status: "completed",
      statusLabel: "已完成",
      canStop: false,
    });
  });

  it("W5FE1-13: links children referenced via parent taskId and keeps internal message/workflow nodes out of children", () => {
    const views = projectAgentViews([
      { id: "parent-run", taskId: "parent-task-1", role: "explore", status: "running", displayName: "Parent" },
      { id: "child-via-task", parentRunId: "parent-task-1", role: "reviewer", status: "running", displayName: "Child Task" },
      { id: "internal-msg", parentRunId: "parent-run", role: "message", status: "running", summary: "Internal" },
      { id: "internal-wf", parentRunId: "parent-task-1", role: "workflow", status: "running", workflowName: "WF" },
    ]);

    const parent = views.find((view) => view.id === "parent-run")!;
    const child = views.find((view) => view.id === "child-via-task")!;
    expect(child.parent?.id).toBe("parent-run");
    expect(parent.children.map((item) => item.id)).toEqual(["child-via-task"]);
  });
});

it("derives Codex 26.1218.102019 live subagent statuses from the running tool", () => {
  const base = { id: "live", role: "explore", status: "running" as const, startedAt: 100 };
  expect(projectAgentViews([base])[0].liveStatus).toBe("working");
  expect(projectAgentViews([{ ...base, currentTool: "shell" }])[0].liveStatus).toBe("usingTool");
  expect(projectAgentViews([{ ...base, currentTool: "web__run" }])[0].liveStatus).toBe("webSearch");
  expect(projectAgentViews([{ ...base, status: "done" as const }])[0].liveStatus).toBeUndefined();
  expect(projectAgentViews([{ ...base, isIdle: true }])[0].liveStatus).toBeUndefined();
});
