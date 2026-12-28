import type { AppStore, ConversationDraftOptions, OfficialDraftAccount } from "../stores/types";
import { projectExecutionRoot, projectOwnsConversation } from "./project-registry";

const defaultOfficialAccountKey = "minicode.officialAccount.default";

export const readDefaultOfficialAccount = (): OfficialDraftAccount | null => {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(defaultOfficialAccountKey) || "null");
    if (!value || typeof value !== "object") return null;
    const account = value as Record<string, unknown>;
    if (!["connectionId", "provider", "label", "model"].every(key => typeof account[key] === "string")
      || !String(account.connectionId).trim() || !String(account.model).trim()) return null;
    return { connectionId: account.connectionId as string, provider: account.provider as string,
      label: account.label as string, model: account.model as string,
      ...(typeof account.reasoning_effort === "string" && account.reasoning_effort ? { reasoning_effort: account.reasoning_effort } : {}) };
  } catch { return null; }
};

export const rememberDefaultOfficialAccount = (account: OfficialDraftAccount | null) => {
  try {
    if (account) window.localStorage.setItem(defaultOfficialAccountKey, JSON.stringify(account));
    else window.localStorage.removeItem(defaultOfficialAccountKey);
  } catch { /* The current draft remains selected when preference storage is unavailable. */ }
};

export const currentNewConversationOptions = (state: AppStore): ConversationDraftOptions => {
  const draft = state.activeConversationDraftId ? state.conversationDrafts[state.activeConversationDraftId] : undefined;
  const conversation = state.conversations.find(item => item.id === state.conversationId);
  const project = conversation && state.recentWorkspaces.find(item => projectOwnsConversation(item, conversation));
  const workspaceRoot = draft ? draft.bindWorkspace ? draft.workspaceRoot : ""
    : conversation ? project ? projectExecutionRoot(project) : conversation.worktreePath || conversation.workspaceRoot || ""
      : state.workingDirectory;
  return { appMode: "cowork", bindWorkspace: Boolean(workspaceRoot), workspaceRoot };
};
