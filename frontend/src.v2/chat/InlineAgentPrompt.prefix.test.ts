import { describe, expect, it } from "vitest";
import { deriveCommandPrefix } from "./commandPrefix";

describe("deriveCommandPrefix", () => {
  it("uses a two-token prefix for package managers / git", () => {
    expect(deriveCommandPrefix("npm run build")).toBe("npm run");
    expect(deriveCommandPrefix("git status")).toBe("git status");
    expect(deriveCommandPrefix("cargo test --release")).toBe("cargo test");
    expect(deriveCommandPrefix("pnpm lint")).toBe("pnpm lint");
  });

  it("falls back to the binary for unknown tools", () => {
    expect(deriveCommandPrefix("echo hello")).toBe("echo");
    expect(deriveCommandPrefix("./bin/serve --port 3000")).toBe("./bin/serve");
  });

  it("strips a leading $ prompt and trims whitespace", () => {
    expect(deriveCommandPrefix("$ npm install")).toBe("npm install");
    expect(deriveCommandPrefix("   git   push  ")).toBe("git push");
  });

  it("returns empty for blank input", () => {
    expect(deriveCommandPrefix("")).toBe("");
    expect(deriveCommandPrefix("   ")).toBe("");
  });

  it("does not create permanent rules for wrappers or compound commands", () => {
    expect(deriveCommandPrefix("bash -c 'echo ok'")).toBe("");
    expect(deriveCommandPrefix("C:\\Windows\\System32\\cmd.exe /c echo ok")).toBe("");
    expect(deriveCommandPrefix("git status && rm -rf build")).toBe("");
    expect(deriveCommandPrefix('git status --pathspec-from-file="a&&b"')).toBe("git status");
  });

  it("W7FE2-09 & W7FE5-03: rejects double-quoted command substitution, strips env wrappers, and handles non-blocking composer prompts", async () => {
    const { deriveCommandPrefix: extractPrefix } = await import("./commandPrefix");
    expect(extractPrefix('echo "$(whoami)"')).toBe("");
    expect(extractPrefix('echo "`whoami`"')).toBe("");
    expect(extractPrefix("FOO=1 sh -c 'rm -rf /'")).toBe("");
    expect(extractPrefix("FOO=1 git status --short")).toBe("git status");

    const { hasBlockingComposerPrompt } = await import("../lib/pending-prompts");
    const baseState = {
      conversationId: "c1",
      pendingConversationSwitchId: null,
      pendingApproval: null,
      approvalQueue: [],
      pendingDiffReview: null,
      diffReviewQueue: [],
      pendingAskUser: null,
      askUserQueue: [],
    };
    expect(hasBlockingComposerPrompt({ ...baseState, pendingAskUser: { conversationId: "c1", requestUserInput: { isBlocking: false } } } as never)).toBe(false);
    expect(hasBlockingComposerPrompt({ ...baseState, pendingAskUser: { conversationId: "c1", requestUserInput: { isBlocking: true } } } as never)).toBe(true);
    expect(hasBlockingComposerPrompt({ ...baseState, pendingAskUser: { conversationId: "c1", requestUserInput: {} } } as never)).toBe(true);
    expect(hasBlockingComposerPrompt({ ...baseState, pendingAskUser: { conversationId: "c1", elicitation: {} } } as never)).toBe(true);
    expect(hasBlockingComposerPrompt({ ...baseState, pendingAskUser: { conversationId: "c1", planReview: {} } } as never)).toBe(true);
  });
});
