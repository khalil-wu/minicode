import { useAppStore } from "../stores";
import type { CSSProperties } from "react";
import { guessEditorLanguage } from "../panels/editor-languages";
import setiTheme from "./vscode-seti/vs-seti-icon-theme.json";
import "./native-code-file-icons.css";

type Associations = { file?: string; fileNames?: Record<string, string>; fileExtensions?: Record<string, string>; languageIds?: Record<string, string> };
const theme = setiTheme as Associations & { light: Associations; iconDefinitions: Record<string, { fontCharacter: string; fontColor?: string }> };

/** VS Code's Seti theme uses filename, compound extension, language, then file. */
export function nativeCodeFileIconDefinition(name: string, light: boolean) {
  const fileName = name.replaceAll("\\", "/").split("/").pop()!.toLowerCase();
  const language = guessEditorLanguage(name);
  const associations = light ? { ...theme, ...theme.light,
    fileNames: { ...theme.fileNames, ...theme.light.fileNames },
    fileExtensions: { ...theme.fileExtensions, ...theme.light.fileExtensions },
    languageIds: { ...theme.languageIds, ...theme.light.languageIds } } : theme;
  let id = associations.fileNames?.[fileName];
  const parts = fileName.split(".");
  for (let index = 1; !id && index < parts.length; index++) id = associations.fileExtensions?.[parts.slice(index).join(".")];
  id ??= associations.languageIds?.[language] ?? associations.file!;
  const definition = theme.iconDefinitions[id];
  return { id, color: definition.fontColor, character: String.fromCodePoint(parseInt(definition.fontCharacter.replace(/^\\+/, ""), 16)) };
}

export function NativeCodeFileIcon({ name, size = 16, className = "" }: { name: string; size?: number; className?: string }) {
  const light = useAppStore(state => state.resolvedTheme === "light");
  const icon = nativeCodeFileIconDefinition(name, light);
  return <span className={`mc-file-icon mc-code-file-icon ${className}`} data-code-icon={icon.id} aria-hidden="true"
    style={{ color: icon.color, width: size, fontSize: size * 19.5 / 16, "--mc-code-file-icon-character": JSON.stringify(icon.character) } as CSSProperties} />;
}
