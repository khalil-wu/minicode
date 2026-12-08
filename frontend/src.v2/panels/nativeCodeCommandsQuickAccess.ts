/*---------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See NOTICE.source-code-quick-input for provenance.
 *--------------------------------------------------------------------------------------------*/
import type { editor } from "monaco-editor/editor/editor.api.js";
import { AbstractEditorCommandsQuickAccessProvider } from "monaco-editor/editor/contrib/quickAccess/browser/commandsQuickAccess.js";
import { IInstantiationService } from "monaco-editor/platform/instantiation/common/instantiation.js";
import { IKeybindingService } from "monaco-editor/platform/keybinding/common/keybinding.js";
import { ICommandService } from "monaco-editor/platform/commands/common/commands.js";
import { ITelemetryService } from "monaco-editor/platform/telemetry/common/telemetry.js";
import { IDialogService } from "monaco-editor/platform/dialogs/common/dialogs.js";
import { IContextKeyService } from "monaco-editor/platform/contextkey/common/contextkey.js";
import { MenuId, MenuRegistry, isIMenuItem } from "monaco-editor/platform/actions/common/actions.js";
import { stripIcons } from "monaco-editor/base/common/iconLabels.js";

export interface NativeCodeCommandContext {
  editor: editor.ICodeEditor | undefined;
  locale: string;
}

/** Installed CommandsQuickAccessProvider: editor actions plus the real CommandPalette menu.
 * Filtering, prefix parsing, MRU and execution remain the shipped Monaco provider. */
export class NativeCodeCommandsQuickAccessProvider extends AbstractEditorCommandsQuickAccessProvider {
  constructor(private readonly context: NativeCodeCommandContext, instantiation: any, keybindings: any,
    commands: any, telemetry: any, dialogs: any, private readonly contextKeys: any) {
    super({ showAlias: context.locale !== "en-US", noResultsPick: () => ({
      label: context.locale === "en-US" ? "No matching commands" : "没有匹配的命令", commandId: "",
    }) }, instantiation, keybindings, commands, telemetry, dialogs);
  }
  get activeTextEditorControl() { return this.context.editor; }
  async getCommandPicks(token: { isCancellationRequested: boolean }) {
    return token.isCancellationRequested ? [] : [...this.getCodeEditorCommandPicks(), ...this.getGlobalCommandPicks()];
  }
  hasAdditionalCommandPicks() { return false; }
  async getAdditionalCommandPicks() { return []; }
  private getGlobalCommandPicks() {
    // The workbench scopes this menu to the active editor's context key service.
    const context = (this.context.editor as (editor.ICodeEditor & {
      invokeWithinContext<T>(callback: (accessor: { get(id: unknown): T }) => T): T;
    }) | undefined)?.invokeWithinContext(accessor => accessor.get(IContextKeyService)) ?? this.contextKeys;
    return MenuRegistry.getMenuItems(MenuId.CommandPalette)
      .filter((item: any) => isIMenuItem(item) && context.contextMatchesRules(item.when)
        && context.contextMatchesRules(item.command.precondition))
      .map(({ command }: any) => {
        let label = (typeof command.title === "string" ? command.title : command.title.value) || command.id;
        const category = typeof command.category === "string" ? command.category : command.category?.value;
        if (category) label = `${category}: ${label}`;
        const alias = typeof command.title !== "string" ? command.title.original : undefined;
        const categoryAlias = category && command.category && typeof command.category !== "string" ? command.category.original : undefined;
        const description = command.metadata?.description;
        return { commandId: command.id, commandWhen: command.precondition?.serialize(),
          commandAlias: alias && category ? `${categoryAlias || category}: ${alias}` : alias,
          label: stripIcons(label), commandCategory: category,
          commandDescription: description === undefined || typeof description !== "string"
            ? description : { value: description, original: description } };
      });
  }
}

// Keep the source instantiation metadata; context is the only host-owned argument.
[IInstantiationService, IKeybindingService, ICommandService, ITelemetryService, IDialogService, IContextKeyService]
  .forEach((service, index) => (service as (target: unknown, key: unknown, index: number) => void)(NativeCodeCommandsQuickAccessProvider, undefined, index + 1));
