export function parseGitRemoteToWebBase(remoteUrl: string): { host: string; owner: string; repo: string; baseUrl: string } | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  // SSH SCP-like syntax: git@github.com:owner/repo.git
  const scpMatch = /^(?:[^@]+@)?([^:\/]+):([^\/]+)\/(.+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scpMatch) {
    const [, host, owner, repo] = scpMatch;
    return { host, owner, repo, baseUrl: `https://${host}/${owner}/${repo}` };
  }

  // Standard URL syntax: https://github.com/owner/repo.git or https://github.com/owner/repo/pull/12
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (segments.length < 2) return null;
    const owner = segments[0];
    const repo = segments[1].replace(/\.git$/i, "");
    return {
      host: parsed.hostname,
      owner,
      repo,
      baseUrl: `https://${parsed.hostname}/${owner}/${repo}`,
    };
  } catch {
    return null;
  }
}

export function extractOriginRemoteFromGitConfig(gitConfigText: string): string | null {
  let inOrigin = false;
  let fallbackUrl: string | null = null;
  for (const rawLine of gitConfigText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
      continue;
    }
    const urlMatch = /^url\s*=\s*(.+)$/i.exec(line);
    if (urlMatch) {
      const value = urlMatch[1].trim();
      if (inOrigin) return value;
      if (!fallbackUrl) fallbackUrl = value;
    }
  }
  return fallbackUrl;
}

export interface GitDeliveryGitHubPayload {
  branch?: string;
  repo_root?: string;
  remote_url?: string;
  repository?: string;
  pull_request?: { url?: string | null } | null;
  github?: {
    host?: string;
    branch?: string;
    remote_url?: string;
    repository?: string;
    pr_url?: string;
    pull_request?: { url?: string | null } | null;
  } | null;
}

/**
 * Resolve a repository remote/web URL strictly from structured `/api/workspace/git/delivery`
 * metadata (including remote_url, host+repository, or PR URL) without touching protected `.git/config`.
 */
export function resolveGitHubRemoteFromDelivery(delivery: GitDeliveryGitHubPayload | null | undefined): string {
  if (!delivery || typeof delivery !== "object") return "";
  const direct = (delivery.github?.remote_url || delivery.remote_url || "").trim();
  if (direct) return direct;

  const host = (delivery.github?.host || "github.com").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const repository = (delivery.github?.repository || delivery.repository || "").trim().replace(/^\/+|\/+$/g, "");
  if (host && repository && repository.includes("/")) {
    return `https://${host}/${repository}`;
  }

  const prUrl = (
    delivery.pull_request?.url
    || delivery.github?.pull_request?.url
    || delivery.github?.pr_url
    || ""
  ).trim();
  if (prUrl) {
    const parsed = parseGitRemoteToWebBase(prUrl);
    if (parsed) return parsed.baseUrl;
  }

  return "";
}

export function buildGitHubBlobUrl(options: {
  remoteUrl: string;
  branch?: string;
  relativePath: string;
  line?: number;
}): string | null {
  const parsed = parseGitRemoteToWebBase(options.remoteUrl);
  if (!parsed) return null;
  const branch = (options.branch || "main").trim() || "main";
  const cleanRel = options.relativePath.replace(/^\/+/, "").replaceAll("\\", "/");
  if (!cleanRel) return null;
  const encodedPath = cleanRel.split("/").map(encodeURIComponent).join("/");
  const lineHash = options.line && options.line > 0 ? `#L${options.line}` : "";
  return `${parsed.baseUrl}/blob/${encodeURIComponent(branch)}/${encodedPath}${lineHash}`;
}
