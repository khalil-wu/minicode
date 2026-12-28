import { HTMLWorker } from "monaco-editor/languages/features/html/htmlWorker.js";

const OPAQUE_OR_NON_HIERARCHICAL_PROTOCOLS = new Set(["about:", "data:", "javascript:", "mailto:", "tel:", "blob:"]);

function ensureTrailingSlash(uri: string): string {
  return uri.endsWith("/") ? uri : `${uri}/`;
}

/**
 * Safely resolve an HTML document link reference against `base`, matching VS Code's
 * `DocumentContext.resolveReference(ref, base): string | undefined` contract:
 * - Malformed template URLs (e.g. `http://{{host}}/`, `http://[`, relative links under `about:blank`)
 *   return `undefined` instead of throwing and aborting link discovery for the whole document.
 * - Root-relative paths (`/assets/app.js`) in workspace `file:` documents resolve against the
 *   workspace root URI (or current document directory fallback) rather than the OS filesystem root.
 */
export function resolveWorkspaceHtmlReference(
  reference: string,
  base: string,
  workspaceRootUri?: string,
): string | undefined {
  const trimmedRef = reference.trim();
  const trimmedBase = base.trim();
  if (!trimmedRef || !trimmedBase) return undefined;

  let baseUrl: URL;
  try {
    baseUrl = new URL(trimmedBase);
  } catch {
    return undefined;
  }
  // Reject template placeholders in base hostname (e.g. `http://{{host}}/`) that
  // some WHATWG URL implementations accept verbatim without throwing.
  if (/[{}]/.test(baseUrl.hostname) || /[{}]/.test(trimmedBase)) {
    return undefined;
  }

  const isRootRelative = trimmedRef.startsWith("/") && !trimmedRef.startsWith("//");
  if (isRootRelative && baseUrl.protocol === "file:") {
    const relativeTarget = trimmedRef.slice(1);
    if (workspaceRootUri && workspaceRootUri.trim()) {
      try {
        const rootUrl = new URL(ensureTrailingSlash(workspaceRootUri.trim()));
        if (rootUrl.protocol === "file:") {
          return new URL(relativeTarget, rootUrl).href;
        }
      } catch {
        // Fall through to document directory fallback if workspaceRootUri is malformed.
      }
    }
    try {
      const documentDir = new URL(".", baseUrl);
      return new URL(relativeTarget, documentDir).href;
    } catch {
      return undefined;
    }
  }

  if (OPAQUE_OR_NON_HIERARCHICAL_PROTOCOLS.has(baseUrl.protocol)) {
    // Only absolute URLs with an explicit scheme are resolvable against opaque bases.
    try {
      return new URL(trimmedRef).href;
    } catch {
      return undefined;
    }
  }

  try {
    return new URL(trimmedRef, baseUrl).href;
  } catch {
    return undefined;
  }
}

/** Supply the document context omitted by Monaco 0.56's HTML worker. */
export class WorkspaceHTMLWorker extends HTMLWorker {
  private readonly workspaceRootUri?: string;

  constructor(context: unknown, createData: unknown) {
    super(context, createData);
    const settings = (createData as { languageSettings?: { workspaceRootUri?: unknown } } | null)?.languageSettings;
    this.workspaceRootUri = typeof settings?.workspaceRootUri === "string" ? settings.workspaceRootUri : undefined;
  }

  async findDocumentLinks(uri: string) {
    const document = this._getTextDocument(uri);
    if (!document) return [];
    // Resolve before the link adapter converts a relative URL to a file URI.
    // The native scanner also uses this context to resolve <base href>.
    return this._languageService.findDocumentLinks(document, {
      resolveReference: (reference: string, base: string) =>
        resolveWorkspaceHtmlReference(reference, base, this.workspaceRootUri),
    });
  }
}
