import { describe, expect, it } from "vitest";
import {
  buildGuidedDiagnosis,
  buildGuidedDiagnosticHandoff,
  classifyGuidedDiagnostic,
  guidedEvidenceSignal,
  guidedFailureContextFromTurnError,
  guidedSupportItems,
  matchGuidedStatus,
  sanitizeGuidedDiagnosticEvidence,
  sanitizeGuidedFailureContext,
} from "./guided-diagnostics";

describe("classifyGuidedDiagnostic", () => {
  it.each([
    ["HTTP 401 Unauthorized", "auth", "http_401_unauthorized"],
    ["invalid_api_key supplied", "auth", "expired_or_invalid_token"],
    ["HTTP 403 Forbidden", "permissions", "http_403_forbidden"],
    ["permission denied on file", "permissions", "permission_denied"],
    ["HTTP 429 Too Many Requests", "quota_rate_limit", "http_429_too_many_requests"],
    ["rate limit reached", "quota_rate_limit", "rate_limit"],
    ["getaddrinfo ENOTFOUND api.example.com", "network", "dns_host_lookup_failure"],
    ["request timed out", "network", "timeout"],
    ["ECONNREFUSED 127.0.0.1", "network", "connection_failure"],
    ["approval required to continue", "sandbox_approval", "approval_missing"],
    ["sandbox blocked write", "sandbox_approval", "sandbox_blocked_operation"],
    ["not a git repository", "workspace_setup", "missing_repo"],
    ["command not found: rg", "workspace_setup", "missing_dependency"],
  ] as const)("classifies %s as %s/%s", (message, category, signal) => {
    expect(classifyGuidedDiagnostic(message)).toMatchObject({ category, matchedSignal: signal });
  });

  it("prefers the highest-specificity signal across rules like Codex", () => {
    expect(classifyGuidedDiagnostic("HTTP 401 Unauthorized; permission denied")).toMatchObject({
      category: "auth",
      matchedSignal: "http_401_unauthorized",
    });
    expect(classifyGuidedDiagnostic("invalid token and 403 forbidden")).toMatchObject({
      category: "auth",
      matchedSignal: "expired_or_invalid_token",
    });
  });

  it("uses app-provided details and returns unknown when no signal matches", () => {
    expect(classifyGuidedDiagnostic("The request ended", "Reason: ENOTFOUND host")).toMatchObject({
      category: "network",
      matchedSignal: "dns_host_lookup_failure",
    });
    expect(classifyGuidedDiagnostic("something odd happened")).toEqual({
      category: "unknown",
      confidence: "low",
      matchedSignal: null,
    });
  });

  it("drops workspace and sandbox rules on the ChatGPT surface", () => {
    expect(classifyGuidedDiagnostic("not a git repository", "", "chatgpt").category).toBe("unknown");
    expect(classifyGuidedDiagnostic("approval required", "", "chatgpt").category).toBe("unknown");
  });
});

describe("sanitizeGuidedDiagnosticEvidence", () => {
  it("redacts bearer tokens, API keys, URL credentials, JSON secrets and path lines", () => {
    const evidence = sanitizeGuidedDiagnosticEvidence([
      "Request failed",
      "Authorization: Bearer sk-secret-abcdef1234567890",
      "https://user:pass@example.com/v1?api_key=abc123",
      '{"access_token": "supersecret"}',
      "leaked at /Users/alice/project/.env",
    ].join("\n"));
    expect(evidence).toContain("Request failed");
    expect(evidence).toContain("Authorization: Bearer [redacted_bearer_token]");
    expect(evidence).not.toContain("sk-secret");
    expect(evidence).not.toContain("user:pass");
    expect(evidence).not.toContain("supersecret");
    expect(evidence).not.toContain("/Users/alice");
    expect(evidence).toContain("[redacted_private_details]");
  });

  it("keeps at most 5 non-empty trimmed lines, drops email-like lines and truncates to 700 characters", () => {
    const many = Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join("\n");
    expect(sanitizeGuidedDiagnosticEvidence(many).split("\n")).toEqual(["line 1", "line 2", "line 3", "line 4", "line 5"]);
    expect(sanitizeGuidedDiagnosticEvidence("\n  contact person@example.com  \n\n  keep me  \n")).toBe("[redacted_private_details]\nkeep me");
    const long = "x".repeat(900);
    const trimmed = sanitizeGuidedDiagnosticEvidence(long);
    expect(trimmed.length).toBe(701);
    expect(trimmed.endsWith("\u2026")).toBe(true);
  });
});

describe("guided failure context", () => {
  it("mirrors Codex fBHX.s error-info decoding", () => {
    expect(guidedFailureContextFromTurnError({
      turnError: { message: "failed", codexErrorInfo: "serverOverloaded" },
    })).toMatchObject({ source: "codex_turn", stage: "turn_execution", errorCode: "serverOverloaded", httpStatusCode: null });

    expect(guidedFailureContextFromTurnError({
      turnError: { message: "failed", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } } },
    })).toMatchObject({ stage: "response_stream", errorCode: "responseStreamDisconnected", httpStatusCode: 502 });

    expect(guidedFailureContextFromTurnError({
      turnError: { message: "failed", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } },
    })).toMatchObject({ stage: "connection", errorCode: "httpConnectionFailed", httpStatusCode: 503 });

    expect(guidedFailureContextFromTurnError({
      turnError: { message: "failed", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } },
    })).toMatchObject({ stage: "turn_execution", errorCode: "responseTooManyFailedAttempts", httpStatusCode: 429 });
  });

  it("sanitizes identifiers and maps requested model, sandbox and approval modes", () => {
    expect(guidedFailureContextFromTurnError({
      turnError: null,
      requestedModel: "gpt-5.2-codex",
      sandboxMode: "workspace-write",
      approvalMode: { granular: {} },
      provider: "openai",
    })).toMatchObject({
      requestedModel: "gpt-5.2-codex",
      sandboxMode: "workspaceWrite",
      approvalMode: "granular",
      provider: "openai",
    });
    expect(sanitizeGuidedFailureContext({
      userId: "sk-secret",
      accountId: "not valid!",
      errorCode: "HTTP 500",
      httpStatusCode: 999,
      sandboxMode: "danger-full-access",
      approvalMode: "on-request",
    })).toMatchObject({
      userId: null,
      accountId: null,
      errorCode: null,
      httpStatusCode: null,
      sandboxMode: "danger-full-access",
      approvalMode: "on-request",
    });
  });
});

describe("buildGuidedDiagnosis + handoff", () => {
  it("produces the Codex diagnosis shape with an unavailable status signal", async () => {
    const diagnosis = await buildGuidedDiagnosis({
      errorMessage: "HTTP 401 Unauthorized",
      additionalDetails: "Provider request details",
      failureContext: guidedFailureContextFromTurnError({
        turnError: { message: "HTTP 401 Unauthorized", codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } } },
        requestedModel: "gpt-5.2-codex",
        sandboxMode: "read-only",
        approvalMode: "on-request",
      }),
      context: {
        conversationId: "conv-1",
        messageId: "msg-1",
        occurredAt: new Date("2026-12-31T10:00:00.000Z"),
        requestId: null,
        surface: "codex",
        turnId: "turn-1",
      },
    });
    expect(diagnosis).toMatchObject({
      category: "auth",
      matchedSignal: "http_401_unauthorized",
      additionalDetailsChecked: true,
      sanitizedEvidence: "HTTP 401 Unauthorized",
      statusSignal: { type: "unavailable" },
    });
    expect(guidedEvidenceSignal(diagnosis)).toBe("http_401_unauthorized");
    const items = guidedSupportItems(diagnosis);
    expect(items.filter((item) => item.isAvailable).map((item) => item.id)).toEqual([
      "guidedDiagnostics.support.source",
      "guidedDiagnostics.support.stage",
      "guidedDiagnostics.support.httpStatus",
      "guidedDiagnostics.support.errorCode",
      "guidedDiagnostics.support.requestedModel",
      "guidedDiagnostics.support.sandbox",
      "guidedDiagnostics.support.approval",
      "guidedDiagnostics.support.checks",
    ]);
    expect(items.find((item) => item.id === "guidedDiagnostics.support.checks")?.values).toEqual({
      details: "true",
      status: "unavailable",
    });
  });

  it("builds the Copy diagnostic details handoff in Codex order", async () => {
    const diagnosis = await buildGuidedDiagnosis({
      errorMessage: "HTTP 401 Unauthorized",
      failureContext: { source: "codex_turn", stage: "turn_execution" },
      context: {
        conversationId: "conv-1",
        messageId: null,
        occurredAt: new Date("2026-12-31T10:00:00.000Z"),
        requestId: null,
        surface: "codex",
        turnId: "turn-1",
      },
    });
    const handoff = buildGuidedDiagnosticHandoff(diagnosis, (descriptor, values) => (
      `${descriptor.id}${values ? ` ${JSON.stringify(values)}` : ""}`
    ));
    const lines = handoff.split("\n");
    expect(lines[0]).toBe("localConversation.guidedDiagnostics.handoff.title");
    expect(lines[1]).toBe('localConversation.guidedDiagnostics.handoff.userVisibleError {"errorMessage":"HTTP 401 Unauthorized"}');
    expect(lines[2]).toBe('localConversation.guidedDiagnostics.handoff.timestamp {"timestamp":"2026-12-31T10:00:00.000Z"}');
    expect(lines[3]).toBe('guidedDiagnostics.handoff.productModeAtCopy {"mode":"other"}');
    expect(lines[4]).toBe('localConversation.guidedDiagnostics.handoff.threadId {"threadId":"conv-1"}');
    expect(lines[5]).toBe('localConversation.guidedDiagnostics.handoff.turnId {"turnId":"turn-1"}');
    expect(lines[6]).toBe('localConversation.guidedDiagnostics.handoff.category {"category":"auth"}');
    expect(lines).toContain("localConversation.guidedDiagnostics.handoff.status.unavailable");
    expect(lines).toContain("guidedDiagnostics.support.checks {\"details\":\"false\",\"status\":\"unavailable\"}");
    expect(lines.slice(-5)).toEqual([
      "localConversation.guidedDiagnostics.handoff.evidenceHeading",
      'localConversation.guidedDiagnostics.handoff.evidence.signal {"signal":"http_401_unauthorized"}',
      'localConversation.guidedDiagnostics.handoff.evidence.userError {"errorMessage":"HTTP 401 Unauthorized"}',
      'localConversation.guidedDiagnostics.handoff.recommendedStep {"category":"auth"}',
      "localConversation.guidedDiagnostics.handoff.unavailableEvidence",
    ]);
  });
});

describe("guided diagnostics public status", () => {
  const time = new Date("2026-12-31T10:00:00Z");
  const incident = { name: "Codex delays", status: "monitoring", created_at: "2026-12-31T10:15:00+00:00" };
  const context = { conversationId: null, messageId: null, occurredAt: time, requestId: null, surface: "codex" as const, turnId: null };

  it("uses components and impact, preserving order, excluding resolved or late events", () => {
    const body = { incidents: [
      incident,
      { ...incident, name: "Recovered", impact: "API", status: "resolved" },
      { ...incident, name: "Routing", components: [{ name: "GATEWAY" }] },
      { ...incident, name: "Slow", impact: "Platform" },
      { ...incident, name: "Codex later", created_at: "2026-12-31T10:15:00.001Z" },
    ] };
    expect(matchGuidedStatus(body, "network", time)).toEqual({ type: "active_incident", incidentNames: ["Codex delays", "Routing", "Slow"] });
    expect(matchGuidedStatus(body, "auth", time)).toEqual({ type: "active_incident", incidentNames: ["Codex delays"] });
    expect(matchGuidedStatus({ incidents: [{ ...incident, name: "API errors" }] }, "auth", time)).toEqual({ type: "no_matching_incident" });
  });

  it("distinguishes missing or invalid incident data from an empty list", () => {
    for (const body of [{}, { incidents: [{ ...incident, status: "other" }] }, { incidents: [{ ...incident, created_at: "yesterday" }] }]) {
      expect(matchGuidedStatus(body, "unknown", time)).toEqual({ type: "unavailable" });
    }
    expect(matchGuidedStatus({ incidents: [] }, "unknown", time)).toEqual({ type: "no_matching_incident" });
  });

  it("skips absent or invalid times, tolerates timeouts and only promotes unknown errors", async () => {
    let calls = 0;
    const readStatus = async () => { calls++; return { incidents: [incident] }; };
    for (const occurredAt of [null, new Date(NaN)]) {
      const result = await buildGuidedDiagnosis({ errorMessage: "oops", readStatus, context: { ...context, occurredAt } });
      expect(result.statusSignal).toEqual({ type: "skipped", reason: "missing_failure_time" });
    }
    expect(calls).toBe(0);
    expect(await buildGuidedDiagnosis({ errorMessage: "oops", readStatus, context })).toMatchObject({
      category: "platform_incident", confidence: "medium", matchedSignal: null,
    });
    expect(await buildGuidedDiagnosis({ errorMessage: "HTTP 401 Unauthorized", readStatus, context })).toMatchObject({
      category: "auth", statusSignal: { type: "active_incident" },
    });
    expect(calls).toBe(2);
    const failed = await buildGuidedDiagnosis({ errorMessage: "oops", context, readStatus: async () => { throw new Error("timeout"); } });
    expect(failed.statusSignal.type).toBe("unavailable");
  });
});
