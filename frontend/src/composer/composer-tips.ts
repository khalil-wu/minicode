/**
 * Codex 26.1218.102019 composer tips (composerTips.* in 447241.7590e01998.js).
 * Ordered like the Codex catalog; the first tip that has not been dismissed is shown while
 * the composer is idle and `showEducationalTips` is enabled.
 */
export type ComposerTipAction = "prefill" | "skills" | "plugins" | "computerUse" | "automations";

export interface ComposerTipSpec {
  id: string;
  action: ComposerTipAction;
  contentId: string;
  contentDefault: string;
  actionLabelId: string;
  actionLabelDefault: string;
  promptId?: string;
  promptDefault?: string;
}

export const COMPOSER_TIPS: readonly ComposerTipSpec[] = [
  {
    id: "web-search",
    action: "prefill",
    contentId: "composerTips.webSearch.content",
    contentDefault: "Search the web to bring current information into your work.",
    actionLabelId: "composerTips.webSearch.action",
    actionLabelDefault: "Search the web",
    promptId: "composerTips.webSearch.prompt",
    promptDefault: "Search the web for current information relevant to this work.",
  },
  {
    id: "skills",
    action: "skills",
    contentId: "composerTips.skills.content",
    contentDefault: "Try a specialized skill for writing, research, or spreadsheets.",
    actionLabelId: "composerTips.skills.action",
    actionLabelDefault: "Explore skills",
  },
  {
    id: "steering",
    action: "prefill",
    contentId: "composerTips.steering.content",
    contentDefault: "Tell ChatGPT what to change while it\u2019s working.",
    actionLabelId: "composerTips.addToMessage.action",
    actionLabelDefault: "Add to message",
    promptId: "composerTips.steering.prompt",
    promptDefault: "Change the current approach by ",
  },
  {
    id: "plan-mode",
    action: "prefill",
    contentId: "composerTips.planMode.content",
    contentDefault: "Ask ChatGPT to make a plan before starting a complex task.",
    actionLabelId: "composerTips.planMode.action",
    actionLabelDefault: "Create plan",
    promptId: "composerTips.planMode.prompt",
    promptDefault: "Create a plan for this task before making changes.",
  },
  {
    id: "scheduled-tasks",
    action: "automations",
    contentId: "composerTips.scheduledTasks.content",
    contentDefault: "Create a scheduled task to handle recurring work automatically.",
    actionLabelId: "composerTips.scheduleTask.action",
    actionLabelDefault: "Schedule task",
  },
  {
    id: "plugins",
    action: "plugins",
    contentId: "composerTips.plugins.content",
    contentDefault: "Explore plugins to connect more of the tools you use.",
    actionLabelId: "composerTips.plugins.action",
    actionLabelDefault: "Explore plugins",
  },
  {
    id: "computer-use",
    action: "computerUse",
    contentId: "composerTips.computerUse.content",
    contentDefault: "Control apps on your computer using Computer Use.",
    actionLabelId: "composerTips.computerUse.action",
    actionLabelDefault: "Set up",
  },
];

export const COMPOSER_TIPS_DISMISSED_STORAGE_KEY = "minicode.composer-tips.dismissed.v1";

export function readDismissedComposerTips(): string[] {
  try {
    const raw = window.localStorage.getItem(COMPOSER_TIPS_DISMISSED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function writeDismissedComposerTips(ids: readonly string[]): void {
  try {
    window.localStorage.setItem(COMPOSER_TIPS_DISMISSED_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // ignore storage failures
  }
}

// Codex 49173 RfBd / FRAd / qnTx / hfJS. The catalog describes actions.
// Only a conversation-scoped banner can nominate one of them.
export interface InConversationBeacon {
  beacon: {
    beacon_id: string;
    ui_info: { type: string; dismiss_variant?: string };
  };
  eventMetadata: { conversationId: string; messageId?: string | null };
}

export function resolveComposerTip(
  suggestion: InConversationBeacon | undefined,
  conversationId: string | null,
  messageId: string | undefined,
): ComposerTipSpec | null {
  if (!conversationId || !messageId || suggestion?.eventMetadata?.conversationId !== conversationId) return null;
  const { beacon, eventMetadata } = suggestion;
  if (beacon?.ui_info?.type !== "beacon_banner_info") return null;
  if (beacon.ui_info.dismiss_variant !== "persistent" && eventMetadata.messageId != null
    && eventMetadata.messageId !== messageId) return null;
  const prefix = "codex_composer_tip_";
  if (typeof beacon.beacon_id !== "string" || !beacon.beacon_id.startsWith(prefix)) return null;
  const id = beacon.beacon_id.slice(prefix.length).replaceAll("_", "-");
  return COMPOSER_TIPS.find((tip) => tip.id === id) ?? null;
}
