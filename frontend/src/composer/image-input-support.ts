import type { AgentProviderCapabilities } from "../protocol/capabilities";

export interface ImageInputSupportContext {
  providerCapabilities?: AgentProviderCapabilities | null;
  availableModelOptions?: Array<{ model: string; vision?: boolean | null }>;
}

/**
 * Codex gates image inputs on model input modalities rather than a model-name
 * pattern. The catalog exposes `vision` per model; existing catalogs without
 * the field fall back to the active provider capability and finally treat the
 * model as capable (the backend still validates declared text-only models).
 */
export function modelSupportsImageInputs(modelId: string, context: ImageInputSupportContext): boolean {
  const id = String(modelId || "").trim();
  if (!id) return true;
  const option = context.availableModelOptions?.find(item => item.model === id);
  if (option && typeof option.vision === "boolean") return option.vision;
  const capabilities = context.providerCapabilities;
  if (capabilities && String(capabilities.model || "") === id && typeof capabilities.vision === "boolean") {
    return capabilities.vision;
  }
  return true;
}

export function isImageComposerAttachment(attachment: { type?: string; attachment?: { kind?: string; media_type?: string } | null }): boolean {
  if (String(attachment.type || "").startsWith("image/")) return true;
  const payload = attachment.attachment;
  if (!payload) return false;
  return payload.kind === "image" || String(payload.media_type || "").startsWith("image/");
}
