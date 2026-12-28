import { translateApp, type Translate, type TranslationKey } from "../i18n";

function disabledMessageKey(reason: string): TranslationKey {
  if (reason === "global_disabled") return "代码导航已全局关闭。请在代码导航设置中重新启用。";
  if (reason === "project_disabled") return "当前项目的代码导航已关闭。请在代码导航设置中重新启用。";
  return "该语言服务已关闭。请在代码导航设置中重新启用。";
}

export class EditorLanguageDisabledError extends Error {
  constructor(readonly reason: string, readonly language: string, readonly workspaceRoot: string) {
    super(translateApp(disabledMessageKey(reason)));
    this.name = "EditorLanguageDisabledError";
  }
}

// Monaco also requests symbols in the background. Preserve the reason for
// our active outline consumer without reporting an unexpected provider error.
const disabledResults = new WeakMap<object, EditorLanguageDisabledError>();

export function attachEditorLanguageDisabled<T extends object>(result: T, error: EditorLanguageDisabledError): T {
  disabledResults.set(result, error);
  return result;
}

export function getEditorLanguageDisabled(result: unknown): EditorLanguageDisabledError | undefined {
  return result != null && typeof result === "object" ? disabledResults.get(result) : undefined;
}

export function editorLanguageDisabledMessage(error: EditorLanguageDisabledError, tr: Translate): string {
  return tr(disabledMessageKey(error.reason));
}
