export interface BrowserInputClassification {
  url: string;
  kind: "url" | "search";
}

interface ParsedAuthority {
  hostname: string;
  hasPort: boolean;
}

function parseStrictIpv4Octets(hostname: string): [number, number, number, number] | null {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(hostname)) return null;
  const parts = hostname.split(".").map(Number);
  if (parts.length !== 4 || parts.some((num) => !Number.isInteger(num) || num < 0 || num > 255)) {
    return null;
  }
  return parts as [number, number, number, number];
}

function isValidIpv4(hostname: string): boolean {
  return parseStrictIpv4Octets(hostname) !== null;
}

function parseIpv6Hextets(host: string): number[] | null {
  if (!host) return null;
  const compressionIndex = host.indexOf("::");
  let leftTokens: string[];
  let rightTokens: string[] | null = null;
  if (compressionIndex !== -1) {
    if (host.indexOf("::", compressionIndex + 1) !== -1) return null;
    const leftRaw = host.slice(0, compressionIndex);
    const rightRaw = host.slice(compressionIndex + 2);
    leftTokens = leftRaw ? leftRaw.split(":") : [];
    rightTokens = rightRaw ? rightRaw.split(":") : [];
  } else {
    leftTokens = host.split(":");
  }
  const parseTokens = (tokens: string[], allowIpv4Tail: boolean): number[] | null => {
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const seg = tokens[i] ?? "";
      if (!seg) return null;
      if (seg.includes(".")) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const ipv4 = parseStrictIpv4Octets(seg);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null;
        out.push(Number.parseInt(seg, 16));
      }
    }
    return out;
  };
  const left = parseTokens(leftTokens, rightTokens === null);
  if (!left) return null;
  if (rightTokens === null) return left.length === 8 ? left : null;
  const right = parseTokens(rightTokens, true);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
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
  let lower = hostname.trim();
  if (!lower) return false;
  if (lower.startsWith("[") && lower.endsWith("]")) {
    lower = lower.slice(1, -1).trim();
  }
  lower = lower.toLowerCase();
  if (!lower) return false;
  if (lower.includes(":")) {
    const h = parseIpv6Hextets(lower);
    if (!h) return false;
    if (
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0
      && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1
    ) {
      return true;
    }
    if (
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0
      && h[4] === 0 && h[5] === 0xffff
    ) {
      return ((h[6] >> 8) & 0xff) === 127;
    }
    return false;
  }
  const noTrailingDots = lower.replace(/\.+$/, "");
  // Keep 0.0.0.0 as a local dev-server URL-bar host (see BrowserPanel LOCAL_BROWSER_HOSTS).
  if (noTrailingDots === "localhost" || noTrailingDots.endsWith(".localhost") || lower === "0.0.0.0") {
    return true;
  }
  const ipv4 = parseStrictIpv4Octets(lower);
  return ipv4 ? ipv4[0] === 127 : false;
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
