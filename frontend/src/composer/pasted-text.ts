export const MAX_EDITABLE_PASTE_CHARS = 20_000;

export const PASTED_TEXT_INPUT_SOURCE = "pasted_text" as const;

export const MINICODE_THREAD_DRAG_MIME = "application/x-minicode-thread";
export const MINICODE_WORKSPACE_FILE_DRAG_MIME = "application/x-minicode-workspace-file";

export type ComposerDragKind = "files" | "reference" | "thread";

export interface DraggedThreadPayload {
  threadId: string;
  title?: string;
  hostId?: string;
  workspaceRoot?: string;
}

export interface DraggedWorkspaceFilePayload {
  path: string;
  name?: string;
  kind?: "file" | "folder";
}

interface PastedTextMetadata {
  inputSource: typeof PASTED_TEXT_INPUT_SOURCE;
  charCount: number;
  text: string;
}

const pastedTextMetadata = new WeakMap<File, PastedTextMetadata>();
const pendingPastedRestores = new Map<string, { controller: AbortController; ownerKey: string }>();
let pastedTextCounter = 0;

export const beginPastedTextRestore = (attachmentId: string, ownerKey: string): AbortController | null => {
  if (!attachmentId || pendingPastedRestores.has(attachmentId)) return null;
  const controller = new AbortController();
  pendingPastedRestores.set(attachmentId, { controller, ownerKey });
  return controller;
};

export const finishPastedTextRestore = (attachmentId: string, controller: AbortController): void => {
  const active = pendingPastedRestores.get(attachmentId);
  if (active?.controller === controller) {
    pendingPastedRestores.delete(attachmentId);
  }
};

export const cancelPastedTextRestore = (attachmentId: string): void => {
  const active = pendingPastedRestores.get(attachmentId);
  if (!active) return;
  pendingPastedRestores.delete(attachmentId);
  active.controller.abort();
};

export const cancelPastedTextRestoresForOwner = (ownerKey: string): void => {
  for (const [id, entry] of pendingPastedRestores) {
    if (entry.ownerKey === ownerKey) {
      pendingPastedRestores.delete(id);
      entry.controller.abort();
    }
  }
};

export const isPastedTextRestoreCancelled = (attachmentId: string, controller: AbortController): boolean =>
  controller.signal.aborted || pendingPastedRestores.get(attachmentId)?.controller !== controller;

export const shouldAttachPastedText = (
  currentValue: string,
  pastedText: string,
  selectionStart: number,
  selectionEnd: number,
): boolean => {
  if (!pastedText) return false;
  const replacedLength = selectionEnd - selectionStart;
  return currentValue.length - replacedLength + pastedText.length > MAX_EDITABLE_PASTE_CHARS;
};

export const buildPastedTextFile = (text: string): File => {
  pastedTextCounter += 1;
  const file = new File([text], `pasted-${pastedTextCounter}.txt`, { type: "text/plain" });
  pastedTextMetadata.set(file, {
    inputSource: PASTED_TEXT_INPUT_SOURCE,
    charCount: text.length,
    text,
  });
  return file;
};

export const getPastedTextMetadata = (file: File): PastedTextMetadata | undefined =>
  pastedTextMetadata.get(file);

export const isPastedTextAttachment = (attachment: { inputSource?: string; name?: string; type?: string }): boolean =>
  attachment.inputSource === PASTED_TEXT_INPUT_SOURCE
  || Boolean(attachment.name && /^pasted-\d+\.txt$/i.test(attachment.name) && (!attachment.type || attachment.type.startsWith("text/")));

export const readPastedTextContent = async (
  attachment: { localFile?: File; dataUrl?: string },
  options?: { signal?: AbortSignal },
): Promise<string | null> => {
  if (options?.signal?.aborted) return null;
  if (attachment.localFile) {
    const cached = pastedTextMetadata.get(attachment.localFile)?.text;
    if (typeof cached === "string") return options?.signal?.aborted ? null : cached;
    if (typeof attachment.localFile.text === "function") {
      try {
        const text = await attachment.localFile.text();
        return options?.signal?.aborted ? null : text;
      } catch {
        if (options?.signal?.aborted) return null;
        // fall through to FileReader fallback
      }
    }
    if (typeof FileReader !== "undefined") {
      return await new Promise<string | null>((resolve) => {
        if (options?.signal?.aborted) {
          resolve(null);
          return;
        }
        const reader = new FileReader();
        const onAbort = () => {
          try { reader.abort(); } catch { /* ignore */ }
          resolve(null);
        };
        const cleanup = () => {
          options?.signal?.removeEventListener("abort", onAbort);
        };
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        reader.onload = () => {
          cleanup();
          resolve(options?.signal?.aborted ? null : (typeof reader.result === "string" ? reader.result : null));
        };
        reader.onerror = () => {
          cleanup();
          resolve(null);
        };
        reader.onabort = () => {
          cleanup();
          resolve(null);
        };
        reader.readAsText(attachment.localFile!);
      });
    }
  }
  return null;
};

export const detectComposerDragKind = (dataTransfer: Pick<DataTransfer, "types"> | null | undefined): ComposerDragKind | null => {
  if (!dataTransfer?.types) return null;
  const types = Array.from(dataTransfer.types);
  if (types.includes(MINICODE_THREAD_DRAG_MIME)) return "thread";
  if (types.includes(MINICODE_WORKSPACE_FILE_DRAG_MIME)) return "reference";
  if (types.includes("Files")) return "files";
  return null;
};

// YaGx.Wl / z3 require a complete, same-host selection. Keep accepting the
// single reference provided by native drags from earlier MiniCode windows.
export const parseDraggedThreadPayload = (dataTransfer: Pick<DataTransfer, "getData">, hostId: string): DraggedThreadPayload[] => {
  try {
    const raw = dataTransfer.getData(MINICODE_THREAD_DRAG_MIME);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const batch = parsed?.kind === "thread";
    const entries = batch ? parsed.threads : [parsed];
    if (!Array.isArray(entries)) return [];
    const payload: DraggedThreadPayload[] = [];
    for (const entry of entries) {
      if (typeof entry?.threadId !== "string" || !entry.threadId.trim()) return [];
      const host = typeof entry.hostId === "string" ? entry.hostId.trim() : undefined;
      if (batch && host !== hostId) return [];
      payload.push({
        threadId: entry.threadId.trim(),
        title: typeof entry.title === "string" ? entry.title.trim() : undefined,
        hostId: host || hostId,
        workspaceRoot: typeof entry.workspaceRoot === "string" ? entry.workspaceRoot : undefined,
      });
    }
    return payload;
  } catch {
    return [];
  }
};

export const parseDraggedWorkspaceFilePayload = (dataTransfer: Pick<DataTransfer, "getData">): DraggedWorkspaceFilePayload[] => {
  try {
    const raw = dataTransfer.getData(MINICODE_WORKSPACE_FILE_DRAG_MIME);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<DraggedWorkspaceFilePayload> | Partial<DraggedWorkspaceFilePayload>[];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.flatMap((entry) => {
      if (!entry || typeof entry.path !== "string" || !entry.path.trim()) return [];
      const path = entry.path.trim();
      const name = typeof entry.name === "string" && entry.name.trim()
        ? entry.name.trim()
        : path.replaceAll("\\", "/").split("/").filter(Boolean).pop() || path;
      return [{ path, name, kind: entry.kind === "folder" ? "folder" : "file" }];
    });
  } catch {
    return [];
  }
};
