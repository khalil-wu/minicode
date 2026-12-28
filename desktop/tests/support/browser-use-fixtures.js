"use strict";

const assert = require("node:assert/strict");
const { publicBrowserCommand } = require("../../browser-command-capture");

function browserUseDocument() {
  return { approvalMode: "alwaysAsk", downloadApprovalMode: "alwaysAsk", uploadApprovalMode: "alwaysAsk",
    iabHistoryApprovalMode: "alwaysAsk", chromeHistoryApprovalMode: "alwaysAsk",
    fullCdpAccessEnabled: false, fullCdpApprovalMode: "alwaysAsk", webMcpEnabled: true,
    defaultOriginPolicy: {}, origins: {}, rules: {
      origin: { allowed: [], denied: [] }, download: { allowed: [], denied: [] }, upload: { allowed: [], denied: [] },
      fullCdp: { allowed: [], denied: [] }, webMcp: { allowed: [], denied: [] },
    } };
}

function browserUseSettings() {
  return { iabHistoryApprovalMode: "alwaysAsk", chromeHistoryApprovalMode: "alwaysAsk",
    fullCdpAccessEnabled: false, webMcpEnabled: true,
    defaults: { origin: "ask", download: "ask", upload: "ask", fullCdp: "block", webMcp: "allow" }, sites: [],
    managedByPolicy: false, fullCdpBlockedByPolicy: false, blockingRules: [], networkBlocked: false };
}

// The bridge unit tests substitute only the page provider. The original bridge
// issues and authenticates the envelope through its actual private HMAC key.
function captureControlRequest(payload, { agentControl }) {
  return { conversationId: payload.conversation_id, windowInstanceId: payload.window_instance_id,
    command: publicBrowserCommand(payload), agentControl, target: null, subjects: [],
    workspaceNavigation: false, decision: "allow" };
}

async function captureBridgeCommand(endpoint, payload, token = "bridge-test-token") {
  const owned = { agent_control_id: "bridge-fixture-control", agent_turn_id: "bridge-fixture-turn", ...payload };
  const response = await fetch(`${endpoint}/v1/capture`, { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(owned) });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.ok, true);
  assert.equal(typeof result.capture.body, "string");
  assert.equal(typeof result.capture.signature, "string");
  return { ...owned, browser_request_capture: result.capture };
}

module.exports = { browserUseDocument, browserUseSettings, captureControlRequest, captureBridgeCommand };
