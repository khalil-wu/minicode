"use strict";

const path = require("node:path");

function parseSafeHttpUrl(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  try {
    const parsed = new URL(text);
    const protocol = parsed.protocol.toLowerCase();
    return protocol === "http:" || protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function normalizeDeepLinkTarget(target, { allowedHosts = null } = {}) {
  if (!target) return null;

  if (typeof target === "object") {
    if (target.kind === "conversation") {
      const conversationId = String(target.conversationId || "").trim();
      if (!conversationId) return null;
      return {
        kind: "conversation",
        conversationId,
        ...(target.hostId ? { hostId: String(target.hostId).trim() } : {}),
        ...(target.browserUrl && parseSafeHttpUrl(target.browserUrl) ? { browserUrl: parseSafeHttpUrl(target.browserUrl) } : {}),
        ...(target.prompt ? { prompt: String(target.prompt) } : {}),
      };
    }
    if (target.kind === "file") {
      const rawPath = typeof target.path === "string" ? target.path.trim() : "";
      if (!rawPath) return null;
      if (target.isRemote) {
        const isAbs = rawPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawPath);
        return isAbs ? { kind: "file", path: rawPath, isRemote: true } : null;
      }
      return path.isAbsolute(rawPath) ? { kind: "file", path: path.resolve(rawPath) } : null;
    }
    if (target.kind === "browser") {
      const href = parseSafeHttpUrl(target.url);
      return href ? { kind: "browser", url: href, ...(target.viewId ? { viewId: String(target.viewId) } : {}) } : null;
    }
    if (
      ["new_thread", "settings", "plugins", "skills", "automations", "review", "launch", "pets"].includes(target.kind)
    ) {
      return { ...target };
    }
  }

  const urlStr = String(target);
  const configuredDeepLinkHosts = allowedHosts instanceof Set
    ? allowedHosts
    : new Set(
      String(process.env.MINICODE_DEEP_LINK_ALLOWED_HOSTS || "")
        .split(",")
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean),
    );

  let parsed;
  try {
    parsed = new URL(urlStr);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "minicode:" && protocol !== "https:") {
      return null;
    }
    if (protocol === "https:" && !configuredDeepLinkHosts.has(parsed.hostname.toLowerCase())) {
      return null;
    }
  } catch {
    return null;
  }

  if (parsed.protocol.toLowerCase() === "minicode:") {
    const host = parsed.hostname.toLowerCase();
    const segments = parsed.pathname.split("/").filter(Boolean).map((seg) => {
      try { return decodeURIComponent(seg); } catch { return seg; }
    });
    const route = [host, ...segments].filter(Boolean);
    const sp = parsed.searchParams;

    if (host === "file") {
      const filePath = String(sp.get("path") || "").trim();
      return filePath && path.isAbsolute(filePath) ? { kind: "file", path: path.resolve(filePath) } : null;
    }
    if (host === "browser") {
      const href = parseSafeHttpUrl(sp.get("url") || "");
      return href ? { kind: "browser", url: href } : null;
    }
    if (host === "launch") {
      return { kind: "launch" };
    }
    if (host === "new" || (host === "threads" && segments[0]?.toLowerCase() === "new")) {
      const browserUrl = parseSafeHttpUrl(sp.get("browserUrl") || "");
      const originUrl = parseSafeHttpUrl(sp.get("originUrl") || "");
      return {
        kind: "new_thread",
        ...(sp.get("prompt") ? { prompt: sp.get("prompt") } : {}),
        ...(sp.get("path") ? { path: sp.get("path") } : {}),
        ...(sp.get("mode") ? { mode: sp.get("mode") } : {}),
        ...(sp.get("projectId") ? { projectId: sp.get("projectId") } : {}),
        ...(browserUrl ? { browserUrl } : {}),
        ...(originUrl ? { originUrl } : {}),
      };
    }
    if (host === "threads" && segments[0]) {
      const browserUrl = parseSafeHttpUrl(sp.get("browserUrl") || "");
      return {
        kind: "conversation",
        conversationId: segments[0],
        ...(sp.get("hostId") ? { hostId: sp.get("hostId") } : {}),
        ...(browserUrl ? { browserUrl } : {}),
        ...(sp.get("prompt") ? { prompt: sp.get("prompt") } : {}),
      };
    }
    if (host === "settings") {
      const section = segments[0] || "general";
      const subpath = segments.slice(1).join("/");
      const params = {};
      for (const [k, v] of sp.entries()) params[k] = v;
      return {
        kind: "settings",
        section,
        ...(subpath ? { subpath } : {}),
        ...(Object.keys(params).length ? { params } : {}),
        ...(parsed.hash ? { hash: parsed.hash.replace(/^#/, "") } : {}),
      };
    }
    if (host === "plugins") {
      const isInstall = segments[0]?.toLowerCase() === "install";
      const pluginId = isInstall ? (segments[1] || "") : (segments[0] || "");
      return {
        kind: "plugins",
        action: isInstall ? "install" : "open",
        ...(pluginId ? { pluginId } : {}),
        ...(sp.get("hostId") ? { hostId: sp.get("hostId") } : {}),
        ...(sp.get("marketplace") ? { marketplace: sp.get("marketplace") } : {}),
        ...(sp.get("marketplacePath") ? { marketplacePath: sp.get("marketplacePath") } : {}),
        ...(sp.get("mode") ? { mode: sp.get("mode") } : {}),
      };
    }
    if (host === "skills") {
      return {
        kind: "skills",
        ...(sp.get("category") ? { category: sp.get("category") } : {}),
      };
    }
    if (host === "automations") {
      return {
        kind: "automations",
        ...(segments[0] ? { automationId: segments[0] } : {}),
        ...(sp.get("automationSource") ? { automationSource: sp.get("automationSource") } : {}),
        ...(sp.get("edit") === "true" ? { edit: true } : {}),
      };
    }
    if (host === "review" || host === "code-review") {
      const prUrl = parseSafeHttpUrl(sp.get("pullRequest") || sp.get("pr") || "");
      const lineNum = sp.get("line") ? Number.parseInt(sp.get("line"), 10) : NaN;
      const side = sp.get("side") === "left" || sp.get("side") === "right" ? sp.get("side") : undefined;
      return {
        kind: "review",
        ...(prUrl ? { pullRequest: prUrl } : {}),
        ...(sp.get("path") ? { path: sp.get("path") } : {}),
        ...(Number.isInteger(lineNum) && lineNum > 0 ? { line: lineNum } : {}),
        ...(side ? { side } : {}),
      };
    }
    if (host === "pets") {
      const params = {};
      for (const [k, v] of sp.entries()) params[k] = v;
      return {
        kind: "pets",
        action: segments[0] || "open",
        ...(Object.keys(params).length ? { params } : {}),
      };
    }

    const conversationIndex = route.findIndex((part) => part === "conversation" || part === "task");
    const conversationId = sp.get("conversation_id") || sp.get("task_id") ||
      (conversationIndex >= 0 ? route[conversationIndex + 1] : "");
    if (conversationId) return { kind: "conversation", conversationId };
  }

  return { kind: "url", url: urlStr };
}

module.exports = { normalizeDeepLinkTarget, parseSafeHttpUrl };
