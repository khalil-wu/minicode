import { describe, expect, it } from "vitest";
import type { ChatTurnState } from "../../chat/cells/cell-types";
import { activityKindFromToolRecord } from "../../lib/turn-projection";
import { projectChatTurnToAgentLoop } from "./project-turn";

const baseTurn = (): ChatTurnState => ({
  id: "turn-1",
  userCell: null,
  committedCells: [
    {
      kind: "activity",
      id: "read-1",
      activityKind: "fileRead",
      title: "Read files",
      status: "done",
      collapsed: true,
      startedAt: 1,
      toolCallRecords: [{
        id: "read-call-1",
        name: "read_file",
        args: { file_path: "src/index.ts" },
        status: "success",
        startedAt: 1,
        finishedAt: 2,
      }],
    },
    {
      kind: "status_notice",
      id: "warning-1",
      tone: "warning",
      title: "Connection interrupted",
      createdAt: 2,
    },
    {
      kind: "exec",
      id: "exec-1",
      command: "npm test",
      status: "failed",
      stdoutPreview: [],
      stderrPreview: ["failed"],
      collapsed: true,
      createdAt: 3,
    },
  ],
  activeCell: null,
  finalAnswerCell: null,
  status: "completed",
  startedAt: 1,
  completedAt: 2,
  durationMs: 1_500,
  usage: { input: 1_200, output: 80, reasoning: 25 },
});

describe("agent-loop process detail projection", () => {
  it("retains a recovered stream error as process evidence after the final answer completes", () => {
    const turn: ChatTurnState = {
      ...baseTurn(),
      committedCells: [{ kind: "error", id: "retry", title: "Reconnecting", message: "Stream disconnected; retrying", source: "network", recoverable: true, createdAt: 1 }],
      finalAnswerCell: { kind: "assistant_markdown", id: "answer", markdownSource: "The retry succeeded.", phase: "final", copyable: true, createdAt: 2 },
    };
    const projection = projectChatTurnToAgentLoop(turn);
    expect(projection.status).toBe("completed");
    expect(projection.hasCompleteFinalAnswer).toBe(true);
    expect(projection.failureMessage).toBeUndefined();
    expect(projection.processCells).toBe(turn.committedCells);
    expect(projection.initialProcessExpanded).toBe(false);
  });

  it("uses the failed turn's error when there is no final answer and preserves an explicit partial failure", () => {
    const turn: ChatTurnState = {
      ...baseTurn(),
      status: "failed",
      committedCells: [{ kind: "error", id: "terminal", title: "Request failed", message: "The retries were exhausted.", source: "agent", recoverable: false, createdAt: 2 }],
    };
    expect(projectChatTurnToAgentLoop(turn).failureMessage).toBe("The retries were exhausted.");
    const partial = projectChatTurnToAgentLoop({ ...turn, status: "partial", finalAnswerCell: {
      kind: "assistant_markdown", id: "partial", markdownSource: "Partial response", copyable: true, createdAt: 2,
      failureMessage: "The response ended before completion.",
    } });
    expect(partial.failureMessage).toBe("The response ended before completion.");
    expect(partial.hasCompleteFinalAnswer).toBe(false);
    expect(partial.initialProcessExpanded).toBe(true);
  });

  it("keeps an authoritative final-answer boundary after a failed terminal turn", () => {
    const turn: ChatTurnState = {
      ...baseTurn(), status: "failed",
      finalAnswerCell: { kind: "assistant_markdown", id: "answer", markdownSource: "The final response is retained.",
        phase: "final", source: "model_final", copyable: true, createdAt: 2, failureMessage: "A later provider request failed." },
    };
    const projected = projectChatTurnToAgentLoop(turn);
    expect(projected.status).toBe("failed");
    expect(projected.failureMessage).toBe("A later provider request failed.");
    expect(projected.hasFinalAnswerStarted).toBe(true);
    expect(projected.hasCompleteFinalAnswer).toBe(true);
    expect(projected.initialProcessExpanded).toBe(false);

    expect(projectChatTurnToAgentLoop({ ...turn, finalAnswerCell: null }).hasFinalAnswerStarted).toBe(false);
    expect(projectChatTurnToAgentLoop({ ...turn, finalAnswerCell: { ...turn.finalAnswerCell!, markdownSource: " " } }).hasFinalAnswerStarted).toBe(false);
  });

  it("does not qualify unfinished failed plans or image work as a final boundary", () => {
    const turn: ChatTurnState = { ...baseTurn(), status: "failed", finalAnswerCell: {
      kind: "assistant_markdown", id: "answer", markdownSource: "<proposed_plan>\n1. Incomplete plan", copyable: true, createdAt: 2,
    } };
    expect(projectChatTurnToAgentLoop(turn).hasFinalAnswerStarted).toBe(false);
    for (const status of ["running", "failed", "partial"] as const) {
      const result = projectChatTurnToAgentLoop({ ...turn, finalAnswerCell: { ...turn.finalAnswerCell!, markdownSource: "Image result",
        imageProgress: [{ type: "progress", id: "image", stage: "image_generation", status, message: "Image work", timestamp: 1 }] } });
      expect(result.hasCompleteFinalAnswer).toBe(false);
      expect(result.initialProcessExpanded).toBe(true);
    }
  });

  it("keeps a pending item live without final-answer actions or a completed process state", () => {
    const turn: ChatTurnState = { ...baseTurn(), status: "streaming", committedCells: [],
      activeCell: { kind: "streaming_assistant_tail", id: "pending", partialMarkdown: "Working text", source: "pending", updatedAt: 3 } };
    const projection = projectChatTurnToAgentLoop(turn);
    expect(projection.answerCell).toMatchObject({ markdownSource: "Working text", copyable: false, isStreaming: true });
    expect(projection.hasProcessContent).toBe(true);
    expect(projection.hasCompleteFinalAnswer).toBe(false);
  });
  it("keeps an unfinished proposed plan open even after its assistant item stops streaming", () => {
    const turn = { ...baseTurn(), finalAnswerCell: { kind: "assistant_markdown" as const, id: "plan", markdownSource: "<proposed_plan>\n1. Partial plan", copyable: true, createdAt: 2 } };
    expect(projectChatTurnToAgentLoop(turn).hasCompleteFinalAnswer).toBe(false);
  });
  it.each(["running", "failed", "partial"] as const)("does not fold incomplete image work with %s progress behind settled answer text", (status) => {
    const turn: ChatTurnState = { ...baseTurn(), status: "streaming", finalAnswerCell: {
      kind: "assistant_markdown", id: "answer", markdownSource: "正在交付生成结果。", copyable: true, createdAt: 2,
      imageProgress: [{ type: "progress", id: "image", stage: "image_generation", status, message: "生成图像", timestamp: 1 }],
    } };
    expect(projectChatTurnToAgentLoop(turn).hasCompleteFinalAnswer).toBe(false);
    expect(projectChatTurnToAgentLoop(turn).initialProcessExpanded).toBe(true);
  });
  it.each(["normal", "summary", "verbose"] as const)("collapses commentary after a complete final answer in %s mode", (mode) => {
    const turn: ChatTurnState = {
      ...baseTurn(),
      committedCells: [{ kind: "thinking", id: "narration", content: "Reviewing the files", source: "commentary", createdAt: 1 }],
      finalAnswerCell: { kind: "assistant_markdown", id: "answer", messageId: "answer", markdownSource: "Done", phase: "final", copyable: true, createdAt: 2 },
    };
    expect(projectChatTurnToAgentLoop(turn, undefined, mode).initialProcessExpanded).toBe(false);
  });

  it("keeps the useful trace in summary mode", () => {
    const projection = projectChatTurnToAgentLoop(baseTurn(), undefined, "summary");

    expect(projection.processCells.map((cell) => cell.id)).toEqual(["read-1", "warning-1", "exec-1"]);
    expect(projection.initialProcessExpanded).toBe(true);
    expect(projection.hasProcessContent).toBe(true);
    expect(projection.durationMs).toBe(1_500);
  });

  it("keeps the normal work trace while leaving a completed turn collapsed", () => {
    const projection = projectChatTurnToAgentLoop(baseTurn(), undefined, "normal");

    expect(projection.processCells).toHaveLength(3);
    expect(projection.initialProcessExpanded).toBe(true);
  });

  it("keeps and expands the complete trace in verbose mode", () => {
    const projection = projectChatTurnToAgentLoop(baseTurn(), undefined, "verbose");

    expect(projection.processCells).toHaveLength(3);
    expect(projection.initialProcessExpanded).toBe(true);
  });

  it("does not advertise an empty disclosure for a completed turn without work", () => {
    const projection = projectChatTurnToAgentLoop({
      ...baseTurn(),
      committedCells: [],
      usage: undefined,
    }, undefined, "summary");

    expect(projection.processCells).toEqual([]);
    expect(projection.hasProcessContent).toBe(false);
    expect(projection.durationMs).toBe(1_500);
  });

  it("retains an authoritative diff without advertising an empty process disclosure", () => {
    const turn: ChatTurnState = { ...baseTurn(), committedCells: [{
      kind: "diff", id: "turn-diff", status: "updated", files: [{ path: "src/app.ts", additions: 2, deletions: 1 }],
      summary: { added: 2, deleted: 1, modifiedFiles: 1 }, collapsed: false, createdAt: 1,
    }] };
    const projection = projectChatTurnToAgentLoop(turn);

    expect(projection.hasProcessContent).toBe(false);
    expect(projection.processCells).toEqual(turn.committedCells);
    expect(projectChatTurnToAgentLoop({ ...turn, status: "streaming" }).hasProcessContent).toBe(true);
    expect(projectChatTurnToAgentLoop({ ...turn, status: "interrupted" }).hasProcessContent).toBe(true);
  });

  it("keeps the processing area present before the first activity without fabricating a model state", () => {
    const projection = projectChatTurnToAgentLoop({
      ...baseTurn(),
      committedCells: [],
      status: "streaming",
      completedAt: undefined,
      durationMs: undefined,
      usage: undefined,
    }, undefined, "summary");

    expect(projection.hasProcessContent).toBe(true);
  });

  it("keeps an active answer visible in summary mode", () => {
    const projection = projectChatTurnToAgentLoop({
      ...baseTurn(),
      committedCells: [],
      activeCell: {
        kind: "streaming_assistant_tail",
        id: "answer-tail",
        partialMarkdown: "Live answer",
        updatedAt: 3,
      },
      status: "streaming",
      completedAt: undefined,
      usage: undefined,
    }, undefined, "summary");

    expect(projection.answerCell).toEqual(expect.objectContaining({
      kind: "assistant_markdown",
      markdownSource: "Live answer",
      isStreaming: true,
    }));
    expect(projection.answerIsStreaming).toBe(true);
    expect(projection.hasProcessContent).toBe(false);
  });

  it("merges a committed answer prefix with its active continuation", () => {
    const projection = projectChatTurnToAgentLoop({
      ...baseTurn(),
      activeCell: {
        kind: "streaming_assistant_tail",
        id: "answer-tail",
        partialMarkdown: " continued",
        updatedAt: 4,
      },
      finalAnswerCell: {
        kind: "assistant_markdown",
        id: "answer-final",
        markdownSource: "Already committed",
        phase: "final",
        copyable: true,
        createdAt: 2,
      },
      status: "streaming",
      completedAt: undefined,
    }, undefined, "summary");

    expect(projection.answerCell).toEqual(expect.objectContaining({
      id: "answer-final",
      markdownSource: "Already committed continued",
      isStreaming: true,
    }));
    expect(projection.activeAnswerCell?.partialMarkdown).toBe(" continued");
  });

  it("appends an active continuation after existing answer artifacts", () => {
    const projection = projectChatTurnToAgentLoop({
      ...baseTurn(),
      activeCell: {
        kind: "streaming_assistant_tail",
        id: "answer-tail",
        partialMarkdown: "Tail after image",
        updatedAt: 4,
      },
      finalAnswerCell: {
        kind: "assistant_markdown",
        id: "answer-final",
        markdownSource: "Before image\nAfter image",
        markdownBeforeArtifacts: "Before image",
        markdownAfterArtifacts: "After image",
        artifacts: [{ artifactId: "image-1", kind: "image", summary: "result.png" }],
        phase: "final",
        copyable: true,
        createdAt: 2,
      },
      status: "streaming",
      completedAt: undefined,
    });

    expect(projection.answerCell).toEqual(expect.objectContaining({
      markdownSource: "Before image\nAfter imageTail after image",
      markdownBeforeArtifacts: "Before image",
      markdownAfterArtifacts: "After imageTail after image",
      isStreaming: true,
    }));
  });

  it("preserves changed files and collaboration cells without a parallel metrics projection", () => {
    const projection = projectChatTurnToAgentLoop({
      ...baseTurn(),
      committedCells: [
        {
          kind: "diff",
          id: "diff-1",
          status: "updated",
          files: [
            { path: "a.ts", additions: 4, deletions: 1 },
            { path: "b.ts", additions: 2, deletions: 0 },
          ],
          summary: { added: 6, deleted: 1, modifiedFiles: 2 },
          toolCallCount: 2,
          collapsed: true,
          createdAt: 1,
        },
        {
          kind: "collaboration",
          id: "collab-1",
          action: "sent_message",
          status: "success",
          entries: [
            { agentId: "subagent-a", agentLabel: "a" },
            { agentId: "subagent-b", agentLabel: "b" },
          ],
          collapsed: false,
          createdAt: 2,
        },
        {
          kind: "collaboration",
          id: "collab-2",
          action: "closed",
          status: "success",
          entries: [{ agentId: "subagent-a", agentLabel: "a" }],
          collapsed: false,
          createdAt: 3,
        },
      ],
    });

    expect(projection.processCells.map((cell) => cell.kind)).toEqual([
      "diff",
      "collaboration",
      "collaboration",
    ]);
  });

  it("maps official-agent tool names cleanly into canonical activity kinds", () => {
    const base = { id: "t1", args: {}, status: "success" as const, startedAt: 1, finishedAt: 2 };
    expect(activityKindFromToolRecord({ ...base, name: "commandExecution" })).toBe("commandExecution");
    expect(activityKindFromToolRecord({ ...base, name: "Bash" })).toBe("commandExecution");
    expect(activityKindFromToolRecord({ ...base, name: "fileChange" })).toBe("fileChange");
    expect(activityKindFromToolRecord({ ...base, name: "Edit" })).toBe("fileChange");
    expect(activityKindFromToolRecord({ ...base, name: "Write" })).toBe("fileChange");
    expect(activityKindFromToolRecord({ ...base, name: "MultiEdit" })).toBe("fileChange");
    expect(activityKindFromToolRecord({ ...base, name: "Read" })).toBe("fileRead");
    expect(activityKindFromToolRecord({ ...base, name: "Glob" })).toBe("workspaceSearch");
    expect(activityKindFromToolRecord({ ...base, name: "Grep" })).toBe("workspaceSearch");
    expect(activityKindFromToolRecord({ ...base, name: "LS" })).toBe("workspaceList");
    expect(activityKindFromToolRecord({ ...base, name: "mcpToolCall" })).toBe("mcpToolCall");
  });

  it("tracks hasFinalAnswerStarted and hasPostFinalActivity without treating pending tails as final", () => {
    const preFinal = projectChatTurnToAgentLoop({
      ...baseTurn(),
      status: "streaming",
      completedAt: undefined,
      activeCell: { kind: "streaming_assistant_tail", id: "pending", partialMarkdown: "Interim text", source: "pending", updatedAt: 3 },
    });
    expect(preFinal.hasFinalAnswerStarted).toBe(false);
    expect(preFinal.initialProcessExpanded).toBe(true);

    const streamingFinal = projectChatTurnToAgentLoop({
      ...baseTurn(),
      status: "streaming",
      completedAt: undefined,
      activeCell: { kind: "streaming_assistant_tail", id: "final", partialMarkdown: "First final paragraph", source: "model_final", updatedAt: 4 },
    });
    expect(streamingFinal.hasPostFinalActivity).toBe(false);
    expect(streamingFinal.hasFinalAnswerStarted).toBe(true);
    expect(streamingFinal.initialProcessExpanded).toBe(false);

    const postFinal = projectChatTurnToAgentLoop({
      ...baseTurn(),
      status: "streaming",
      completedAt: undefined,
      hasPostFinalActivity: true,
      finalAnswerCell: { kind: "assistant_markdown", id: "final", markdownSource: "First final paragraph", phase: "final", copyable: true, source: "model_final", createdAt: 4 },
    });
    expect(postFinal.hasPostFinalActivity).toBe(true);
    expect(postFinal.hasFinalAnswerStarted).toBe(false);
    expect(postFinal.initialProcessExpanded).toBe(true);
  });
});
