import type { ClientCommand } from "../protocol/events";
import type { ChatMessage, FileContextRef, SkillContextRef, SkillInfo, SlashCommand } from "../stores/types";
import { workspaceFilePathsEqual } from "./workspace-path";
import type { AgentProviderCapabilities, ModelServiceTier } from "../protocol/capabilities";
import type { RealtimeCapability } from "../protocol/realtime-types";
import { applyServiceTierSetting, getComposerServiceTier, resolveModelServiceTiers, selectedServiceTier, serviceTierIconKind } from "../composer/service-tier-state";

type SendClientCommand = (command: ClientCommand) => boolean | void;

type SendChatMessage = (options: {
  displayContent: string;
  backendContent: string;
  skipLocalAppend: boolean;
}) => boolean | Promise<boolean>;

type SendUserMessage = (content: string) => Promise<boolean>;

export type RuntimeCommandState = {
  conversationId?: string | null;
  activeConversationDraftId?: string | null;
  currentModel?: string;
  availableModelOptions?: { model: string; serviceTiers?: ModelServiceTier[]; reasoningEffortLevels?: string[]; defaultReasoningEffort?: string }[];
  runtimeCapabilities?: {
    provider_capabilities?: AgentProviderCapabilities;
    realtime?: RealtimeCapability;
  } | null;
  appMode?: "cowork" | "code" | "chat";
  agentMode?: "build" | "plan" | "review" | "explore";
  permissionMode?: "confirm" | "plan" | "auto" | "bypass";
  availableSkills?: SkillInfo[];
  workingDirectory?: string;
  isGitRepo?: boolean;
  gitChanges?: { isGitRepo?: boolean };
  workspaceGit?: {
    branch?: string;
    isWorktree?: boolean;
    currentPath?: string;
    mainRepoPath?: string | null;
  } | null;
  conversations?: Array<{
    id: string;
    title: string;
    gitBranch?: string;
    worktreePath?: string;
    gitIsolated?: boolean;
    workspaceRoot?: string;
    archived?: boolean;
  }>;
  slashCommands?: SlashCommand[];
  skillsMarketplaceOpen?: boolean;
  setAppMode?: (mode: "cowork" | "code" | "chat") => void;
  addSelectedSkill?: (skill: Omit<SkillContextRef, "kind">) => void;
  hydrateConversationMessages?: (
    conversationId: string,
    messages: ChatMessage[],
    options?: { activate?: boolean; isStreaming?: boolean },
  ) => void;
  toggleSkillsMarketplace?: () => void;
  setAgentMode?: (mode: "build" | "plan" | "review" | "explore") => void | Promise<unknown>;
  setEffortLevel?: (level: string) => void | Promise<unknown>;
  setPermissionMode?: (mode: "confirm" | "plan" | "auto" | "bypass") => void;
  upsertSystemMessage?: (
    id: string,
    content: string,
    options?: { replacePrefix?: string },
  ) => void;
};

export type RuntimeSlashCommandDeps = {
  getState: () => RuntimeCommandState;
  setState: (patch: { messages?: ChatMessage[]; isStreaming?: boolean }) => void;
  sendClientCommand: SendClientCommand;
  sendChatMessage: SendChatMessage;
  sendUserMessage?: SendUserMessage;
  confirmClear: () => Promise<boolean>;
};

export type RuntimeSlashCommandResult = {
  sent: boolean;
  reset: "none" | "input" | "composer";
};

export type ParsedRuntimeSlashInput = {
  command: string;
  rest: string;
  commandLine: string;
  mentions: FileContextRef[];
};

export type RuntimeSlashMenuItem = {
  name: string;
  description: string;
  section?: "Review" | "Context" | "Skills" | "System" | "Tools" | "Project" | "Workspace" | "Commands";
  keywords?: string[];
};

export type RuntimeSlashPaletteItem = RuntimeSlashMenuItem & {
  id: string;
  commandLine: string;
};

export type RuntimeSlashMenuSelectionState = Pick<RuntimeCommandState, "availableSkills" | "workingDirectory"> & {
  slashCommands?: SlashCommand[];
};

export type RuntimeSlashMenuSelection =
  | { kind: "close" }
  | { kind: "skill_picker" }
  | { kind: "skill"; skill: Omit<SkillContextRef, "kind"> }
  | { kind: "tokenize"; command: string }
  | { kind: "execute"; commandLine: string };

export type RuntimeSlashPanelDraftDeps = {
  slashPanelOpen: boolean;
  slashCommands: SlashCommand[];
  openSlashPanel: () => void;
  closeSlashPanel: () => void;
  setMenuFilter: (filter: string) => void;
  sendClientCommand: SendClientCommand;
};

// MiniCode recursively exposes nested command files with colon-separated
// names (for example commands/review/security.md -> /review:security). Keep
// every Composer stage on this same token grammar; dots are valid in
// file-backed command names as well.

const result = (sent: boolean, reset: RuntimeSlashCommandResult["reset"]): RuntimeSlashCommandResult => ({
  sent,
  reset,
});

const commandProvenanceLabel = (command: SlashCommand): string => {
  const source = String(command.source || "").trim().toLowerCase();
  if (!source || source === "builtin") return "";
  if (source === "extension") return "MiniCode extension";
  if (source === "project") return "Project command";
  if (source === "personal" || source === "user") return "Personal command";
  if (source === "managed") return "Managed command";
  return `${command.source} command`;
};

const findRuntimeSlashCommand = (command: string, slashCommands: SlashCommand[]): SlashCommand | undefined => {
  const normalized = command.replace(/^\//, "").toLowerCase();
  return slashCommands.find((item) =>
    item.command.toLowerCase() === normalized ||
    item.name.toLowerCase() === normalized ||
    item.label.toLowerCase() === `/${normalized}`,
  );
};

export const buildRuntimeSlashMenuItems = (slashCommands: SlashCommand[]): RuntimeSlashMenuItem[] => {
  const seen = new Set<string>();
  return slashCommands.flatMap((command) => {
    const name = command.label?.startsWith("/") ? command.label : `/${command.command}`;
    if (seen.has(name)) return [];
    seen.add(name);
    const provenance = commandProvenanceLabel(command);
    const availabilityReason = String(command.availability?.reason || "").trim();
    // Builtin metadata ("local", "session", "builtin") is routing detail, not
    // search vocabulary; exposing it makes typos like "/local" fuzzy-match
    // unrelated commands. Project/extension commands keep their provenance.
    const keywords = command.source === "builtin" ? [] : [
      command.source,
      command.kind,
      command.availability?.scope,
      command.extensionPath,
      command.sourcePath,
    ].filter((value): value is string => Boolean(value));
    return [{
      name,
      description: [command.description, provenance, availabilityReason].filter(Boolean).join(" · "),
      section: "Commands" as const,
      keywords,
    }];
  });
};

/**
 * Argument-stage menu: when the typed line is a local command that declares
 * structured args ("/effort", "/effort lo"), return the bare command followed
 * by its argument completions, filtered by the partial argument text.
 * Returns null when the active line is not in an argument stage.
 */
export const buildRuntimeSlashArgMenuItems = (
  slashFilter: string,
  slashCommands: SlashCommand[],
): RuntimeSlashMenuItem[] | null => {
  const match = slashFilter.match(/^\/([a-z0-9][a-z0-9._:-]*)(\s+(\S*))?$/i);
  if (!match) return null;
  const commandName = match[1].toLowerCase();
  const hasSpace = match[2] !== undefined;
  const partialArg = (match[3] || "").toLowerCase();

  const command = findRuntimeSlashCommand(commandName, slashCommands);
  if (!command || command.type !== "local" || !command.args?.length) return null;

  // Argument stage requires the command name to be fully typed: "/effort" or
  // "/effort lo" — a prefix like "/eff" stays in normal command filtering.
  const argItems = command.args
    .filter((arg) => !partialArg || arg.value.toLowerCase().startsWith(partialArg))
    .map((arg) => ({
      name: `/${command.command} ${arg.value}`,
      description: arg.description,
    }));
  if (argItems.length === 0) return null;

  if (hasSpace) return argItems;
  return [
    { name: `/${command.command}`, description: command.description },
    ...argItems,
  ];
};

export const buildRuntimeSlashPaletteItems = (
  slashCommands: SlashCommand[],
  options?: { exclude?: string[] },
): RuntimeSlashPaletteItem[] => {
  const excluded = new Set(
    (options?.exclude ?? []).map((command) => command.replace(/^\//, "").toLowerCase()),
  );
  return buildRuntimeSlashMenuItems(slashCommands)
    .filter((item) => !excluded.has(item.name.replace(/^\//, "").toLowerCase()))
    .map((item) => {
      const commandName = item.name.replace(/^\//, "");
      return {
        ...item,
        id: `slash.${commandName}`,
        commandLine: `/${commandName}`,
      };
    });
};

export const parseRuntimeSlashInput = (content: string): ParsedRuntimeSlashInput | null => {
  const slashMatch = content.trim().match(/^(\/[a-z0-9][a-z0-9._:-]*)(?:\s+(.*))?$/is);
  if (!slashMatch) return null;

  const command = slashMatch[1].toLowerCase();
  const rawRest = (slashMatch[2] || "").trim();
  const mentions: FileContextRef[] = [];
  for (const match of rawRest.matchAll(/@(file|folder|url):([^\s]+)/g)) {
    const kind = match[1] as "file" | "folder" | "url";
    const path = match[2];
    const name = kind === "url" ? path : (path.split(/[/\\]/).pop() || path);
    mentions.push({ path, name, kind });
  }
  const rest = rawRest.replace(/@(file|folder|url):[^\s]+/g, "").trim();
  return {
    command,
    rest,
    commandLine: [command, rest].filter(Boolean).join(" "),
    mentions,
  };
};

export const isRuntimeSlashCommandInput = (content: string): boolean => {
  if (!content.startsWith("/") || content.startsWith("//")) return false;
  return /^\/[a-z0-9][a-z0-9._:-]*(?:\s+.*)?$/i.test(content.trimEnd());
};

export const getRuntimeSlashCommandLine = (value: string): string | null => {
  const lines = value.split("\n");
  if (lines.length > 1 && lines.slice(0, -1).some((line) => line.trim().length > 0)) return null;
  const line = lines[lines.length - 1];
  if (line === "/") return line;
  if (!isRuntimeSlashCommandInput(line)) return null;
  return line;
};

export const getActiveRuntimeSlashCommand = (value: string): string | null => {
  const line = getRuntimeSlashCommandLine(value);
  if (!line || line === "/") return null;
  return line.match(/^(\/[a-z0-9][a-z0-9._:-]*)/i)?.[1] ?? null;
};

export const shouldTokenizeRuntimeSlashCommand = (
  command: string,
  slashCommands: SlashCommand[],
): boolean => findRuntimeSlashCommand(command, slashCommands)?.type === "template";

const isRuntimeSlashSkillCommand = (command: string, slashCommands: SlashCommand[]): boolean => {
  if (!/^\/skills?$/i.test(command)) return false;
  const catalogCommand = findRuntimeSlashCommand(command, slashCommands);
  return !catalogCommand || (catalogCommand.type === "local" && (!catalogCommand.source || catalogCommand.source === "builtin"));
};

export const isRuntimeSlashSkillPicker = (value: string, slashCommands: SlashCommand[]): boolean => {
  const command = value.match(/^(\/skills?)\s+/i)?.[1];
  return Boolean(command && isRuntimeSlashSkillCommand(command, slashCommands));
};

export const syncRuntimeSlashPanelForDraft = (
  value: string,
  deps: RuntimeSlashPanelDraftDeps,
): boolean => {
  const slashCommandLine = getRuntimeSlashCommandLine(value);
  const slashMenuLine = slashCommandLine && (
    !/\s/.test(slashCommandLine) ||
    isRuntimeSlashSkillPicker(slashCommandLine, deps.slashCommands) ||
    buildRuntimeSlashArgMenuItems(slashCommandLine, deps.slashCommands) !== null
  ) ? slashCommandLine : null;
  if (slashMenuLine && !deps.slashPanelOpen) {
    deps.openSlashPanel();
    deps.setMenuFilter(slashMenuLine);
    if (isRuntimeSlashSkillCommand(slashMenuLine.split(/\s/)[0], deps.slashCommands)) {
      deps.sendClientCommand({ type: "skills.list" });
    }
    return true;
  }

  if (deps.slashPanelOpen) {
    if (slashMenuLine) {
      deps.setMenuFilter(slashMenuLine);
      return true;
    }

    deps.closeSlashPanel();
    deps.setMenuFilter("");
  }

  return false;
};

const findExactRuntimeSkill = (skills: SkillInfo[] | undefined, query: string): SkillInfo | null => {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return null;
  return (skills ?? []).find((skill) => skill.name.toLowerCase() === normalized) ?? null;
};

export const resolveRuntimeSlashMenuSelection = (
  value: string,
  state: RuntimeSlashMenuSelectionState,
): RuntimeSlashMenuSelection => {
  if (!value) return { kind: "close" };

  const encodedSkillPath = value.match(/^skill-path:(.+)$/)?.[1];
  const encodedSkillName = value.match(/^skill-name:(.+)$/)?.[1];
  if (encodedSkillPath || encodedSkillName) {
    const skillPath = encodedSkillPath ? decodeURIComponent(encodedSkillPath) : "";
    const skillName = encodedSkillName ? decodeURIComponent(encodedSkillName) : "";
    const selected = (state.availableSkills ?? []).find((skill) => (
      skillPath
        ? workspaceFilePathsEqual(skill.path, skillPath, state.workingDirectory)
        : skill.name === skillName
    ));
    if (selected) {
      return {
        kind: "skill",
        skill: {
          name: selected.name,
          path: selected.path,
          description: selected.description,
          sourceLevel: selected.source_level,
        },
      };
    }
  }

  const command = value.match(/^(\/[a-z0-9][a-z0-9._:-]*)/i)?.[1] ?? value;
  const slashCommands = state.slashCommands ?? [];
  if (/^\/skill$/i.test(value.trim()) && isRuntimeSlashSkillCommand(value.trim(), slashCommands)) {
    return { kind: "skill_picker" };
  }

  const catalogCommand = findRuntimeSlashCommand(command, slashCommands);
  if (catalogCommand) {
    return catalogCommand.type === "template"
      ? { kind: "tokenize", command }
      : { kind: "execute", commandLine: value };
  }

  const commandName = command.replace(/^\//, "").toLowerCase();
  const skill = findExactRuntimeSkill(state.availableSkills, commandName);
  if (skill) {
    return {
      kind: "skill",
      skill: {
        name: skill.name,
        path: skill.path,
        description: skill.description,
        sourceLevel: skill.source_level,
      },
    };
  }

  return { kind: "execute", commandLine: value };
};

export const parseComposerShellCommand = (rawInput: string): string | null => {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith("!") || trimmed.startsWith("![") || trimmed.startsWith("!!")) {
    return null;
  }
  const command = trimmed.slice(1).trim();
  return command ? command : null;
};

export const formatUserShellCommandOutput = (
  command: string,
  output: string,
  exitCode: number,
): string => {
  const body = output.trim();
  const header = exitCode !== 0 ? `$ ${command} (exit ${exitCode})` : `$ ${command}`;
  return body ? `${header}\n${body}` : header;
};

export const executeRuntimeSlashCommand = async (
  commandLine: string,
  deps: RuntimeSlashCommandDeps,
): Promise<RuntimeSlashCommandResult> => {
  const parsed = parseRuntimeSlashInput(commandLine);
  const command = parsed?.command ?? (commandLine.match(/^(\/[a-z0-9][a-z0-9._:-]*)/i)?.[1]?.toLowerCase() ?? commandLine);
  const notifySource = async (id: string, values?: Record<string, string | number>, level: "info" | "warning" = "info") => {
    if (typeof window === "undefined") return;
    const [{ pushToast }, i18n] = await Promise.all([import("../overlays/ToastContainer"), import("../i18n")]);
    pushToast(i18n.formatSourceMessage(i18n.getAppLocale(), { id }, values), level, 3500);
  };
  if (command === "/project") {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("composer:open-project-picker"));
    }
    return result(true, "input");
  }
  if (command === "/chat") {
    // Codex /chat leaves project work and enters the projectless chat mode.
    deps.getState().setAppMode?.("chat");
    return result(true, "input");
  }
  if (command === "/ide") {
    const state = deps.getState();
    state.setAppMode?.("code");
    return result(true, "input");
  }
  if (command === "/feedback") {
    if (typeof window !== "undefined") {
      const { openFeedbackDiagnosticsModal } = await import("../lib/feedback-diagnostics-navigation");
      openFeedbackDiagnosticsModal();
    }
    return result(true, "input");
  }
  if (command === "/sketch") {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("composer:open-sketch"));
    }
    return result(true, "input");
  }
  if (command === "/model") {
    if (!parsed?.rest && typeof document !== "undefined") {
      document.dispatchEvent(new CustomEvent("open-model-menu"));
      return result(true, "input");
    }
  }
  if (command === "/plan") {
    const state = deps.getState();
    const rest = (parsed?.rest ?? "").trim();
    if (!rest) {
      const next = state.agentMode === "plan" ? "build" : "plan";
      await state.setAgentMode?.(next);
      return result(true, "input");
    }
    if (state.agentMode !== "plan") {
      await state.setAgentMode?.("plan");
    }
    // Fall through: the authoritative dispatcher strips /plan and runs the
    // remainder as a conversational-plan turn.
  }
  if (command === "/reasoning") {
    const state = deps.getState();
    const arg = (parsed?.rest ?? "").trim().toLowerCase();
    if (!arg) {
      if (typeof document !== "undefined") document.dispatchEvent(new CustomEvent("open-model-menu"));
      return result(true, "input");
    }
    const option = state.availableModelOptions?.find(item => item.model === state.currentModel);
    const allowed = option?.reasoningEffortLevels?.map(level => String(level).toLowerCase());
    if (allowed?.length && !allowed.includes(arg)) {
      await notifySource("settings.automations.reasoning.unsupported", { effort: arg }, "warning");
      return result(true, "input");
    }
    await state.setEffortLevel?.(arg);
    return result(true, "input");
  }
  if (command === "/voice") {
    const state = deps.getState();
    const arg = (parsed?.rest ?? "").trim().toLowerCase();
    const capability = state.runtimeCapabilities?.realtime;
    if (!capability?.enabled || !capability?.configured) {
      await notifySource("composer.voiceSlashCommand.unavailable");
      return result(true, "input");
    }
    if (arg === "settings") {
      const { openSettings } = await import("../lib/settings-navigation");
      openSettings("voice");
      return result(true, "input");
    }
    if (arg && arg !== "mute" && arg !== "stop") {
      await notifySource("composer.voiceSlashCommand.usage");
      return result(true, "input");
    }
    const { realtimeController } = await import("../composer/realtime-controller");
    const call = realtimeController.getSnapshot();
    if (!arg) {
      if (call.phase === "inactive") await realtimeController.start(capability);
      else await realtimeController.stop();
      return result(true, "input");
    }
    if (call.phase === "inactive") {
      await notifySource("composer.voiceSlashCommand.inactive");
      return result(true, "input");
    }
    if (arg === "mute") realtimeController.toggleMicrophone();
    else await realtimeController.stop();
    return result(true, "input");
  }
  if (command === "/fast" || command === "/speed") {
    const state = deps.getState();
    const arg = (parsed?.rest ?? "").trim();
    const alias = arg.toLowerCase();
    const catalog = resolveModelServiceTiers(state.currentModel ?? "", state.availableModelOptions ?? [], state.runtimeCapabilities?.provider_capabilities);
    const fastTier = catalog.find(tier => serviceTierIconKind(tier) === "fast");
    const current = selectedServiceTier(catalog, getComposerServiceTier(state.conversationId, state.activeConversationDraftId));
    const standard = ["off", "default", "standard"].includes(alias);
    const nextTier = standard ? null : !arg ? current && serviceTierIconKind(current) === "fast" ? null : fastTier?.id
      : catalog.find(tier => tier.id === arg)?.id ?? (["on", "fast", "priority"].includes(alias) ? fastTier?.id : undefined);
    if (nextTier === undefined) return result(true, "input");
    const applied = await applyServiceTierSetting(nextTier, state.conversationId);
    const after = deps.getState();
    if ((after.conversationId ?? null) !== (state.conversationId ?? null)
      || (after.activeConversationDraftId ?? null) !== (state.activeConversationDraftId ?? null)
      || after.currentModel !== state.currentModel || after.workingDirectory !== state.workingDirectory) return result(true, "input");
    if (typeof window !== "undefined") {
      const [{ pushToast }, { translateApp }] = await Promise.all([
        import("../overlays/ToastContainer"),
        import("../i18n"),
      ]);
      const owner = deps.getState();
      if ((owner.conversationId ?? null) !== (state.conversationId ?? null)
        || (owner.activeConversationDraftId ?? null) !== (state.activeConversationDraftId ?? null)
        || owner.currentModel !== state.currentModel || owner.workingDirectory !== state.workingDirectory) return result(true, "input");
      if (!applied.ok) {
        pushToast(applied.message || translateApp("切换速度档位失败。"), "error");
      } else if (selectedServiceTier(catalog, applied.serviceTier) && serviceTierIconKind(selectedServiceTier(catalog, applied.serviceTier)!) === "fast") {
        pushToast(translateApp("已开启快速模式 (Fast)"), "success", 2500);
      } else if (!applied.serviceTier) {
        pushToast(translateApp("已恢复默认速度档位"), "info", 2500);
      }
    }
    return result(true, "input");
  }
  if (command === "/memories" || command === "/status" || command === "/mcp") {
    const isTemplate = shouldTokenizeRuntimeSlashCommand(command, deps.getState().slashCommands ?? []);
    if (!isTemplate && !parsed?.rest && typeof window !== "undefined") {
      const event = new CustomEvent("composer:open-slash-card", {
        cancelable: true,
        detail: { kind: command.slice(1) as "memories" | "status" | "mcp" },
      });
      const handled = !window.dispatchEvent(event);
      if (handled) {
        return result(true, "input");
      }
    }
  }
  if (command === "/init") {
    const state = deps.getState();
    const workspaceRoot = (state.workingDirectory || "").trim();
    if (workspaceRoot && !parsed?.rest && typeof window !== "undefined") {
      try {
        const { readWorkspaceFile } = await import("../protocol/workspace");
        const existing = await readWorkspaceFile("AGENTS.md", workspaceRoot);
        if (existing && typeof existing.content === "string") {
          const [{ pushToast }, { translateApp }] = await Promise.all([
            import("../overlays/ToastContainer"),
            import("../i18n"),
          ]);
          pushToast(
            translateApp("工作区根目录已存在 AGENTS.md，已跳过 /init 以避免覆盖现有指令文件。"),
            "info",
            4500,
          );
          return result(true, "input");
        }
      } catch {
        // File does not exist (404) or workspace unreadable; continue normal /init flow.
      }
    }
  }
  if (command === "/local" || command === "/worktree") {
    const state = deps.getState();
    const target: "local" | "worktree" = command === "/worktree" ? "worktree" : "local";
    const conv = state.conversationId
      ? state.conversations?.find((item) => item.id === state.conversationId)
      : undefined;
    const hasGitRepo = Boolean(
      state.isGitRepo
      || state.gitChanges?.isGitRepo
      || state.workspaceGit?.branch
      || state.workspaceGit?.isWorktree
      || conv?.gitBranch
      || conv?.worktreePath
      || conv?.gitIsolated,
    );
    if (conv && hasGitRepo && !conv.archived) {
      const convIsWorktree = Boolean(conv.gitIsolated || conv.worktreePath);
      const alreadyOnTarget = (target === "worktree") === convIsWorktree;
      if (!alreadyOnTarget) {
        const { handoffConversationWorktree } = await import("./handoff-worktree");
        void handoffConversationWorktree(conv.id, conv.title, target);
        return result(true, "input");
      }
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("composer:switch-execution-target", { detail: { target } }));
    }
    return result(true, "input");
  }
  const isTemplate = shouldTokenizeRuntimeSlashCommand(
    command,
    deps.getState().slashCommands ?? [],
  );
  const sent = await deps.sendChatMessage({
    displayContent: commandLine,
    backendContent: commandLine,
    // Template commands enter the normal agent stream and therefore need the
    // same client-owned message ids as an ordinary prompt. Local/server
    // commands render their own response and keep the historical no-append path.
    skipLocalAppend: !isTemplate,
  });
  return result(sent, sent ? isTemplate ? "composer" : "input" : "none");
};
