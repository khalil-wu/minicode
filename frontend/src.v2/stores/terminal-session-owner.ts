import { workspaceRootsEqual } from "../lib/workspace-path";

export function matchesTerminalSessionOwner(
  session: { conversationId: string; workspaceRoot?: string },
  state: { conversationId: string | null; workingDirectory: string },
): boolean {
  if (state.conversationId) return session.conversationId === state.conversationId;
  return session.conversationId === ""
    && Boolean(state.workingDirectory.trim() && session.workspaceRoot?.trim())
    && workspaceRootsEqual(session.workspaceRoot, state.workingDirectory);
}
