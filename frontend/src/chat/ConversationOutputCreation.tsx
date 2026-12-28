import { useId, useRef, useState } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { appendPromptTextToActiveComposer, useActiveComposerPromptInput } from "../composer/composer-prompt-input";
import { composerPluginReference, composerReferenceMarkdown } from "../composer/composer-references";
import { useComposerPlugins, type ComposerPlugin } from "../composer/useComposerPlugins";
import { useI18n, type Translate, type TranslationKey } from "../i18n";
import { ResourceCreateDocumentIcon, ResourceCreatePresentationIcon, ResourceCreateSpreadsheetIcon, ResourceCreateSiteIcon } from "../lib/conversation-resource-icons";
import { ThreadSummarySourceIcon } from "../lib/thread-summary-source-icons";

type OutputKind = "document" | "presentation" | "spreadsheet" | "site";
const outputKinds = [
  { kind: "document", pluginName: "documents", label: "创建文档", prompt: "用 {artifact} 创建新文档。先问我文档应包含什么内容。", Icon: ResourceCreateDocumentIcon },
  { kind: "presentation", pluginName: "presentations", label: "创建演示文稿", prompt: "用 {artifact} 创建新演示文稿。先问我演示文稿应包含什么内容。", Icon: ResourceCreatePresentationIcon },
  { kind: "spreadsheet", pluginName: "spreadsheets", label: "创建电子表格", prompt: "用 {artifact} 创建新电子表格。先问我电子表格应包含什么内容。", Icon: ResourceCreateSpreadsheetIcon },
  { kind: "site", pluginName: "sites", label: "创建网站", prompt: "用 {artifact} 创建新网站", Icon: ResourceCreateSiteIcon },
] satisfies Array<{ kind: OutputKind; pluginName: string; label: TranslationKey; prompt: TranslationKey; Icon: typeof ResourceCreateDocumentIcon }>;

function outputPrompt(tr: Translate, kind: typeof outputKinds[number], plugin: ComposerPlugin) {
  const prompt = tr(kind.prompt, { artifact: composerReferenceMarkdown(composerPluginReference(plugin)) });
  return kind.kind === "site" ? `${prompt} ` : prompt;
}

function OutputCreationMenu({ id, anchor, workspaceRoot, canAppend, keyboard, onClose }: {
  id: string; anchor: HTMLButtonElement; workspaceRoot: string; canAppend: boolean; keyboard: boolean; onClose(): void;
}) {
  const { t: tr } = useI18n();
  const { plugins, loading } = useComposerPlugins(canAppend, workspaceRoot);
  const items = outputKinds.map(kind => {
    const owners = plugins.filter(plugin => plugin.enabled && plugin.name.toLowerCase() === kind.pluginName);
    const plugin = owners.length === 1 ? owners[0] : undefined;
    return { label: tr(kind.label), icon: <kind.Icon aria-hidden="true" />, disabled: !canAppend || loading || !plugin,
      onClick: plugin ? () => { appendPromptTextToActiveComposer(outputPrompt(tr, kind, plugin)); } : undefined };
  });
  return <ContextMenu id={id} ariaLabel={tr("创建输出内容")} className="mc-chat-context-output-create-menu"
    position={{ x: 0, y: 0 }} anchor={anchor} side="bottom" align="end" returnFocusTo={anchor}
    focusFirst={keyboard} itemFontSize="var(--text-sm)" style={{ minWidth: 180 }} items={items} onClose={onClose} />;
}

export function ConversationOutputCreation() {
  const { t: tr } = useI18n();
  const activeInput = useActiveComposerPromptInput();
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [open, setOpen] = useState<{ keyboard: boolean } | null>(null);
  return <>
    <button ref={trigger} type="button" className="mc-chat-context-source-add" aria-label={tr("创建输出内容")}
      title={tr("创建输出内容")} aria-haspopup="menu" aria-expanded={Boolean(open)} aria-controls={open ? id : undefined}
      onClick={event => setOpen(value => value ? null : { keyboard: event.detail === 0 })}
      onKeyDown={event => {
        if (event.key !== "ArrowDown") return;
        event.preventDefault(); setOpen({ keyboard: true });
      }}><ThreadSummarySourceIcon icon="add" /></button>
    {open && <OutputCreationMenu key={activeInput?.workspaceRoot ?? "no-active-input"} id={id} anchor={trigger.current!}
      workspaceRoot={activeInput?.workspaceRoot ?? ""} canAppend={Boolean(activeInput)} keyboard={open.keyboard} onClose={() => setOpen(null)} />}
  </>;
}
