import { describe, expect, it } from "vitest";
import {
  isProviderCompletionProgress,
  isProviderRequestProgress,
  providerProgressLabel,
  providerProgressLifecycleRegressed,
} from "./provider-progress";

describe("providerProgressLabel", () => {
  it("keeps source stream failure notifications visible while hiding ordinary request liveness", () => {
    const notice = {
      id: "provider:connection:child:iteration-2:error:reconnecting:1", status: "info" as const,
      phase: "recover" as const, providerState: "reconnecting" as const, retryAttempt: 1, maxRetries: 2,
      message: "连接中断，正在重连（第 1/2 次）", errorMessage: "stream closed before response.completed",
    };
    expect(isProviderRequestProgress(notice)).toBe(false);
    expect(providerProgressLabel(notice, "zh-CN")).toBe("正在重新连接 1/2");
    expect(providerProgressLabel(notice, "en-US")).toBe("Reconnecting 1/2");
    expect(isProviderRequestProgress({ ...notice, errorMessage: undefined, phase: "model", status: "running" })).toBe(true);
  });
  it("uses the reconnect ladder only while the provider is reconnecting", () => {
    expect(providerProgressLabel({
      id: "provider:connection:run:iteration",
      status: "running",
      providerState: "reconnecting",
      retryAttempt: 1,
      maxRetries: 5,
      message: "连接失败，正在重连",
    }, "en-US")).toBe("Reconnecting 1/5");

    expect(providerProgressLabel({
      id: "provider:connection:run:iteration",
      status: "running",
      providerState: "responding",
      retryAttempt: 1,
      maxRetries: 5,
      message: "已连接，模型正在响应",
    }, "en-US")).toBe("Waiting for model");
    expect(providerProgressLabel({
      id: "provider:connection:run:iteration",
      status: "running",
      providerState: "responding",
      retryAttempt: 1,
      maxRetries: 5,
      message: "已连接，模型正在响应",
    }, "zh-CN")).toBe("等待模型响应");
  });

  it("renders typed terminal provider states", () => {
    expect(providerProgressLabel({
      id: "provider:connection:run:iteration",
      status: "completed",
      providerState: "completed",
      retryAttempt: 2,
      maxRetries: 5,
      message: "提供商响应完成",
    }, "en-US")).toBe("Response completed (2/5)");
    expect(providerProgressLabel({
      id: "provider:connection:run:iteration",
      status: "partial",
      providerState: "interrupted",
      retryAttempt: 2,
      maxRetries: 5,
      message: "提供商请求已取消",
    }, "en-US")).toBe("Connection interrupted (2/5)");
    expect(providerProgressLabel({
      id: "provider:connection:run:iteration",
      status: "completed",
      providerState: "completed",
      retryAttempt: 2,
      maxRetries: 5,
      message: "提供商响应完成",
    }, "zh-CN")).toBe("响应已完成 (2/5)");
  });

  it("W6FE2-13: recognizes done/success/cancelled/interrupted terminal ranks and allows responding->reconnecting without retryAttempt", () => {
    for (const status of ["done", "success", "cancelled", "interrupted"]) {
      expect(providerProgressLifecycleRegressed(
        { status: "running", providerState: "responding" },
        { status, providerState: status === "done" || status === "success" ? "completed" : "interrupted" },
      )).toBe(false);
    }
    expect(providerProgressLifecycleRegressed(
      { status: "running", providerState: "responding" },
      { status: "running", providerState: "reconnecting" },
    )).toBe(false);
    expect(providerProgressLifecycleRegressed(
      { status: "done", providerState: "completed" },
      { status: "running", providerState: "responding" },
    )).toBe(true);
  });

  it("identifies successful provider completion as internal lifecycle data", () => {
    expect(isProviderCompletionProgress({
      id: "provider:connection:run:iteration",
      status: "completed",
      providerState: "responding",
      retryAttempt: 0,
      maxRetries: 5,
      message: "Waiting for model",
    })).toBe(true);
    expect(isProviderCompletionProgress({
      id: "provider:connection:run:iteration",
      status: "failed",
      providerState: "failed",
      retryAttempt: 5,
      maxRetries: 5,
      message: "连接失败",
    })).toBe(false);
    expect(isProviderCompletionProgress({
      id: "provider:mcp-1",
      status: "completed",
      message: "MCP tool completed: lookup",
    })).toBe(false);
  });

  it("classifies the complete provider request ladder but not provider-owned tools", () => {
    for (const providerState of ["connecting", "responding", "reconnecting", "failed", "completed"] as const) {
      expect(isProviderRequestProgress({
        id: "provider:connection:run:iteration",
        status: providerState === "failed" ? "failed" : providerState === "completed" ? "completed" : "running",
        providerState,
        retryAttempt: 1,
        maxRetries: 5,
        message: providerState,
      })).toBe(true);
    }
    expect(isProviderRequestProgress({
      id: "provider:mcp-1",
      status: "completed",
      message: "MCP tool completed",
    })).toBe(false);
    expect(isProviderRequestProgress({
      id: "provider-request:legacy-1",
      status: "completed",
      message: "Provider request completed",
    })).toBe(true);
    expect(isProviderRequestProgress({
      id: "child-turn:progress:1", status: "running", message: "Connecting provider", providerState: "connecting",
    })).toBe(true);
    expect(isProviderRequestProgress({
      id: "journal-item-9", status: "running", phase: "model", label: "provider", message: "Preparing request",
    })).toBe(true);
  });
});
