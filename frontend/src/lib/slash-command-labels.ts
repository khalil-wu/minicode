import type { ContextUsage } from "../stores/types";
import { projectContextUsage } from "../shell/UsageRing";

/**
 * Builtin composer slash commands resolve their menu copy from the same
 * Codex message ids (composer.<name>SlashCommand.*) that the native catalog
 * uses, instead of showing the backend's Chinese catalog strings in every
 * locale. Commands that Codex does not ship keep the same naming scheme so
 * the menu is locale-complete.
 */
export interface BuiltinSlashCommandLabelSpec {
  titleKey: string;
  descriptionKey: string;
  hasSubmenu?: boolean;
}

export const BUILTIN_SLASH_COMMAND_LABELS: Readonly<Record<string, BuiltinSlashCommandLabelSpec>> = {
  review: { titleKey: "composer.reviewSlashCommand.title", descriptionKey: "composer.reviewSlashCommand.description" },
  export: { titleKey: "composer.exportSlashCommand.title", descriptionKey: "composer.exportSlashCommand.description" },
  chat: { titleKey: "composer.chatSlashCommand.title", descriptionKey: "composer.chatSlashCommand.description" },
  project: { titleKey: "composer.projectSlashCommand.title", descriptionKey: "composer.projectSlashCommand.description", hasSubmenu: true },
  local: { titleKey: "composer.mode.localSlashCommand.title", descriptionKey: "composer.mode.localSlashCommand.description" },
  feedback: { titleKey: "composer.feedbackSlashCommand.title", descriptionKey: "composer.feedbackSlashCommand.description" },
  sketch: { titleKey: "composer.sketchSlashCommand.title", descriptionKey: "composer.sketchSlashCommand.description" },
  reasoning: { titleKey: "composer.reasoningSlashCommand.title", descriptionKey: "composer.reasoningSlashCommand.description", hasSubmenu: true },
  speed: { titleKey: "composer.speedSlashCommand.title", descriptionKey: "composer.speedSlashCommand.description", hasSubmenu: true },
  voice: { titleKey: "composer.voiceSlashCommand.title", descriptionKey: "composer.voiceSlashCommand.usage", hasSubmenu: true },
  plan: { titleKey: "composer.planSlashCommand.title", descriptionKey: "composer.planSlashCommand.enableDescription" },
  permissions: { titleKey: "composer.permissionsSlashCommand.title", descriptionKey: "composer.permissionsSlashCommand.description" },
  bypass: { titleKey: "composer.bypassSlashCommand.title", descriptionKey: "composer.bypassSlashCommand.description" },
  skill: { titleKey: "composer.skillSlashCommand.title", descriptionKey: "composer.skillSlashCommand.description" },
  skills: { titleKey: "composer.skillsSlashCommand.title", descriptionKey: "composer.skillsSlashCommand.description" },
  model: { titleKey: "composer.modelSlashCommand.title", descriptionKey: "composer.modelSlashCommand.description", hasSubmenu: true },
  mcp: { titleKey: "composer.mcpSlashCommand.title", descriptionKey: "composer.mcpSlashCommand.description", hasSubmenu: true },
  plugins: { titleKey: "composer.pluginsSlashCommand.title", descriptionKey: "composer.pluginsSlashCommand.description" },
  new: { titleKey: "composer.newSlashCommand.title", descriptionKey: "composer.newSlashCommand.description" },
  clear: { titleKey: "composer.clearSlashCommand.title", descriptionKey: "composer.clearSlashCommand.description" },
  approve: { titleKey: "composer.autoReviewDenialsSlashCommand.title", descriptionKey: "composer.autoReviewDenialsSlashCommand.description" },
  compact: { titleKey: "composer.compactSlashCommand.title", descriptionKey: "composer.compactSlashCommand.description" },
  goal: { titleKey: "composer.goalSlashCommand.title", descriptionKey: "composer.goalSlashCommand.setDescription" },
  memory: { titleKey: "composer.memoriesSlashCommand.title", descriptionKey: "composer.memoriesSlashCommand.description" },
  archive: { titleKey: "composer.archiveSlashCommand.title", descriptionKey: "composer.archiveSlashCommand.description" },
  status: { titleKey: "composer.statusSlashCommand.title", descriptionKey: "composer.statusSlashCommand.description" },
  usage: { titleKey: "composer.usageSlashCommand.title", descriptionKey: "composer.usageSlashCommand.description" },
  context: { titleKey: "composer.contextSlashCommand.title", descriptionKey: "composer.contextSlashCommand.description" },
  cost: { titleKey: "composer.costSlashCommand.title", descriptionKey: "composer.costSlashCommand.description" },
  init: { titleKey: "composer.initSlashCommand.title", descriptionKey: "composer.initSlashCommand.description" },
  resume: { titleKey: "composer.resumeSlashCommand.title", descriptionKey: "composer.resumeSlashCommand.description" },
  fork: { titleKey: "composer.forkSlashCommand.title", descriptionKey: "composer.forkSlashCommand.description" },
  side: { titleKey: "composer.sideSlashCommand.title", descriptionKey: "composer.sideSlashCommand.description" },
  pet: { titleKey: "composer.petOverlaySlashCommand.title", descriptionKey: "composer.petOverlaySlashCommand.description" },
  pin: { titleKey: "composer.starSlashCommand.title", descriptionKey: "composer.starSlashCommand.description" },
  rename: { titleKey: "composer.renameSlashCommand.title", descriptionKey: "composer.renameSlashCommand.description" },
  delete: { titleKey: "composer.deleteSlashCommand.title", descriptionKey: "composer.deleteSlashCommand.description" },
  personality: { titleKey: "composer.personalitySlashCommand.title", descriptionKey: "composer.personalitySlashCommand.description" },
  recap: { titleKey: "composer.recapSlashCommand.title", descriptionKey: "composer.recapSlashCommand.description" },
  btw: { titleKey: "composer.btwSlashCommand.title", descriptionKey: "composer.btwSlashCommand.description" },
  stop: { titleKey: "composer.stopSlashCommand.title", descriptionKey: "composer.stopSlashCommand.description" },
  clean: { titleKey: "composer.cleanSlashCommand.title", descriptionKey: "composer.cleanSlashCommand.description" },
  ps: { titleKey: "composer.psSlashCommand.title", descriptionKey: "composer.psSlashCommand.description" },
  diff: { titleKey: "composer.diffSlashCommand.title", descriptionKey: "composer.diffSlashCommand.description" },
  hooks: { titleKey: "composer.hooksSlashCommand.title", descriptionKey: "composer.hooksSlashCommand.description" },
  "debug-config": { titleKey: "composer.debugConfigSlashCommand.title", descriptionKey: "composer.debugConfigSlashCommand.description" },
  worktree: { titleKey: "composer.worktreeSlashCommand.title", descriptionKey: "composer.worktreeSlashCommand.enableDescription" },
  agents: { titleKey: "composer.agentsSlashCommand.title", descriptionKey: "composer.agentsSlashCommand.description" },
  subagents: { titleKey: "composer.subagentsSlashCommand.title", descriptionKey: "composer.subagentsSlashCommand.description" },
};

export interface BuiltinSlashCommandDynamicContext {
  formatMessage: (descriptor: { id: string; defaultMessage?: string }, values?: Record<string, string | number>) => string;
  contextUsage?: ContextUsage | null;
  agentMode?: string | null;
  effortLevel?: string | null;
  isWorktree?: boolean;
  reasoningLabelKey?: string | null;
  voiceActive?: boolean;
}

/** Codex 647747.79f6dafb28.js: each builtin slash row resolves title plus a dynamic description. */
export function resolveBuiltinSlashCommandCopy(
  commandName: string,
  context: BuiltinSlashCommandDynamicContext,
): { displayName: string; description: string; hasSubmenu?: boolean } | null {
  const name = commandName.replace(/^\//, "").toLowerCase();
  const spec = BUILTIN_SLASH_COMMAND_LABELS[name];
  if (!spec) return null;
  const { formatMessage } = context;
  let description = formatMessage({ id: spec.descriptionKey });
  if (name === "compact") {
    const usage = projectContextUsage(context.contextUsage ?? null);
    if (usage) {
      description = formatMessage(
        { id: "composer.compactSlashCommand.descriptionWithUsage", defaultMessage: "Compact this chat's context ({usage}% full)" },
        { usage: Math.round(usage.percent) },
      );
    }
  } else if (name === "plan") {
    description = formatMessage({
      id: context.agentMode === "plan" ? "composer.planSlashCommand.disableDescription" : "composer.planSlashCommand.enableDescription",
    });
  } else if (name === "reasoning") {
    if (context.reasoningLabelKey) description = formatMessage({ id: context.reasoningLabelKey });
  } else if (name === "worktree") {
    description = formatMessage({
      id: context.isWorktree ? "composer.worktreeSlashCommand.disableDescription" : "composer.worktreeSlashCommand.enableDescription",
    });
  } else if (name === "voice" && context.voiceActive) {
    description = formatMessage({ id: "composer.realtime.endCall", defaultMessage: "Stop voice chat" });
  }
  return {
    displayName: formatMessage({ id: spec.titleKey }),
    description,
    ...(spec.hasSubmenu ? { hasSubmenu: true } : {}),
  };
}
