/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from "vitest";
import { useSpotlightStore } from "../overlays/spotlight-store";

describe("searchChatsPrevious shortcut", () => {
  beforeEach(() => {
    useSpotlightStore.setState({
      open: false,
      initialScope: "all",
      initialQuery: "",
      initialDirection: null,
      directionRequest: null,
      returnFocusTo: null,
    });
  });

  it("opens the Chats scope with previous direction and bumps the direction request when already open", async () => {
    const { runExtendedShortcutAction } = await import("./extended-shortcut-actions");

    runExtendedShortcutAction("searchChatsPrevious", () => []);
    let state = useSpotlightStore.getState();
    expect(state.open).toBe(true);
    expect(state.initialScope).toBe("chats");
    expect(state.initialDirection).toBe("previous");
    expect(state.directionRequest).toBeNull();

    runExtendedShortcutAction("searchChatsPrevious", () => []);
    state = useSpotlightStore.getState();
    expect(state.directionRequest).toEqual({ direction: "previous", sequence: 1 });

    runExtendedShortcutAction("searchChatsPrevious", () => []);
    expect(useSpotlightStore.getState().directionRequest).toEqual({ direction: "previous", sequence: 2 });

    useSpotlightStore.getState().closeSpotlight();
    state = useSpotlightStore.getState();
    expect(state.open).toBe(false);
    expect(state.initialDirection).toBeNull();
    expect(state.directionRequest).toBeNull();
  });
});
