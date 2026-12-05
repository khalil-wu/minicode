export interface BrowserInputClassification {
  url: string;
  kind: "url" | "search";
}

interface ParsedAuthority {
  hostname: string;
  hasPort: boolean;
}

function isValidIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const num = Number(part);
    return num >= 0 && num <= 255;
  });
}

function isValidIpv6Bracketed(hostname: string): boolean {
  if (!hostname.startsWith("[") || !hostname.endsWith("]")) return false;
  try {
    new URL(`https://${hostname}`);
    return true;
  } catch {
    return false;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower === "[::1]" || lower === "0.0.0.0") {
    return true;
  }
  return isValidIpv4(lower) && lower.startsWith("127.");
}

function isValidDomainHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false;
  const labels = hostname.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1] ?? "";
  if (!/^(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{2,59})$/i.test(tld)) return false;
  return labels.every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}

function isValidHostWithPort(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false;
  return hostname
    .split(".")
    .every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}

function extractAuthority(input: string): ParsedAuthority | null {
  const sepIndex = input.search(/[/?#]/);
  const authority = sepIndex === -1 ? input : input.slice(0, sepIndex);
  if (!authority || authority.includes("@")) return null;
  const ipv6Match = authority.match(/^(\[[^\]]+\])(?::(\d+))?$/);
  if (ipv6Match) {
    if (ipv6Match[2] !== undefined) {
      const port = Number(ipv6Match[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    return { hostname: ipv6Match[1] ?? "", hasPort: ipv6Match[2] !== undefined };
  }
  const hostPortMatch = authority.match(/^([^:]+):(\d+)$/);
  if (hostPortMatch) {
    const port = Number(hostPortMatch[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { hostname: hostPortMatch[1] ?? "", hasPort: true };
  }
  if (authority.includes(":")) return null;
  return { hostname: authority, hasPort: false };
}

function localPathToFileUrl(input: string, hasNewline: boolean): string | null {
  if (input.startsWith("//") || (input.startsWith("/") && hasNewline)) return null;
  if (/^[A-Za-z]:[\\/]/.test(input)) {
    const normalized = input.replace(/\\/g, "/");
    return `file:///${encodeURI(normalized).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
  }
  if (input.startsWith("/") && input.length > 1) {
    return `file://${encodeURI(input).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
  }
  return null;
}

/** Shared by the browser address bar and the Codex new-tab address field. */
export function classifyBrowserInput(value: string): BrowserInputClassification | null {
  const hasNewline = value.includes("\n");
  const input = value.trim();
  if (!input) return null;

  if (/^file:/i.test(input)) return { url: input, kind: "url" };
  if (/^about:/i.test(input) && !/\s/.test(input)) return { url: input, kind: "url" };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input) && !/\s/.test(input)) {
    return { url: input, kind: "url" };
  }

  const fileUrl = localPathToFileUrl(input, hasNewline);
  if (fileUrl) return { url: fileUrl, kind: "url" };

  if (!/\s/.test(input)) {
    const parsed = extractAuthority(input);
    if (parsed) {
      if (isLoopbackHost(parsed.hostname)) {
        return { url: `http://${input}`, kind: "url" };
      }
      if (parsed.hostname.startsWith("[")) {
        if (isValidIpv6Bracketed(parsed.hostname)) {
          return { url: `https://${input}`, kind: "url" };
        }
      } else if (
        isValidIpv4(parsed.hostname)
        || (parsed.hasPort && isValidHostWithPort(parsed.hostname))
        || (/^www\./i.test(parsed.hostname) && isValidDomainHostname(parsed.hostname))
        || isValidDomainHostname(parsed.hostname)
      ) {
        return { url: `https://${input}`, kind: "url" };
      }
    }
  }

  return {
    url: `https://www.google.com/search?${new URLSearchParams({ q: input }).toString()}`,
    kind: "search",
  };
}

/** Shared by the browser address bar and the Codex new-tab address field. */
export function normalizeBrowserInput(value: string): string {
  return classifyBrowserInput(value)?.url ?? "";
}

/** Parse navigation input; the desktop browser owns network approval. */
export function parseHttpUrl(value: string): URL | null {
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** fDDa permits local file URLs on the browser's manual navigation path. */
export function parseLocalFileUrl(value: string): URL | null {
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "file:" || parsed.hostname && parsed.hostname !== "localhost") return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}
