import { useSyncExternalStore } from "react";

export interface ComposerPromptInput {
  input: HTMLElement;
  workspaceRoot: string;
  isPrimaryComposer: boolean;
  isInputActive(): boolean;
  appendPromptText(text: string): void;
  insertTextAtCursor?(text: string): boolean;
}

const inputs = new Map<HTMLElement, ComposerPromptInput>();
const listeners = new Set<() => void>();
let rememberedInput: HTMLElement | null = null;

const available = (owner: ComposerPromptInput) => owner.input.isConnected
  && owner.input.closest("[inert]") === null && owner.isInputActive();

export function getActiveComposerPromptInput(): ComposerPromptInput | null {
  const remembered = rememberedInput && inputs.get(rememberedInput);
  if (remembered && available(remembered)) return remembered;
  rememberedInput = null;
  const current = [...inputs.values()].filter(available);
  return current.find(owner => owner.isPrimaryComposer) ?? current[0] ?? null;
}

export function notifyComposerPromptInputActivity() {
  for (const listener of listeners) listener();
}

export function registerComposerPromptInput(owner: ComposerPromptInput): () => void {
  const { input } = owner;
  const remember = () => { rememberedInput = input; notifyComposerPromptInputActivity(); };
  inputs.set(input, owner);
  input.addEventListener("focus", remember);
  if (document.activeElement === input) rememberedInput = input;
  notifyComposerPromptInputActivity();
  return () => {
    inputs.delete(input);
    input.removeEventListener("focus", remember);
    if (rememberedInput === input) rememberedInput = null;
    notifyComposerPromptInputActivity();
  };
}

export function appendPromptTextToActiveComposer(text: string): boolean {
  const owner = getActiveComposerPromptInput();
  if (!owner) return false;
  owner.appendPromptText(text);
  return true;
}

export function insertTextAtActiveComposerCursor(text: string, options?: { primaryOnly?: boolean }): boolean {
  const owner = getActiveComposerPromptInput();
  if (!owner) return false;
  if (options?.primaryOnly && !owner.isPrimaryComposer) return false;
  if (typeof owner.insertTextAtCursor === "function") {
    return owner.insertTextAtCursor(text);
  }
  return false;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const useActiveComposerPromptInput = () => useSyncExternalStore(subscribe, getActiveComposerPromptInput);
