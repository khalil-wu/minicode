/**
 * Codex 26.1218.102019 composer tips (composerTips.* in 447241.7590e01998.js).
 * The active conversation's banner chooses one catalog entry.
 */
export type ComposerTipAction = "prefill" | "skills" | "plugins" | "computerUse" | "automations" | "work-mode" | "new-chat" | "notifications" | "voice-chat";

export interface ComposerTipSpec {
  id: string;
  action: ComposerTipAction;
  contentId: string;
  contentDefault: string;
  actionLabelId: string;
  actionLabelDefault: string;
  search?: string;
  skillName?: string;
  pluginId?: string;
  promptId?: string;
  promptDefault?: string;
}

export const COMPOSER_TIPS: readonly ComposerTipSpec[] = [
  {
    id: "documents",
    action: "prefill",
    skillName: "documents",
    contentId: "composerTips.documents.content",
    contentDefault: "Turn your work into a document you can download and share.",
    actionLabelId: "composerTips.documents.action",
    actionLabelDefault: "Create document",
    promptId: "composerTips.documents.prompt",
    promptDefault: "Turn this work into a document I can download and share.",
  },
  {
    id: "spreadsheets",
    action: "prefill",
    skillName: "spreadsheets",
    contentId: "composerTips.spreadsheets.content",
    contentDefault: "Create a spreadsheet to organize data, formulas, and next steps.",
    actionLabelId: "composerTips.spreadsheets.action",
    actionLabelDefault: "Create spreadsheet",
    promptId: "composerTips.spreadsheets.prompt",
    promptDefault: "Turn this work into a spreadsheet with organized data, formulas, and next steps.",
  },
  {
    id: "presentations",
    action: "prefill",
    skillName: "presentations",
    contentId: "composerTips.presentations.content",
    contentDefault: "Turn your notes or research into a presentation.",
    actionLabelId: "composerTips.presentations.action",
    actionLabelDefault: "Create presentation",
    promptId: "composerTips.presentations.prompt",
    promptDefault: "Turn these notes and research into a presentation.",
  },
  {
    id: "sites",
    action: "prefill",
    pluginId: "sites@openai-curated-remote",
    contentId: "composerTips.sites.content",
    contentDefault: "Ask ChatGPT to create a website from your idea.",
    actionLabelId: "composerTips.addToMessage.action",
    actionLabelDefault: "Add to message",
    promptId: "composerTips.sites.prompt",
    promptDefault: "Create a website from this idea: ",
  },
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
    id: "morning-briefing",
    action: "automations",
    contentId: "composerTips.morningBriefing.content",
    contentDefault: "Get a morning briefing from your connected apps.",
    actionLabelId: "composerTips.scheduleTask.action",
    actionLabelDefault: "Schedule task",
  },
  {
    id: "recurring-work",
    action: "automations",
    contentId: "composerTips.recurringWork.content",
    contentDefault: "Save time by turning a repeated request into a scheduled task.",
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
    id: "google-drive",
    action: "plugins",
    search: "Google Drive",
    contentId: "composerTips.googleDrive.content",
    contentDefault: "Connect Google Drive to find and work with your files.",
    actionLabelId: "composerTips.googleDrive.action",
    actionLabelDefault: "Connect Drive",
  },
  {
    id: "gmail",
    action: "plugins",
    search: "Gmail",
    contentId: "composerTips.gmail.content",
    contentDefault: "Connect Gmail to summarize emails and draft replies.",
    actionLabelId: "composerTips.gmail.action",
    actionLabelDefault: "Connect Gmail",
  },
  {
    id: "calendar",
    action: "plugins",
    search: "Calendar",
    contentId: "composerTips.calendar.content",
    contentDefault: "Connect your calendar to prepare for upcoming meetings.",
    actionLabelId: "composerTips.calendar.action",
    actionLabelDefault: "Connect Calendar",
  },
  {
    id: "work-mode",
    action: "work-mode",
    contentId: "composerTips.workMode.content",
    contentDefault: "Switch to Work for tasks that involve multiple steps or files.",
    actionLabelId: "composerTips.workMode.action",
    actionLabelDefault: "Try Work",
  },
  {
    id: "multiple-active-threads",
    action: "new-chat",
    contentId: "composerTips.multipleThreads.content",
    contentDefault: "ChatGPT can work on multiple tasks at once",
    actionLabelId: "composerTips.multipleThreads.action",
    actionLabelDefault: "Start new chat",
  },
  {
    id: "voice-chat",
    action: "voice-chat",
    contentId: "composerTips.voiceChat.content",
    contentDefault: "Start a voice chat when it’s easier to talk things through.",
    actionLabelId: "composerTips.voiceChat.action",
    actionLabelDefault: "Start voice",
  },
  {
    id: "notifications",
    action: "notifications",
    contentId: "composerTips.notifications.content",
    contentDefault: "Get notified when a task finishes or needs you.",
    actionLabelId: "composerTips.notifications.action",
    actionLabelDefault: "Enable notifications",
  },
  {
    id: "browser-use",
    action: "computerUse",
    contentId: "composerTips.browserUse.content",
    contentDefault: "Let ChatGPT navigate websites and take action in your browser.",
    actionLabelId: "composerTips.browserUse.action",
    actionLabelDefault: "Install extension",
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
