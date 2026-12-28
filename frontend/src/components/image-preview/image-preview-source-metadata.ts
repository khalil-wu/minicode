export interface SourceImageMetadata {
  transparentBackground: boolean;
}

/** Preserve the native image descriptor without inferring transparency from a file. */
export function normalizeSourceImageMetadata(value: unknown): SourceImageMetadata | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const transparentBackground = (value as Record<string, unknown>).transparentBackground;
  return typeof transparentBackground === "boolean" ? { transparentBackground } : undefined;
}
