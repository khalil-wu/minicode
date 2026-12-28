import {
  artifactRawResourceUrlWithToken,
  attachmentRawResourceUrlWithToken,
  workspaceRawResourceUrlWithToken,
} from "../protocol/api";
import { conversationBrowserRawUrl } from "../protocol/conversation-browser";
import { safeURL } from "./safe-parse";

function currentUrlBase(): string {
  if (typeof window !== "undefined" && /^https?:/i.test(window.location?.origin || "")) {
    return window.location.origin;
  }
  return "http://127.0.0.1";
}

/** Sources whose bytes are protected by the session/conversation owner scope. */
export type ScopedArtifactSource = "artifact" | "attachment";

export interface ArtifactResourceInput {
  artifactId?: string;
  conversationId?: string;
  sessionId?: string;
  source?: ScopedArtifactSource | "workspace" | "browser" | "local" | "skill";
  originalUrl?: string;
  isConnected: boolean;
}

const INLINE_IMAGE_URL = /^(?:data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+|blob:)/i;

/** A persisted artifact reference contains only its id, never a path or credentials. */
export const artifactIdFromReference = (url: string): string | null =>
  /^artifact:\/\/([a-zA-Z0-9][a-zA-Z0-9_-]*)$/.exec(url)?.[1] ?? null;

export const normalizeArtifactMediaType = (value?: unknown): string =>
  String(value || "").split(";", 1)[0].trim().toLowerCase();

export const isDisplayableImageMediaType = (value?: unknown): boolean => {
  const mediaType = normalizeArtifactMediaType(value);
  return mediaType.startsWith("image/");
};

/**
 * Browser screenshots and generated images are represented either by a
 * trusted inline bitmap while it is live, or by an owner-scoped raw endpoint
 * once persisted. SVG files use the same raw image endpoint or a local Blob;
 * arbitrary inline SVG data URLs are not accepted by this helper.
 */
export const inlineImageResourceUrl = (value?: unknown): string => {
  const url = String(value || "").trim();
  return INLINE_IMAGE_URL.test(url) ? url : "";
};

export const isInlineImageResourceUrl = (value?: unknown): boolean =>
  Boolean(inlineImageResourceUrl(value));

/**
 * Build the canonical URL for preview bytes. Persisted artifacts never
 * reuse a supplied URL: a reconnect must rebuild the signed owner-scoped URL
 * from the current transport session instead of retaining a stale credential.
 */
export const artifactResourceUrl = ({
  artifactId,
  conversationId,
  sessionId,
  source,
  originalUrl,
  isConnected,
}: ArtifactResourceInput): string => {
  const inlineUrl = inlineImageResourceUrl(originalUrl);
  if (inlineUrl) return inlineUrl;
  const session = String(sessionId || "").trim();
  if (source === "workspace") {
    const rawOriginal = String(originalUrl || "").trim();
    const resource = rawOriginal ? safeURL(rawOriginal, currentUrlBase()) : null;
    if (!resource) return "";
    const path = resource.searchParams.get("path")?.trim() || "";
    const workspaceRoot = resource.searchParams.get("workspace_root")?.trim() || "";
    if (!path || !workspaceRoot) return "";
    const owner = resource.searchParams.get("conversation_id")?.trim() || "";
    if (owner && (!isConnected || !session)) return "";
    return workspaceRawResourceUrlWithToken(
      path,
      workspaceRoot,
      undefined,
      owner
        ? {
            session_id: session,
            conversation_id: owner,
            environment_id: resource.searchParams.get("environment_id")?.trim() || undefined,
          }
        : undefined,
    );
  }
  if (source === "browser") {
    if (!isConnected || !session) return "";
    const rawOriginal = String(originalUrl || "").trim();
    const resource = rawOriginal ? safeURL(rawOriginal, currentUrlBase()) : null;
    if (!resource) return "";
    const browserConversationId = resource.searchParams.get("conversation_id")?.trim() || "";
    const executionCwd = resource.searchParams.get("execution_cwd")?.trim() || "";
    const path = resource.searchParams.get("path")?.trim() || "";
    if (!browserConversationId || !executionCwd || !path) return "";
    try {
      return conversationBrowserRawUrl(
        {
          conversationId: browserConversationId,
          executionCwd,
          environmentId: resource.searchParams.get("environment_id")?.trim() || undefined,
          browserRoot: resource.searchParams.get("browser_root")?.trim() || undefined,
          sessionId: session,
        },
        path,
      );
    } catch {
      return "";
    }
  }

  const id = String(artifactId || "").trim();
  const owner = String(conversationId || "").trim();
  if (source === "artifact") {
    return isConnected && id && owner && session
      ? artifactRawResourceUrlWithToken(id, session, owner)
      : "";
  }
  if (source === "attachment") {
    return isConnected && id && owner && session
      ? attachmentRawResourceUrlWithToken(id, session, owner)
      : "";
  }
  return String(originalUrl || "").trim();
};

/** Add a cache-busting nonce without changing inline URLs or their payload. */
export const withPreviewCacheBust = (url: string, attempt: number): string => {
  const normalized = String(url || "").trim();
  const retry = Math.max(0, Math.floor(Number(attempt) || 0));
  if (!normalized || retry === 0 || isInlineImageResourceUrl(normalized)) return normalized;

  const hashIndex = normalized.indexOf("#");
  const base = hashIndex >= 0 ? normalized.slice(0, hashIndex) : normalized;
  const hash = hashIndex >= 0 ? normalized.slice(hashIndex) : "";
  return `${base}${base.includes("?") ? "&" : "?"}preview_retry=${retry}${hash}`;
};
