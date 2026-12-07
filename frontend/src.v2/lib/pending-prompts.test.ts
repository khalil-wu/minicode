import { expect, it } from "vitest";
import { hasBlockingComposerPrompt } from "./pending-prompts";

it.each([
  [{ requestUserInput: { isBlocking: false } }, false],
  [{ requestUserInput: { isBlocking: true } }, true],
  [{ requestUserInput: {} }, true],
  [{ elicitation: {} }, true],
  [{ planReview: {} }, true],
])("uses the pending request's blocking contract: %j", (request, expected) => {
  const state = {
    conversationId: "owner",
    pendingConversationSwitchId: null,
    pendingApproval: null, approvalQueue: [],
    pendingDiffReview: null, diffReviewQueue: [],
    pendingAskUser: { conversationId: "owner", ...request }, askUserQueue: [],
  };
  expect(hasBlockingComposerPrompt(state as Parameters<typeof hasBlockingComposerPrompt>[0])).toBe(expected);
});
