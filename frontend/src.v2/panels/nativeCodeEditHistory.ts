/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * VS Code's MenubarEditMenu invokes the registered undo/redo MultiCommand
 * (installed workbench.desktop.main.js 394413). The shipped Monaco command
 * resolves ICodeEditorService and the focused model in coreCommands.js.
 */
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { ICommandService } from "monaco-editor/platform/commands/common/commands.js";

export function runNativeCodeEditHistory(direction: "undo" | "redo", focused: Element) {
  if (document.activeElement !== focused || !focused.isConnected) return;
  return StandaloneServices.get<{ executeCommand(id: string): Promise<unknown> }>(ICommandService).executeCommand(direction);
}
