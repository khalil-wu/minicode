import { describe, expect, it } from "vitest";
import type { ChatMessage, ContentBlock } from "../stores/types";
import { inheritMessageTopology, recordStreamingTextUpdate, recordStreamingToolUpdate, streamingMessageUpdate } from "../lib/message-changes";
import { reduceToolCallResult, reduceToolCallStart } from "../lib/tool-call-reducer";
import { hydrateMessages } from "./transcriptHydration";
import {
  createRecentTurnProjectionCache,
  projectMessagesToTurns,
  projectRecentMessagesToTurns,
} from "./chatSurfaceState";

const message = (
  id: string,
  role: ChatMessage["role"],
  blocks: ContentBlock[] = [],
  overrides: Partial<ChatMessage> = {},
): ChatMessage => ({
  id,
  role,
  content: "",
  blocks,
  artifacts: [],
  timestamp: Number(id.replace(/\D/g, "")) || 1,
  ...overrides,
});

describe("image view grouping and tool image ownership", () => {
  it("keeps a consecutive image group intact through process cells with every call's artifact owner", () => {
    const first = { id: "image-first", name: "view_image", args: { path: "first.png" }, status: "success" as const, startedAt: 1,
      activityKind: "imageView", resultKind: "image_view", artifactId: "artifact-first", artifactKind: "image", artifactMediaType: "image/png",
      callSource: { kind: "code_mode" as const, parent_call_id: "exec-first", cell_id: "cell-first", runtime_call_id: "0" } };
    const second = { ...first, id: "image-second", args: { path: "second.png" }, artifactId: "artifact-second",
      callSource: { ...first.callSource, parent_call_id: "exec-second", cell_id: "cell-second", runtime_call_id: "1" } };
    const assistant = message("assistant-2", "assistant", [
      { type: "tool_call", record: first }, { type: "tool_call", record: second },
      { type: "text", itemId: "answer", source: "model_final", content: "Done", status: "completed" },
    ], { artifacts: [
      { artifactId: "artifact-first", kind: "image", summary: "First image", source: "tool", toolCallId: first.id, callSource: first.callSource },
      { artifactId: "artifact-second", kind: "image", summary: "Second image", source: "tool", toolCallId: second.id, callSource: second.callSource },
      { artifactId: "generated", kind: "image", summary: "Generated image", source: "image_generation" },
    ] });
    const turn = projectMessagesToTurns([message("user-1", "user"), assistant], false)[0];
    expect(turn.committedCells).toHaveLength(1);
    expect(turn.committedCells[0]).toMatchObject({ kind: "activity", id: first.id, toolCallRecords: [first, second], artifacts: [
      { artifactId: "artifact-first", toolCallId: first.id, callSource: first.callSource },
      { artifactId: "artifact-second", toolCallId: second.id, callSource: second.callSource },
    ] });
    expect(turn.finalAnswerCell?.artifacts?.map(artifact => artifact.artifactId)).toEqual(["generated"]);
  });

  it("updates a cached image group from a later record result and a late owned artifact without changing its first id", () => {
    const first: Extract<ContentBlock, { type: "tool_call" }> = { type: "tool_call", record: {
      id: "image-first", name: "view_image", args: { path: "first.png" }, status: "success", startedAt: 1,
      artifactId: "artifact-first", artifactKind: "image", artifactMediaType: "image/png", seq: 99,
    } };
    const second: Extract<ContentBlock, { type: "tool_call" }> = { type: "tool_call", record: {
      id: "image-second", name: "view_image", args: { path: "second.png" }, status: "success", startedAt: 2, seq: 10,
    } };
    const firstImage = { artifactId: "artifact-first", kind: "image" as const, summary: "First image", source: "tool" as const, toolCallId: first.record.id };
    const secondImage = { ...firstImage, artifactId: "artifact-second", summary: "Second image", toolCallId: second.record.id };
    const user = message("user-1", "user");
    const assistant = message("assistant-2", "assistant", [first, second], { artifacts: [firstImage], isStreaming: true });
    const cache = createRecentTurnProjectionCache();
    const before = projectRecentMessagesToTurns([user, assistant], true, 1, cache, "gallery-owner").turns[0];
    expect(before.committedCells).toHaveLength(1);
    expect(before.committedCells[0]).toMatchObject({ id: first.record.id, artifacts: [{ artifactId: "artifact-first" }] });

    const completed = { ...assistant, blocks: [first, { ...second, record: { ...second.record, seq: 90, finishedAt: 5,
      artifactId: "artifact-second", artifactKind: "image", artifactMediaType: "image/png", outputPreview: "Second image inspected" } }],
      artifacts: [firstImage, secondImage] };
    recordStreamingToolUpdate(assistant, completed, 1);
    const updated = projectRecentMessagesToTurns([user, completed], true, 1, cache, "gallery-owner").turns[0];
    expect(updated.committedCells).toHaveLength(1);
    expect(updated.committedCells[0]).toMatchObject({ id: first.record.id, toolCallRecords: [
      first.record, expect.objectContaining({ id: second.record.id, seq: 90, outputPreview: "Second image inspected" }),
    ], artifacts: [{ artifactId: "artifact-first", toolCallId: first.record.id }, { artifactId: "artifact-second", toolCallId: second.record.id }] });

    const late = { ...completed, artifacts: [...completed.artifacts, { ...secondImage, artifactId: "artifact-extra", summary: "Later image output" }] };
    const withLateArtifact = projectRecentMessagesToTurns([user, late], true, 1, cache, "gallery-owner").turns[0];
    expect(withLateArtifact.committedCells).toHaveLength(1);
    expect(withLateArtifact.committedCells[0]).toMatchObject({ id: first.record.id, artifacts: [
      { artifactId: "artifact-first", toolCallId: first.record.id },
      { artifactId: "artifact-second", toolCallId: second.record.id },
      { artifactId: "artifact-extra", toolCallId: second.record.id },
    ] });
    expect(withLateArtifact.finalAnswerCell).toBeNull();
  });
});

describe("chat surface explicit projection", () => {
  it("does not rescan 512 unchanged tool blocks for input references on each of 64 text frames", () => {
    let reads = 0;
    const tools: ContentBlock[] = Array.from({ length: 512 }, (_, index) => {
      const block: ContentBlock = { type: "tool_call", record: { id: `perf-tool-${index}`, name: "read_file",
        args: { path: `file-${index}.ts` }, status: "success", outputPreview: "done", startedAt: 1, finishedAt: 2 } };
      Object.defineProperty(block, "type", { get: () => { reads += 1; return "tool_call"; } });
      return block;
    });
    const text: Extract<ContentBlock, { type: "text" }> = { type: "text", itemId: "perf-answer", content: "seed",
      status: "in_progress", source: "model_final", isStreaming: true };
    let assistant = message("perf-assistant", "assistant", [...tools, text], { isStreaming: true });
    const user = message("perf-user", "user", [], { content: "inspect" });
    // The previous pre-cache path made these three reference passes per frame.
    const baselineStarted = performance.now();
    for (let frame = 0; frame < 64; frame++) {
      const blocks = assistant.blocks!;
      blocks.flatMap(block => block.type === "user_input" ? [block.userMessageId] : []);
      blocks.flatMap(block => block.type === "user_input" ? [block.userMessageId] : []);
      blocks.some(block => block.type === "user_input");
    }
    const legacyReads = reads;
    const baselineMs = performance.now() - baselineStarted;
    projectMessagesToTurns([user, assistant], true);
    reads = 0;
    const started = performance.now();
    for (let frame = 0; frame < 64; frame++) {
      const previousText = assistant.blocks!.at(-1) as typeof text;
      const next = { ...assistant, blocks: [...tools, { ...previousText, content: previousText.content + ` frame-${frame}` }] };
      recordStreamingTextUpdate(assistant, next, tools.length);
      assistant = next;
      const turn = projectMessagesToTurns([user, assistant], true)[0];
      expect(turn.activeCell?.kind).toBe("streaming_assistant_tail");
    }
    console.info("PERF", JSON.stringify({ scenario: "streaming-tool-turn-input-references", toolBlocks: 512, frames: 64,
      legacyBlockReads: legacyReads, currentBlockReads: reads, baselineMs, elapsedMs: performance.now() - started }));
    expect(legacyReads).toBe(512 * 64 * 3);
    expect(reads).toBeLessThan(legacyReads / 10);
  });

  it("rebuilds input references on a new boundary and keeps changed authored input current", () => {
    const user = message("input-owner", "user", [], { content: "original" });
    const steer = message("input-steer", "user", [], { content: "first steering input" });
    const assistant = message("input-answer", "assistant", [{ type: "text", content: "working", itemId: "input-text" }]);
    expect(projectMessagesToTurns([user, assistant, steer], false)).toHaveLength(2);
    const admitted = { ...assistant, blocks: [...assistant.blocks!, { type: "user_input" as const, userMessageId: steer.id }] };
    const first = projectMessagesToTurns([user, admitted, steer], false);
    expect(first).toHaveLength(1);
    const edited = { ...steer, content: "corrected steering input" };
    expect(projectMessagesToTurns([user, admitted, edited], false)[0].workItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "user", id: steer.id, cell: expect.objectContaining({ content: edited.content }) }),
    ]));
    const replaced = { ...admitted, blocks: [...assistant.blocks!] };
    expect(projectMessagesToTurns([user, replaced, edited], false)).toHaveLength(2);
  });

  it("rebuilds current tool image ownership across streamed results and output receipts", () => {
    const record = { id: "image-tool", name: "browser_control", args: { action: "screenshot" }, status: "running" as const, startedAt: 1 };
    const block: ContentBlock = { type: "tool_call", record };
    const artifact = { artifactId: "one", kind: "image" as const, summary: "Screenshot", source: "tool" as const, toolCallId: record.id };
    const assistant = message("assistant-4", "assistant", [block], { artifacts: [artifact, { ...artifact, artifactId: "two" }], isStreaming: true });
    const messages = [message("user-1", "user"), message("assistant-2", "assistant"), message("user-3", "user"), assistant];
    const cache = createRecentTurnProjectionCache();
    expect(projectRecentMessagesToTurns(messages, true, 1, cache, "images").turns[0].committedCells[0]).toMatchObject({
      artifacts: [{ artifactId: "one" }, { artifactId: "two" }],
    });

    const completed = { ...assistant, blocks: [{ ...block, record: { ...record, status: "success" as const,
      artifactId: "one", artifactKind: "image", artifactMediaType: "image/png" } }] };
    recordStreamingToolUpdate(assistant, completed, 0);
    expect(streamingMessageUpdate(completed)?.changes.get(0)).toBe("tool");
    const completedMessages = [...messages.slice(0, -1), completed];
    inheritMessageTopology(messages, completedMessages, messages.length - 1);
    expect(projectRecentMessagesToTurns(completedMessages, true, 1, cache, "images").turns[0].committedCells[0]).toMatchObject({
      artifacts: [{ artifactId: "one" }, { artifactId: "two" }],
    });

    const output = { ...completed, blocks: [{ ...completed.blocks[0], record: { ...completed.blocks[0].record, outputPreview: "Screenshot captured" } }] };
    recordStreamingToolUpdate(completed, output, 0);
    expect(streamingMessageUpdate(output)?.changes.get(0)).toBe("tool_output");
    expect(projectMessagesToTurns([output], true)[0].committedCells[0]).toMatchObject({
      artifacts: [{ artifactId: "one" }, { artifactId: "two" }],
    });

    const removed = { ...output, artifacts: [artifact], blocks: [{ ...output.blocks[0], record: { ...output.blocks[0].record, outputPreview: "Updated screenshot output" } }] };
    recordStreamingToolUpdate(output, removed, 0);
    expect(streamingMessageUpdate(removed)?.changes.get(0)).toBe("tool_output");
    expect(projectMessagesToTurns([removed], true)[0].committedCells[0]).toMatchObject({ artifacts: [{ artifactId: "one" }] });
  });

  it("reuses a tool image cell across text deltas and refreshes it when another image arrives", () => {
    const record = { id: "image-tool", name: "browser_control", args: { action: "screenshot" }, status: "success" as const, startedAt: 1 };
    const tool: ContentBlock = { type: "tool_call", record };
    const note: ContentBlock = { type: "text", source: "commentary", content: "Inspecting", itemId: "note", status: "completed" };
    const artifact = { artifactId: "image-one", kind: "image" as const, summary: "Screenshot", source: "tool" as const, toolCallId: record.id };
    const assistant = message("assistant-2", "assistant", [tool, note], { artifacts: [artifact], isStreaming: true });
    const first = projectMessagesToTurns([assistant], true)[0].committedCells[0];
    const updated = { ...assistant, blocks: [tool, { ...note, content: "Inspecting the controls" }] };
    expect(projectMessagesToTurns([updated], true)[0].committedCells[0]).toBe(first);
    const secondImage = { ...updated, artifacts: [artifact, { ...artifact, artifactId: "image-two" }] };
    const next = projectMessagesToTurns([secondImage], true)[0].committedCells[0];
    expect(next).not.toBe(first);
    expect(next).toMatchObject({ artifacts: [{ artifactId: "image-one" }, { artifactId: "image-two" }] });
  });

  it("keeps browser and code-cell images with their tool evidence instead of the answer", () => {
    const screenshot: ContentBlock = { type: "tool_call", record: {
      id: "browser-capture", name: "browser_control", args: { action: "screenshot" }, status: "success", startedAt: 1,
      artifactId: "screen", artifactKind: "image", artifactMediaType: "image/png",
    } };
    const assistant = message("assistant-2", "assistant", [screenshot, { type: "text", source: "model_final", content: "Done", status: "completed" }], {
      artifacts: [
        { artifactId: "screen", kind: "image", summary: "Code cell image", mediaType: "image/png" },
        { artifactId: "code-output", kind: "image", summary: "Code cell image", mediaType: "image/png", source: "tool", toolCallId: "code-owner", operation: "tool_exec" },
        { artifactId: "generated", kind: "image", summary: "Generated image", mediaType: "image/png", source: "image_generation" },
      ],
    });
    const turn = projectMessagesToTurns([assistant], false)[0];
    expect(turn.finalAnswerCell?.artifacts?.map((artifact) => artifact.artifactId)).toEqual(["generated"]);
    expect(turn.committedCells.find((cell) => cell.id === "browser-capture")).toMatchObject({
      kind: "activity", collapsed: true, artifacts: [{ artifactId: "screen", toolCallId: "browser-capture", source: "tool" }],
    });
    expect(turn.committedCells.find((cell) => cell.kind === "activity" && cell.artifacts?.some((artifact) => artifact.artifactId === "code-output")))
      .toMatchObject({ kind: "activity", activityKind: "commandExecution", collapsed: true, title: "代码执行输出" });
    expect(assistant.artifacts[0].source).toBeUndefined();
  });

  it("does not float an image into the answer while its earlier tool owner is paged out", () => {
    const assistant = message("assistant-2", "assistant", [], { toolPage: { before: 40, remaining: 40, total: 80 },
      artifacts: [{ artifactId: "old-screen", kind: "image", summary: "Screenshot", source: "tool", toolCallId: "earlier-browser" }],
    });
    const before = projectMessagesToTurns([assistant], false)[0];
    expect(before.finalAnswerCell).toBeNull();
    expect(before.committedCells).toHaveLength(0);
    const loaded = { ...assistant, blocks: [{ type: "tool_call" as const, record: {
      id: "earlier-browser", name: "browser_control", args: { action: "screenshot" }, status: "success" as const, startedAt: 1,
    } }] };
    expect(projectMessagesToTurns([loaded], false)[0].committedCells[0]).toMatchObject({
      kind: "activity", artifacts: [{ artifactId: "old-screen", toolCallId: "earlier-browser" }],
    });
  });

  it("reuses unchanged tool cells while thinking and answer text grow", () => {
    const tool: ContentBlock = {
      type: "tool_call", record: { id: "read-one", name: "run_command", args: { command: "npm test" }, status: "success", startedAt: 1, finishedAt: 2, stdoutPreview: "passed\n".repeat(200) },
    };
    const note: ContentBlock = { type: "text", itemId: "note", source: "commentary", content: "Checking the files", status: "completed" };
    const thinking: ContentBlock = { type: "thinking", item_id: "reason", source: "provider", providerReasoningType: "reasoning_content", content: "Working" };
    const first = message("assistant-2", "assistant", [note, tool, thinking], { isStreaming: true, isThinkingStreaming: true });
    const before = projectMessagesToTurns([first], true)[0];
    const second = { ...first, blocks: [note, tool, { ...thinking, content: "Working on the result" }] };
    const after = projectMessagesToTurns([second], true)[0];
    expect(after.committedCells[0]).toBe(before.committedCells[0]);
    expect(after.committedCells[1]).toBe(before.committedCells[1]);
    expect(after.committedCells[2]).not.toBe(before.committedCells[2]);

    const changedTool: ContentBlock = { ...tool, record: { ...tool.record, stdoutPreview: "updated output" } };
    const updated = projectMessagesToTurns([{ ...second, blocks: [note, changedTool, thinking] }], true)[0];
    expect(updated.committedCells[1]).not.toBe(after.committedCells[1]);
    expect(updated.committedCells[1]).toMatchObject({ kind: "exec", stdoutFull: "updated output" });
  });

  it("invalidates a reused tool projection when its semantic segment closes", () => {
    const tool: ContentBlock = { type: "tool_call", record: { id: "tool", name: "read_file", args: { path: "a.ts" }, status: "success", startedAt: 1 } };
    const assistant = message("assistant-2", "assistant", [tool], { isStreaming: true });
    const before = projectMessagesToTurns([assistant], true)[0].committedCells[0];
    const next = projectMessagesToTurns([{ ...assistant, blocks: [tool, { type: "text", itemId: "next", source: "commentary", content: "Next step", status: "completed" }] }], true)[0].committedCells[0];
    expect(next).not.toBe(before);
    expect(next).toMatchObject({ segmentClosed: true });
  });

  it("keeps the active user turn streaming before the assistant envelope exists", () => {
    const turns = projectMessagesToTurns([
      message("user-live", "user", [], { content: "执行三个工具" }),
    ], true);

    expect(turns[0]).toEqual(expect.objectContaining({
      id: "user-live",
      status: "streaming",
      finalAnswerCell: null,
    }));
  });

  it("preserves final-answer text around an interleaved image generation result", () => {
    const turns = projectMessagesToTurns([
      message("user-1", "user", [], { content: "画一只猫" }),
      message("assistant-2", "assistant", [
        { type: "text", itemId: "intro", content: "好的，我来生成这张图片。\n\n", source: "reply", status: "completed" },
        {
          type: "progress",
          id: "image-progress",
          stage: "image_generation",
          status: "completed",
          message: "图像生成完成",
          timestamp: 2,
        },
        { type: "text", itemId: "done", content: "图像已经为你生成好了。", source: "reply", status: "completed" },
      ], {
        artifacts: [{ artifactId: "image-1", kind: "image", summary: "生成图片", mediaType: "image/png" }],
      }),
    ], false);

    expect(turns[0]?.finalAnswerCell).toMatchObject({
      markdownSource: "好的，我来生成这张图片。\n\n图像已经为你生成好了。",
      markdownBeforeArtifacts: "好的，我来生成这张图片。\n\n",
      markdownAfterArtifacts: "图像已经为你生成好了。",
    });
  });

  it("restores image placement from a durable UTF-16 text anchor when provider text was merged", () => {
    const intro = "好的🙂，我来生成这张图片。\n\n";
    const completion = "图像已经为你生成好了。";
    const turns = projectMessagesToTurns([
      message("user-3", "user", [], { content: "画一只猫" }),
      message("assistant-4", "assistant", [{
        type: "text",
        itemId: "agent-message",
        content: `${intro}${completion}`,
        source: "model_final",
        status: "completed",
      }], {
        artifacts: [{
          artifactId: "image-anchored",
          kind: "image",
          summary: "生成图片",
          mediaType: "image/png",
          textOffset: intro.length,
        }],
      }),
    ], false);

    expect(turns[0]?.finalAnswerCell).toMatchObject({
      markdownSource: `${intro}${completion}`,
      markdownBeforeArtifacts: intro,
      markdownAfterArtifacts: completion,
    });
  });

  it("restores legacy merged image replies before the adapter completion sentence", () => {
    const intro = "好的，我来生成这张图片。\n\n";
    const completion = "图像已经为你生成好了。";
    const turns = projectMessagesToTurns([
      message("user-5", "user", [], { content: "画一只猫" }),
      message("assistant-6", "assistant", [
        {
          type: "text",
          itemId: "legacy-agent-message",
          content: `${intro}${completion}`,
          source: "model_final",
          status: "completed",
        },
        {
          type: "progress",
          id: "legacy-image-progress",
          stage: "image_generation",
          status: "completed",
          message: "图像生成完成",
          timestamp: 6,
        },
      ], {
        artifacts: [{
          artifactId: "legacy-image",
          kind: "image",
          summary: "生成图片",
          mediaType: "image/png",
        }],
      }),
    ], false);

    expect(turns[0]?.finalAnswerCell).toMatchObject({
      markdownSource: `${intro}${completion}`,
      markdownBeforeArtifacts: intro,
      markdownAfterArtifacts: completion,
    });
  });

  it("pairs a user message with one assistant turn and final answer", () => {
    const turns = projectMessagesToTurns([
      message("user-1", "user", [], { content: "Change it" }),
      message("assistant-2", "assistant", [
        {
          type: "text",
          itemId: "agent-message",
          content: "Done",
          status: "completed",
          source: "model_final",
          isStreaming: false,
        },
      ]),
    ], false);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.userCell?.content).toBe("Change it");
    expect(turns[0]?.finalAnswerCell?.markdownSource).toBe("Done");
    expect(turns[0]?.committedCells).toEqual([]);
  });

  it("projects commentary into the visible ordered work trace", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "process",
        id: "commentary-1",
        itemKind: "process_text",
        content: "我先查询官方天气来源。",
        source: "commentary",
        status: "completed",
        timestamp: 1,
      }]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "thinking",
        id: "commentary-1",
        source: "commentary",
        content: "我先查询官方天气来源。",
      }),
    ]);
  });

  it("projects command activity from explicit tool metadata", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "tool_call",
        record: {
          id: "cmd-1",
          name: "arbitrary_name",
          args: { command: "npm test" },
          status: "success",
          resultKind: "command",
          activityKind: "commandExecution",
          startedAt: 1,
        },
      }]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({ kind: "exec", command: "npm test", status: "success" }),
    ]);
  });

  it("projects task, send_message, and task_stop through the Codex collaboration history-cell path", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [
        {
          type: "tool_call",
          record: {
            id: "task-1",
            name: "task",
            args: {
              description: "审计渲染链路",
              prompt: "请完整审计渲染链路并返回证据。",
              agent_type: "reviewer",
            },
            status: "success",
            resultKind: "subagent",
            activityKind: "genericTool",
            outputPreview: "Background subagent subagent-a1b2c3d4 started.",
            startedAt: 1,
            finishedAt: 2,
          },
        },
        {
          type: "tool_call",
          record: {
            id: "message-1",
            name: "send_message",
            args: { recipient: "Kepler", message: "优先核对真实生产问题。" },
            status: "success",
            resultKind: "subagent",
            activityKind: "genericTool",
            startedAt: 3,
            finishedAt: 4,
          },
        },
        {
          type: "tool_call",
          record: {
            id: "stop-1",
            name: "task_stop",
            args: { subagent_id: "Kepler" },
            status: "success",
            resultKind: "subagent",
            activityKind: "genericTool",
            startedAt: 5,
            finishedAt: 6,
          },
        },
      ]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "collaboration",
        action: "delegated",
        entries: [{
          agentId: "subagent-a1b2c3d4",
          agentLabel: "审计渲染链路",
          content: "请完整审计渲染链路并返回证据。",
        }],
      }),
      expect.objectContaining({
        kind: "collaboration",
        action: "sent_message",
        entries: [{
          agentId: "Kepler",
          agentLabel: "Kepler",
          agentIdentity: undefined,
          agentRecipientConfirmed: false,
          content: "优先核对真实生产问题。",
        }],
      }),
      expect.objectContaining({
        kind: "collaboration",
        action: "closed",
        entries: [{ agentId: "Kepler", agentLabel: "Kepler", agentIdentity: undefined, agentRecipientConfirmed: false }],
      }),
    ]);
  });

  it("retains parallel task records when their results do not identify started agents", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "tool_call",
        record: {
          id: "task-parallel",
          name: "task",
          args: {
            parallel_tasks: [
              { description: "审计前端", prompt: "检查前端。", agent_type: "explore" },
              { description: "审计后端", prompt: "检查后端。", agent_type: "reviewer" },
            ],
          },
          status: "success",
          resultKind: "subagent",
          activityKind: "genericTool",
          startedAt: 1,
        },
      }]),
    ], false);

    const [cell] = turns[0]?.committedCells ?? [];
    expect(cell).toMatchObject({
      kind: "activity",
      status: "done",
      toolCallRecords: [expect.objectContaining({ id: "task-parallel" })],
    });
  });

  it("retains mixed parallel failure evidence alongside only the child that actually started", () => {
    const record = { id: "task-mixed", name: "task", args: { parallel_tasks: [
      { description: "Started", prompt: "First" }, { description: "Rejected", prompt: "Second" },
    ] }, status: "failed" as const, resultKind: "subagent" as const, activityKind: "genericTool" as const,
      startedAt: 1, outputPreview: "Second task was rejected", delegations: [
        { agent_id: "subagent-actual", name: "Started", status: "running", started_at: 2 },
      ] };
    const turn = projectMessagesToTurns([message("assistant-mixed", "assistant", [{ type: "tool_call", record }])], false)[0];
    expect(turn.committedCells).toEqual([
      expect.objectContaining({ kind: "collaboration", entries: [expect.objectContaining({ agentId: "subagent-actual" })] }),
      expect.objectContaining({ kind: "activity", toolCallRecords: [expect.objectContaining({ outputPreview: "Second task was rejected" })] }),
    ]);
  });

  it("does not assign an incomplete parallel receipt to an arbitrary task", () => {
    const turn = projectMessagesToTurns([message("assistant-incomplete", "assistant", [{ type: "tool_call", record: {
      id: "task-incomplete", name: "task", args: { parallel_tasks: [
        { description: "First", prompt: "One" }, { description: "Second", prompt: "Two" },
      ] }, status: "success", startedAt: 1, outputPreview: "subagent-actual",
    } }])], false)[0];
    expect(turn.committedCells).toEqual([expect.objectContaining({ kind: "activity",
      toolCallRecords: [expect.objectContaining({ outputPreview: "subagent-actual" })] })]);
  });

  it("keeps an unstarted task as a real tool action while the request is running", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "tool_call",
        record: {
          id: "task-live",
          name: "task",
          args: {
            parallel_tasks: [
              { description: "子任务一", prompt: "读取 fact-1.txt", agent_type: "explore" },
              { description: "子任务二", prompt: "读取 fact-2.txt", agent_type: "explore" },
            ],
          },
          status: "running",
          resultKind: "subagent",
          activityKind: "genericTool",
          startedAt: 1,
        },
      }]),
    ], true);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "activity",
        status: "running",
        toolCallRecords: [expect.objectContaining({ id: "task-live" })],
      }),
    ]);
  });

  it("keeps completed command output visible from the typed tool result", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "tool_call",
        record: {
          id: "cmd-output",
          name: "run_command",
          args: { command: "npm run check" },
          status: "success",
          resultKind: "command",
          activityKind: "commandExecution",
          summary: "importantTotal: 1034\nhardcodedMotionValues: 0",
          startedAt: 1,
        },
      }]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "exec",
        collapsed: true,
        stdoutFull: "importantTotal: 1034\nhardcodedMotionValues: 0",
      }),
    ]);
  });

  it.each([
    [0, "success", false], [7, "failed", false],
    [0, "success", true], [7, "failed", true],
  ] as const)("projects command exit %s as %s while preserving a successful tool receipt (restored=%s)", (exitCode, status, restored) => {
    const command = `printf CONTROLLED_COMMAND_OUTPUT; exit ${exitCode}`;
    const started = reduceToolCallStart(new Map(), {
      type: "tool_call", id: "native-command-exit", name: "run_command", args: { command },
      status: "running", result_kind: "command", activity_kind: "commandExecution",
      command_presentation: { command, cwd: "C:/owner", started_at_ms: 100 }, execution_started_at: 110,
    }, 100);
    const completed = reduceToolCallResult(started, {
      type: "tool_result", id: "native-command-exit", status: "success", is_error: false,
      summary: `Exit code: ${exitCode}\nBackground command cmd-native (${exitCode === 0 ? "completed" : "failed"})`,
      stdout_preview: "CONTROLLED_COMMAND_OUTPUT", stderr_preview: "", exit_code: exitCode,
      result_kind: "command", activity_kind: "commandExecution",
    }, 200);
    const record = completed.get("native-command-exit")!;
    const before = structuredClone(record);
    const live = [message("assistant-1", "assistant", [{ type: "tool_call", record }])];
    const messages = restored ? hydrateMessages(live) : live;
    const [turn] = projectMessagesToTurns(messages, false, "C:/owner");
    expect(turn.committedCells).toEqual([expect.objectContaining({
      kind: "exec", id: record.id, status, exitCode, command,
      executionStartedAt: 110, stdoutFull: "CONTROLLED_COMMAND_OUTPUT", stderrFull: "",
    })]);
    expect(record.status).toBe("success");
    expect(messages[0].blocks?.[0]).toMatchObject({ type: "tool_call", record: { status: "success", exitCode } });
    expect(record).toEqual(before);
  });

  it("removes the command result status envelope from stdout", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "tool_call",
        record: {
          id: "cmd-envelope",
          name: "run_command",
          args: { command: "Get-ChildItem" },
          status: "success",
          resultKind: "command",
          activityKind: "commandExecution",
          summary: "Exit code: 0\n\nsrc\\app.ts\nsrc\\main.ts",
          startedAt: 1,
        },
      }]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "exec",
        exitCode: 0,
        stdoutFull: "src\\app.ts\nsrc\\main.ts",
      }),
    ]);
  });

  it("keeps empty typed command streams empty instead of rendering the model transport receipt", () => {
    const turns = projectMessagesToTurns([message("assistant-1", "assistant", [{ type: "tool_call", record: {
      id: "empty-command", name: "run_command", args: { command: "exit 0" }, status: "success", startedAt: 1,
      resultKind: "command", stdoutPreview: "", stderrPreview: "", exitCode: 0,
      outputPreview: "output_bytes: 0\nnext_cursor: 0\nmore_output: false", summary: "Exit code: 0\nMODEL RECEIPT",
    } }])], false);
    expect(turns[0]?.committedCells).toEqual([expect.objectContaining({ kind: "exec", stdoutFull: "", stderrFull: "", exitCode: 0 })]);
  });

  it("decodes the known historical command snapshot body while preserving command-printed protocol words", () => {
    const body = "output_bytes: this was printed by the program\nnext_cursor: literal log";
    const turns = projectMessagesToTurns([message("assistant-1", "assistant", [{ type: "tool_call", record: {
      id: "legacy-snapshot", name: "run_command", args: { command: "echo log" }, status: "success", startedAt: 1,
      resultKind: "command", outputPreview: `Exit code: 0\nBackground command cmd-real (completed)\noutput_bytes: 70\nnext_cursor: 70\nmore_output: false\n\n<untrusted_tool_result source="monitor">\n${body}\n</untrusted_tool_result>`,
    } }])], false);
    expect(turns[0]?.committedCells).toEqual([expect.objectContaining({ kind: "exec", stdoutFull: body })]);
  });

  it("does not render typed stderr again through the combined output preview", () => {
    const stderr = "Expected ',', got '{'\nSyntaxError: missing ) after argument list";
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "tool_call",
        record: {
          id: "cmd-stderr",
          name: "run_command",
          args: { command: "node -e broken" },
          status: "failed",
          resultKind: "command",
          activityKind: "commandExecution",
          outputPreview: stderr,
          stderrPreview: stderr,
          summary: `Exit code: 1 (failed)\n\n${stderr}`,
          startedAt: 1,
        },
      }]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "exec",
        exitCode: 1,
        stdoutFull: "",
        stdoutPreview: [],
        stderrFull: stderr,
      }),
    ]);
  });

  it("keeps List, Search, and Read semantic kinds when broad file metadata is split", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [
        {
          type: "tool_call",
          record: {
            id: "list-1",
            name: "list_files",
            args: { directory: "frontend/src.v2/chat" },
            status: "success",
            resultKind: "file",
            activityKind: "workspaceSearch",
            displayHint: "List",
            summary: "frontend/src.v2/chat/ (26 entries)\n  ChatPane.tsx",
            startedAt: 1,
          },
        },
        {
          type: "tool_call",
          record: {
            id: "search-1",
            name: "grep_files",
            args: { pattern: "AgentTimeline", path: "frontend/src.v2" },
            status: "success",
            resultKind: "file",
            activityKind: "workspaceSearch",
            displayHint: "Search",
            summary: "frontend/src.v2/agent-loop/components/AgentTimeline.tsx:1",
            startedAt: 2,
          },
        },
        {
          type: "tool_call",
          record: {
            id: "read-1",
            name: "read_file",
            args: { file_path: "frontend/src.v2/chat/ChatPane.tsx" },
            status: "success",
            resultKind: "file",
            activityKind: "fileRead",
            displayHint: "Read",
            summary: "line one\nline two\n\n[content_hash: abc]",
            startedAt: 3,
          },
        },
      ]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({ kind: "activity", activityKind: "workspaceList", subtitle: "frontend/src.v2/chat · 26 项" }),
      expect.objectContaining({ kind: "activity", activityKind: "workspaceSearch", subtitle: "AgentTimeline · frontend/src.v2 · 1 个文件" }),
      expect.objectContaining({ kind: "activity", activityKind: "fileRead", subtitle: "frontend/src.v2/chat/ChatPane.tsx · 2 行" }),
    ]);
  });

  it("projects a typed file change as a diff cell", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "tool_call",
        record: {
          id: "edit-1",
          name: "arbitrary_name",
          args: { file_path: "src/app.ts" },
          status: "success",
          resultKind: "edit",
          activityKind: "fileChange",
          diff: { plus: 2, minus: 1, patch: "@@\n-old\n+new" },
          startedAt: 1,
        },
      }]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({ kind: "activity", id: "edit-1" }),
      expect.objectContaining({ kind: "diff", files: [expect.objectContaining({ path: "src/app.ts" })] }),
    ]);
  });

  it("preserves each consecutive edit and its own patch before the final file summary", () => {
    const edit = (id: string, filePath: string, plus: number, minus: number, patch: string) => ({
      type: "tool_call" as const,
      record: {
        id,
        name: "apply_patch",
        args: { file_path: filePath },
        status: "success" as const,
        resultKind: "edit",
        activityKind: "fileChange" as const,
        diff: { plus, minus, patch },
        startedAt: plus + minus,
      },
    });
    const cells = projectMessagesToTurns([message("assistant-animated", "assistant", [
      edit("edit-a-1", "src/a.ts", 1, 1, "@@ first"),
      edit("edit-a-2", "src/a.ts", 6, 3, "@@ second"),
      edit("edit-b", "src/b.ts", 2, 0, "@@ b"),
    ])], false)[0]?.committedCells ?? [];

    expect(cells.map((cell) => cell.id)).toEqual(["edit-a-1", "edit-a-2", "edit-b", "diff-assistant-animated-files"]);
    expect(cells[0]).toEqual(expect.objectContaining({
      kind: "activity",
      toolCallRecords: [expect.objectContaining({ id: "edit-a-1", diff: { plus: 1, minus: 1, patch: "@@ first" } })],
    }));
    expect(cells[1]).toEqual(expect.objectContaining({
      toolCallRecords: [expect.objectContaining({ id: "edit-a-2", diff: { plus: 6, minus: 3, patch: "@@ second" } })],
    }));
  });

  it("shows write events and appends one aggregate diff after them", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [
        {
          type: "tool_call",
          record: {
            id: "write-running",
            name: "write_file",
            args: { file_path: "src/running.ts" },
            status: "running",
            resultKind: "edit",
            activityKind: "fileChange",
            displayHint: "Write",
            startedAt: 1,
          },
        },
        ...["src/a.ts", "src/b.ts"].map((filePath, index) => ({
          type: "tool_call" as const,
          record: {
            id: `edit-${index}`,
            name: "write_file",
            args: { file_path: filePath },
            status: "success" as const,
            resultKind: "edit",
            activityKind: "fileChange",
            diff: { plus: index + 1, minus: index },
            startedAt: index + 2,
          },
        })),
      ]),
    ], true);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "activity",
        title: "编辑 src/running.ts",
      }),
      expect.objectContaining({ kind: "activity", id: "edit-0" }),
      expect.objectContaining({ kind: "activity", id: "edit-1" }),
      expect.objectContaining({
        kind: "diff",
        files: [
          expect.objectContaining({ path: "src/a.ts", additions: 1, deletions: 0 }),
          expect.objectContaining({ path: "src/b.ts", additions: 2, deletions: 1 }),
        ],
        summary: { added: 3, deleted: 1, modifiedFiles: 2 },
      }),
    ]);
  });

  it("keeps non-consecutive edit rows and uses the newest patch per path in the final aggregate", () => {
    const edit = (
      id: string,
      filePath: string,
      plus: number,
      minus: number,
      patch: string,
    ) => ({
      type: "tool_call" as const,
      record: {
        id,
        name: "apply_patch",
        args: { file_path: filePath },
        status: "success" as const,
        resultKind: "edit",
        activityKind: "fileChange",
        diff: { plus, minus, patch },
        startedAt: plus + minus,
      },
    });
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [
        edit("edit-a-1", "src/a.ts", 2, 1, "@@ first"),
        {
          type: "tool_call",
          record: {
            id: "command-between-edits",
            name: "exec_command",
            args: { command: "npm test" },
            status: "success",
            activityKind: "commandExecution",
            startedAt: 4,
            finishedAt: 5,
          },
        },
        edit("edit-b", "src/b.ts", 3, 0, "@@ b"),
        edit("edit-a-2", "src/a.ts", 1, 2, "@@ latest"),
      ]),
    ], false);

    const cells = turns[0]?.committedCells ?? [];
    expect(cells.map((cell) => cell.id)).toEqual([
      "edit-a-1",
      "command-between-edits",
      "edit-b",
      "edit-a-2",
      "diff-assistant-1-files",
    ]);
    expect(cells[0]).toEqual(expect.objectContaining({ kind: "activity" }));
    expect(cells[2]).toEqual(expect.objectContaining({ kind: "activity" }));
    expect(cells.filter((cell) => cell.kind === "diff")).toHaveLength(1);
    expect(cells.at(-1)).toEqual(expect.objectContaining({
      kind: "diff",
      files: [
        expect.objectContaining({ path: "src/a.ts", patch: "@@ latest", additions: 3, deletions: 3 }),
        expect.objectContaining({ path: "src/b.ts", patch: "@@ b", additions: 3, deletions: 0 }),
      ],
    }));
  });

  it("merges path aliases only in the final summary and preserves both edit actions", () => {
    const turns = projectMessagesToTurns([message("assistant-paths", "assistant", [
      {
        type: "tool_call",
        record: {
          id: "edit-absolute",
          name: "apply_patch",
          args: { file_path: "C:\\Desktop\\MiniCode\\src\\App.ts" },
          status: "success",
          resultKind: "edit",
          activityKind: "fileChange",
          diff: { plus: 2, minus: 0, patch: "@@ absolute" },
          startedAt: 1,
        },
      },
      {
        type: "tool_call",
        record: {
          id: "edit-relative",
          name: "apply_patch",
          args: { file_path: "src/app.ts" },
          status: "success",
          resultKind: "edit",
          activityKind: "fileChange",
          diff: { plus: 1, minus: 1, patch: "@@ latest" },
          startedAt: 2,
        },
      },
    ])], false, "C:\\Desktop\\MiniCode");

    const cells = turns[0]?.committedCells ?? [];
    expect(cells.filter((cell) => cell.kind === "activity")).toHaveLength(2);
    expect(cells.filter((cell) => cell.kind === "diff")).toEqual([
      expect.objectContaining({
        files: [expect.objectContaining({
          path: "src/app.ts",
          patch: "@@ latest",
          additions: 3,
          deletions: 1,
        })],
        summary: { added: 3, deleted: 1, modifiedFiles: 1 },
      }),
    ]);
  });

  it("keeps failed terminal tool details collapsed until the row is opened", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "tool_call",
        record: {
          id: "fetch-1",
          name: "web_fetch",
          args: { url: "https://example.com/news" },
          status: "failed",
          resultKind: "web",
          activityKind: "webSearch",
          displaySummary: "网页读取失败",
          inputSummary: "https://example.com/news",
          outputPreview: "Fetch failed",
          startedAt: 1,
          finishedAt: 2,
        },
      }]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "activity",
        status: "failed",
        collapsed: true,
      }),
    ]);
  });

  it("formats historical MCP protocol names as server.tool activity labels", () => {
    const turns = projectMessagesToTurns([
      message("assistant-mcp", "assistant", [{
        type: "tool_call",
        record: {
          id: "mcp-1",
          name: "mcp__github__search_users",
          args: { query: "octocat" },
          status: "success",
          displaySummary: "Completed: mcp__github__search_users",
          startedAt: 1,
          finishedAt: 2,
        },
      }]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "activity",
        title: "github.search_users",
      }),
    ]);
  });

  it("adds one terminal error cell when a failed turn has no failed tool", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [], {
        terminalStatus: "failed",
        failureMessage: "Provider failed",
      }),
    ], false);

    expect(turns[0]?.status).toBe("failed");
    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({ kind: "error", message: "Provider failed", recoverable: false }),
    ]);
  });

  it("preserves recoverability on terminal assistant errors", () => {
    const turns = projectMessagesToTurns([
      message("assistant-retryable", "assistant", [], {
        terminalStatus: "failed",
        failureMessage: "Temporary network failure",
        failureRecoverable: true,
      }),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "error",
        message: "Temporary network failure",
        recoverable: true,
      }),
    ]);
  });

  it("shows source-less streaming text as an active answer until its role is known", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [
        {
          type: "text",
          itemId: "agent-message",
          content: "Partial",
          status: "in_progress",
          isStreaming: true,
        },
      ], { isStreaming: true }),
    ], true);

    expect(turns[0]?.activeCell).toEqual(expect.objectContaining({
      kind: "streaming_assistant_tail",
      id: "agent-message",
      partialMarkdown: "Partial",
    }));
    expect(turns[0]?.committedCells).toEqual([]);
    expect(turns[0]?.finalAnswerCell).toBeNull();
  });

  it("keeps only model_final in the reply while preserving commentary and suppressing settled reasoning", () => {
    const turns = projectMessagesToTurns([
      message("assistant-news", "assistant", [
        { type: "thinking", content: "First reasoning", source: "provider" },
        {
          type: "text",
          itemId: "commentary-1",
          content: "我来搜索一下今天的新闻。",
          source: "commentary",
          status: "completed",
          isStreaming: false,
        },
        {
          type: "tool_call",
          record: { id: "search-1", name: "web_search", args: {}, status: "success", startedAt: 2 },
        },
        { type: "thinking", content: "Second reasoning", source: "provider" },
        {
          type: "text",
          itemId: "commentary-2",
          content: "我获取几个主要新闻源的具体内容。",
          source: "commentary",
          status: "completed",
          isStreaming: false,
        },
        {
          type: "tool_call",
          record: { id: "fetch-1", name: "web_fetch", args: {}, status: "success", startedAt: 3 },
        },
        { type: "thinking", content: "Final reasoning", source: "provider" },
        {
          type: "text",
          itemId: "final-1",
          content: "这是今天的新闻摘要。",
          source: "model_final",
          status: "completed",
          isStreaming: false,
        },
      ]),
    ], false);

    expect(turns[0]?.finalAnswerCell?.markdownSource).toBe("这是今天的新闻摘要。");
    expect(turns[0]?.committedCells.map((cell) => cell.kind)).toEqual(["thinking", "activity", "thinking", "activity"]);
    expect(turns[0]?.committedCells.filter((cell) => cell.kind === "thinking").map((cell) => cell.source)).toEqual(["commentary", "commentary"]);
  });

  it("keeps a provider reasoning summary in the completed work trace", () => {
    const turns = projectMessagesToTurns([
      message("assistant-summary", "assistant", [
        {
          type: "thinking",
          content: "已核对提交链路并定位重复请求。",
          source: "provider",
          providerReasoningType: "reasoning_summary_text",
        },
        {
          type: "text",
          itemId: "final-1",
          content: "修复完成。",
          source: "model_final",
          status: "completed",
          isStreaming: false,
        },
      ]),
    ], false);

    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "thinking",
        content: "已核对提交链路并定位重复请求。",
        providerReasoningType: "reasoning_summary_text",
        isStreaming: false,
      }),
    ]);
    expect(turns[0]?.finalAnswerCell?.markdownSource).toBe("修复完成。");
  });

  it("keeps unclassified text in the live tail without committing it as an answer or narration", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "text",
        itemId: "pending-message",
        content: "我先检查相关文件。",
        source: "pending",
        status: "in_progress",
        isStreaming: true,
      }], { isStreaming: true }),
    ], true);

    expect(turns[0]?.activeCell).toMatchObject({
      kind: "streaming_assistant_tail", source: "pending", partialMarkdown: "我先检查相关文件。",
    });
    expect(turns[0]?.committedCells).toEqual([]);
    expect(turns[0]?.finalAnswerCell).toBeNull();
  });

  it("preserves commentary before the committed tool trace without settled reasoning", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [
        { type: "thinking", content: "Reasoning before commentary", source: "provider" },
        {
          type: "text",
          itemId: "commentary-1",
          content: "重新发起，将这些调研任务标记为只读以并行执行。",
          source: "commentary",
          status: "in_progress",
          isStreaming: true,
        },
        {
          type: "tool_call",
          record: {
            id: "tool-1",
            name: "start_subagent",
            args: {},
            status: "running",
            startedAt: 2,
          },
        },
      ], { isStreaming: true }),
    ], true);

    expect(turns[0]?.committedCells.map((cell) => cell.id)).toEqual(["commentary-1", "tool-1"]);
    expect(turns[0]?.activeCell).toBeNull();
    expect(turns[0]?.finalAnswerCell).toBeNull();
  });

  it("shows an explicitly labelled streaming item in the answer until completion", () => {
    const turns = projectMessagesToTurns([
      message("assistant-1", "assistant", [{
        type: "text",
        itemId: "final-message",
        content: "已经完成。",
        source: "model_final",
        status: "in_progress",
        isStreaming: true,
      }], { isStreaming: true }),
    ], true);

    expect(turns[0]?.activeCell).toEqual(expect.objectContaining({
      kind: "streaming_assistant_tail",
      id: "final-message",
      partialMarkdown: "已经完成。",
    }));
    expect(turns[0]?.finalAnswerCell).toBeNull();
    expect(turns[0]?.committedCells).toEqual([]);
  });

  it("limits recent turns without changing their content", () => {
    const messages = [
      message("user-1", "user", [], { content: "one" }),
      message("assistant-2", "assistant", [{
        type: "text", itemId: "agent-message", content: "first", status: "completed", isStreaming: false,
      }]),
      message("user-3", "user", [], { content: "two" }),
      message("assistant-4", "assistant", [{
        type: "text", itemId: "agent-message", content: "second", status: "completed", isStreaming: false,
      }]),
    ];

    const projected = projectRecentMessagesToTurns(messages, false, 1);

    expect(projected.hiddenTurnCount).toBe(1);
    expect(projected.totalTurnCount).toBe(2);
    expect(projected.turns[0]?.finalAnswerCell?.markdownSource).toBe("second");
  });

  it("reuses the recent turn boundary without walking the old prefix for every stream delta", () => {
    const messages = Array.from({ length: 200 }, (_, index) => ([
      message(`user-${index * 2 + 1}`, "user", [], { content: `question ${index}` }),
      message(`assistant-${index * 2 + 2}`, "assistant", [{
        type: "text",
        itemId: `answer-${index}`,
        content: `answer ${index}`,
        status: index === 199 ? "in_progress" : "completed",
        source: "model_final",
        isStreaming: index === 199,
      }], { isStreaming: index === 199 }),
    ])).flat();
    const cache = createRecentTurnProjectionCache();
    const first = projectRecentMessagesToTurns(messages, true, 40, cache, "conv-long");
    expect(first.hiddenTurnCount).toBe(160);

    Object.defineProperty(messages[2], "role", {
      configurable: true,
      get: () => {
        throw new Error("old prefix was scanned");
      },
    });
    const last = messages.at(-1)!;
    const nextMessages = messages.slice();
    nextMessages[nextMessages.length - 1] = {
      ...last,
      content: "answer 199 continued",
      blocks: [{
        type: "text",
        itemId: "answer-199",
        content: "answer 199 continued",
        status: "in_progress",
        source: "model_final",
        isStreaming: true,
      }],
    };

    inheritMessageTopology(messages, nextMessages, messages.length - 1);
    const second = projectRecentMessagesToTurns(nextMessages, true, 40, cache, "conv-long");

    expect(second.hiddenTurnCount).toBe(160);
    expect(second.turns.at(-1)?.finalAnswerCell).toBeNull();
  });

  it("rebuilds exact turn boundaries for a non-streaming middle replacement", () => {
    const messages = Array.from({ length: 60 }, (_, index) => ([
      message(`user-${index * 2 + 1}`, "user", [], { content: `question ${index}` }),
      message(`assistant-${index * 2 + 2}`, "assistant", [], { content: `answer ${index}` }),
    ])).flat();
    const cache = createRecentTurnProjectionCache();
    const initial = projectRecentMessagesToTurns(messages, true, 10, cache, "conv-reload");
    expect(initial.totalTurnCount).toBe(60);

    const replaced = messages.slice();
    replaced[1] = message("system-replacement", "system", [], { content: "notice" });
    const rebuilt = projectRecentMessagesToTurns(replaced, false, 10, cache, "conv-reload");

    expect(rebuilt.totalTurnCount).toBe(61);
    expect(rebuilt.hiddenTurnCount).toBe(51);
  });

  it("omits queued user and assistant placeholders inside the projector", () => {
    const turns = projectMessagesToTurns([
      message("user-visible", "user", [], { content: "visible" }),
      message("assistant-visible", "assistant", [], { content: "answer" }),
      message("user-queued", "user", [], { content: "queued", queueState: "queued" }),
      message("assistant-queued", "assistant", [], { queueState: "queued" }),
    ], true);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.userCell?.content).toBe("visible");
  });
});


it("projects restored partial response failures instead of hiding them behind answer text", () => {
  const turns = projectMessagesToTurns([message("assistant-partial", "assistant", [
    { type: "text", content: "I will inspect the files.", source: "partial", status: "partial" },
  ], { terminalStatus: "partial", failureMessage: "Provider protocol rejected", failureRecoverable: false })], false);
  expect(turns[0]?.committedCells).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "error", title: "响应未完整结束", message: "Provider protocol rejected" }),
  ]));
});

it("extracts structured memory_citation entries without misclassifying web URLs whose title mentions memory", () => {
  const turns = projectMessagesToTurns([
    message("user-mem", "user", [], { content: "How did we configure auth?" }),
    message("assistant-mem", "assistant", [
      {
        type: "text",
        itemId: "final-mem",
        content: "We used PKCE.",
        source: "model_final",
        status: "completed",
        providerRaw: {
          memory_citation: {
            entries: [
              { path: "memory/auth-notes.md", line_start: 12, line_end: 24, note: "PKCE callback configuration" },
            ],
            rollout_ids: ["rollout-42"],
          },
        },
      },
    ], {
      citations: [
        { url: "https://example.com/memory-leaks", title: "JavaScript Memory Leak Guide", source: "web" },
        { url: "memory://pref-1", title: "Explicit memory ref", source: "memory" },
      ],
    }),
  ], false);

  const memoryCitations = turns[0]?.finalAnswerCell?.turnDiagnostics?.memoryCitations ?? [];
  expect(memoryCitations.map((item) => item.title)).toEqual([
    "memory/auth-notes.md:12-24",
    "Explicit memory ref",
  ]);
  expect(memoryCitations.some((item) => item.title.includes("JavaScript Memory Leak Guide"))).toBe(false);
});

it("W9FDR-14: projects hydrated and live monitor(action=write_stdin) terminalInteractions into host ExecCell and standalone ExecCell", () => {
  const hydrated = hydrateMessages([
    message("assistant-stdin", "assistant", [
      {
        type: "tool_call",
        record: {
          id: "cmd-run-1",
          name: "run_command",
          args: { command: "python3 -i", run_in_background: true },
          status: "success",
          commandId: "cmd-99",
          startedAt: 100,
          finishedAt: 120,
        },
      },
      {
        type: "tool_call",
        record: {
          id: "mon-stdin-1",
          name: "monitor",
          args: { action: "write_stdin", command_id: "cmd-99", chars: "1+1\n" },
          status: "success",
          commandId: "cmd-99",
          terminalInteractions: [{ stdin: "1+1\n", processId: "cmd-99", timestamp: 130 }],
          startedAt: 125,
          finishedAt: 135,
        },
      },
    ]),
  ]);

  const [sameTurn] = projectMessagesToTurns(hydrated, false);
  expect(sameTurn?.committedCells).toHaveLength(1);
  expect(sameTurn?.committedCells[0]).toMatchObject({
    kind: "exec",
    id: "cmd-run-1",
    commandId: "cmd-99",
    terminalInteractions: [{ stdin: "1+1\n", processId: "cmd-99", timestamp: 130 }],
  });

  const [standaloneTurn] = projectMessagesToTurns([
    message("assistant-stdin-only", "assistant", [
      {
        type: "tool_call",
        record: {
          id: "mon-stdin-2",
          name: "monitor",
          args: { action: "write_stdin", command_id: "cmd-77", close_stdin: true },
          status: "success",
          commandId: "cmd-77",
          terminalInteractions: [{ stdin: "[EOF]", processId: "cmd-77", timestamp: 200 }],
          startedAt: 190,
          finishedAt: 210,
        },
      },
    ]),
  ], false);
  expect(standaloneTurn?.committedCells).toEqual([
    expect.objectContaining({
      kind: "exec",
      id: "mon-stdin-2",
      commandId: "cmd-77",
      terminalInteractions: [{ stdin: "[EOF]", processId: "cmd-77", timestamp: 200 }],
    }),
  ]);
});
