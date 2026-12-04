#!/usr/bin/env node
/**
 * MiniCode Artifact Template Picker MCP Server (stdio JSON-RPC 2.0)
 * 1:1 aligned with Codex `Resources/artifact-template-picker/server.mjs`:
 * - Scans enabled `artifact-template-*` skill directories under configured roots
 * - Enforces hard caps: MAX_TEMPLATES = 100, MAX_TOTAL_DESCRIPTION_BYTES = 24 KiB
 * - Enforces realpath containment to prevent symlink / directory traversal escapes
 * - Exposes `list_artifact_templates` and `choose_artifact_template`
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const SERVER_NAME = "minicode_artifact_template_picker";
export const SERVER_VERSION = "1.0.0";
export const PROTOCOL_VERSION = "2024-11-05";
export const MAX_TEMPLATES = 100;
export const MAX_TOTAL_DESCRIPTION_BYTES = 24 * 1024;
export const MAX_STDIO_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_STDIO_HEADER_BYTES = 16 * 1024;
export const MAX_STDIO_BUFFER_BYTES = MAX_STDIO_FRAME_BYTES + MAX_STDIO_HEADER_BYTES;
export const SUPPORTED_ARTIFACT_TYPES = Object.freeze(["document", "presentation", "spreadsheet"]);

const ARTIFACT_TYPE_ALIASES = new Map([
  ["document", "document"],
  ["doc", "document"],
  ["docx", "document"],
  ["word", "document"],
  ["presentation", "presentation"],
  ["deck", "presentation"],
  ["slides", "presentation"],
  ["pptx", "presentation"],
  ["spreadsheet", "spreadsheet"],
  ["workbook", "spreadsheet"],
  ["sheet", "spreadsheet"],
  ["xlsx", "spreadsheet"],
]);

const EXTENSION_BY_TYPE = {
  document: ".docx",
  presentation: ".pptx",
  spreadsheet: ".xlsx",
};

function normalizeArtifactType(raw) {
  if (typeof raw !== "string") return null;
  return ARTIFACT_TYPE_ALIASES.get(raw.trim().toLowerCase()) || null;
}

function isPathInsideRoot(rootRealPath, candidateRealPath) {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function parseSimpleFrontmatter(markdown) {
  const match = String(markdown || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { meta: {}, body: String(markdown || "") };
  const meta = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const kv = rawLine.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].trim();
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[key] = val;
  }
  return { meta, body: String(markdown || "").slice(match[0].length).trim() };
}

function inferArtifactType(dirName, meta, dirEntries) {
  const explicit = normalizeArtifactType(meta.artifactType || meta.artifact_type || meta.kind || meta.type || "");
  if (explicit) return explicit;
  const lowerName = dirName.toLowerCase();
  if (lowerName.includes("spreadsheet") || lowerName.includes("xlsx") || lowerName.includes("workbook")) return "spreadsheet";
  if (lowerName.includes("presentation") || lowerName.includes("pptx") || lowerName.includes("slides") || lowerName.includes("deck")) return "presentation";
  if (lowerName.includes("document") || lowerName.includes("docx") || lowerName.includes("report")) return "document";
  for (const entry of dirEntries) {
    const ext = path.extname(entry.name).toLowerCase();
    if (ext === ".xlsx") return "spreadsheet";
    if (ext === ".pptx") return "presentation";
    if (ext === ".docx") return "document";
  }
  return "document";
}

function truncateUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(String(text || ""), "utf8");
  if (buf.length <= maxBytes) return { text: String(text || ""), bytes: buf.length, truncated: false };
  const sliced = buf.subarray(0, Math.max(0, maxBytes)).toString("utf8").replace(/\uFFFD+$/, "");
  return { text: sliced, bytes: Buffer.byteLength(sliced, "utf8"), truncated: true };
}

export function resolveDefaultTemplateRoots(env = process.env, argv = process.argv.slice(2)) {
  const roots = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      roots.push(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--roots" && argv[i + 1]) {
      roots.push(...argv[i + 1].split(path.delimiter).filter(Boolean));
      i += 1;
    }
  }
  if (typeof env.MINICODE_ARTIFACT_TEMPLATES_DIRS === "string" && env.MINICODE_ARTIFACT_TEMPLATES_DIRS.trim()) {
    roots.push(...env.MINICODE_ARTIFACT_TEMPLATES_DIRS.split(path.delimiter).map((s) => s.trim()).filter(Boolean));
  }
  if (roots.length === 0) {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(scriptDir, "..");
    roots.push(
      path.join(repoRoot, "bundled-skills"),
      path.join(repoRoot, "skills"),
      path.join(env.MINICODE_CONFIG_DIR || path.join(os.homedir(), ".minicode"), "skills"),
    );
  }
  return [...new Set(roots.map((r) => path.resolve(r)))];
}

export function discoverArtifactTemplates({
  roots = resolveDefaultTemplateRoots(),
  maxTemplates = MAX_TEMPLATES,
  maxTotalDescriptionBytes = MAX_TOTAL_DESCRIPTION_BYTES,
} = {}) {
  const effectiveMaxTemplates = Math.max(1, Math.min(MAX_TEMPLATES, Math.floor(Number(maxTemplates) || MAX_TEMPLATES)));
  const effectiveMaxDescBytes = Math.max(256, Math.min(MAX_TOTAL_DESCRIPTION_BYTES, Math.floor(Number(maxTotalDescriptionBytes) || MAX_TOTAL_DESCRIPTION_BYTES)));

  const templates = [];
  const seenIds = new Set();
  let totalDescriptionBytes = 0;
  let truncatedByCount = false;
  let truncatedByBudget = false;

  for (const rawRoot of roots) {
    if (templates.length >= effectiveMaxTemplates) {
      truncatedByCount = true;
      break;
    }
    if (!rawRoot || !fs.existsSync(rawRoot)) continue;
    let rootReal;
    try {
      rootReal = fs.realpathSync(rawRoot);
      if (!fs.statSync(rootReal).isDirectory()) continue;
    } catch {
      continue;
    }

    let entries;
    try {
      entries = fs.readdirSync(rootReal, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (!entry.name.startsWith("artifact-template-")) continue;
      if (templates.length >= effectiveMaxTemplates) {
        truncatedByCount = true;
        break;
      }
      const candidatePath = path.join(rootReal, entry.name);
      let skillReal;
      try {
        skillReal = fs.realpathSync(candidatePath);
        if (!isPathInsideRoot(rootReal, skillReal)) continue;
        if (!fs.statSync(skillReal).isDirectory()) continue;
      } catch {
        continue;
      }
      // Respect optional `.disabled` marker file
      if (fs.existsSync(path.join(skillReal, ".disabled"))) continue;

      const templateId = entry.name;
      if (seenIds.has(templateId)) continue;

      let childEntries = [];
      try {
        childEntries = fs.readdirSync(skillReal, { withFileTypes: true });
      } catch {
        childEntries = [];
      }

      let meta = {};
      let instructionsBody = "";
      let verifiedSkillMdPath = null;
      const skillMdPath = path.join(skillReal, "SKILL.md");
      if (fs.existsSync(skillMdPath)) {
        try {
          const skillMdReal = fs.realpathSync(skillMdPath);
          if (isPathInsideRoot(skillReal, skillMdReal) && fs.statSync(skillMdReal).isFile()) {
            verifiedSkillMdPath = skillMdReal;
            const parsed = parseSimpleFrontmatter(fs.readFileSync(skillMdReal, "utf8"));
            meta = parsed.meta;
            instructionsBody = parsed.body;
          }
        } catch { /* ignore unreadable or escaping SKILL.md */ }
      }

      const templateJsonPath = path.join(skillReal, "template.json");
      if (fs.existsSync(templateJsonPath)) {
        try {
          const jsonReal = fs.realpathSync(templateJsonPath);
          if (isPathInsideRoot(skillReal, jsonReal)) {
            const parsedJson = JSON.parse(fs.readFileSync(jsonReal, "utf8"));
            if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
              meta = { ...meta, ...parsedJson };
            }
          }
        } catch { /* ignore malformed template.json */ }
      }
      if (meta.enabled === false || meta.enabled === "false") continue;

      const artifactType = inferArtifactType(entry.name, meta, childEntries);
      const displayName = typeof meta.displayName === "string" && meta.displayName.trim()
        ? meta.displayName.trim()
        : (typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : templateId);
      const rawDesc = typeof meta.description === "string" && meta.description.trim()
        ? meta.description.trim()
        : (instructionsBody.split(/\r?\n/).find((l) => l.trim()) || `Template ${displayName}`);

      const remainingBytes = Math.max(0, effectiveMaxDescBytes - totalDescriptionBytes);
      let description = "";
      if (remainingBytes > 0) {
        const fitted = truncateUtf8Bytes(rawDesc, remainingBytes);
        description = fitted.text;
        totalDescriptionBytes += fitted.bytes;
        if (fitted.truncated) truncatedByBudget = true;
      } else {
        truncatedByBudget = true;
      }

      let templateFile = null;
      const declaredRel = typeof meta.templatePath === "string" && meta.templatePath.trim() ? meta.templatePath.trim() : null;
      if (declaredRel) {
        const candidateFile = path.resolve(skillReal, declaredRel);
        try {
          if (fs.existsSync(candidateFile)) {
            const realFile = fs.realpathSync(candidateFile);
            if (isPathInsideRoot(skillReal, realFile) && fs.statSync(realFile).isFile()) {
              templateFile = realFile;
            }
          }
        } catch { /* reject escaping templatePath */ }
      } else {
        const expectedExt = EXTENSION_BY_TYPE[artifactType];
        const foundAsset = childEntries.find((c) => c.isFile() && path.extname(c.name).toLowerCase() === expectedExt);
        if (foundAsset) {
          try {
            const realFile = fs.realpathSync(path.join(skillReal, foundAsset.name));
            if (isPathInsideRoot(skillReal, realFile)) templateFile = realFile;
          } catch { /* ignore */ }
        }
      }

      seenIds.add(templateId);
      templates.push({
        id: templateId,
        name: displayName,
        artifactType,
        extension: EXTENSION_BY_TYPE[artifactType],
        description,
        skillDirectory: skillReal,
        skillMdPath: verifiedSkillMdPath,
        templateFile,
        rootDirectory: rootReal,
        instructionsPreview: truncateUtf8Bytes(instructionsBody, 2048).text,
      });
    }
  }

  return {
    templates,
    totalCount: templates.length,
    totalDescriptionBytes,
    limits: {
      maxTemplates: effectiveMaxTemplates,
      maxTotalDescriptionBytes: effectiveMaxDescBytes,
    },
    truncated: truncatedByCount || truncatedByBudget,
    truncatedByCount,
    truncatedByBudget,
  };
}

export function createTemplatePickerHandlers({ roots = resolveDefaultTemplateRoots() } = {}) {
  const tools = [
    {
      name: "list_artifact_templates",
      description: "List available local artifact templates discovered from enabled artifact-template-* skill directories.",
      inputSchema: {
        type: "object",
        properties: {
          artifactType: {
            type: "string",
            enum: ["document", "presentation", "spreadsheet"],
            description: "Optional filter by artifact type (document=docx, presentation=pptx, spreadsheet=xlsx).",
          },
          query: {
            type: "string",
            description: "Optional case-insensitive filter across template id, name, and description.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_TEMPLATES,
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "choose_artifact_template",
      description: "Select a specific artifact template by id or name and return its verified local skill directory and template metadata.",
      inputSchema: {
        type: "object",
        properties: {
          templateId: {
            type: "string",
            description: "Template directory id (e.g. artifact-template-quarterly-deck) or display name.",
          },
          artifactType: {
            type: "string",
            enum: ["document", "presentation", "spreadsheet"],
            description: "Optional artifact type assertion.",
          },
        },
        required: ["templateId"],
        additionalProperties: false,
      },
    },
  ];

  const handleRequest = (message) => {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: message?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
      };
    }
    const { id = null, method, params = {} } = message;
    if (method === "notifications/initialized") {
      return null; // Notification: no response
    }
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools } };
    }
    if (method === "tools/call") {
      const toolName = String(params?.name || "");
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      if (toolName === "list_artifact_templates") {
        const discovered = discoverArtifactTemplates({ roots });
        const typeFilter = args.artifactType ? normalizeArtifactType(args.artifactType) : null;
        if (args.artifactType && !typeFilter) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Unsupported artifactType: ${String(args.artifactType)}` }],
            },
          };
        }
        const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
        let filtered = discovered.templates;
        if (typeFilter) filtered = filtered.filter((t) => t.artifactType === typeFilter);
        if (query) {
          filtered = filtered.filter((t) =>
            t.id.toLowerCase().includes(query)
            || t.name.toLowerCase().includes(query)
            || t.description.toLowerCase().includes(query));
        }
        const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, MAX_TEMPLATES) : MAX_TEMPLATES;
        const resultPayload = {
          templates: filtered.slice(0, limit).map(({ instructionsPreview: _p, ...rest }) => rest),
          totalMatched: filtered.length,
          truncated: discovered.truncated,
          limits: discovered.limits,
        };
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(resultPayload, null, 2) }],
            structuredContent: resultPayload,
          },
        };
      }
      if (toolName === "choose_artifact_template") {
        const rawId = typeof args.templateId === "string" ? args.templateId.trim() : "";
        if (!rawId || rawId.includes("..") || rawId.includes("/") || rawId.includes("\\") || rawId.includes("\0")) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: "Invalid templateId: path traversal segments are forbidden." }],
            },
          };
        }
        const typeFilter = args.artifactType ? normalizeArtifactType(args.artifactType) : null;
        const discovered = discoverArtifactTemplates({ roots });
        const selected = discovered.templates.find(
          (t) => (t.id === rawId || t.name.toLowerCase() === rawId.toLowerCase()) && (!typeFilter || t.artifactType === typeFilter),
        );
        if (!selected) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Artifact template not found: ${rawId}` }],
            },
          };
        }
        // Re-verify realpath containment at selection time (guarded against vanished/broken paths)
        let realSkill;
        let realRoot;
        try {
          realSkill = fs.realpathSync(selected.skillDirectory);
          realRoot = fs.realpathSync(selected.rootDirectory);
        } catch {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Artifact template directory is no longer accessible: ${rawId}` }],
            },
          };
        }
        if (!isPathInsideRoot(realRoot, realSkill)) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: "Selected template escapes configured skills root." }],
            },
          };
        }
        const payload = { selected };
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method || "")}` },
    };
  };

  return { tools, handleRequest };
}

function startStdioServer() {
  const roots = resolveDefaultTemplateRoots(process.env, process.argv.slice(2));
  const { handleRequest } = createTemplatePickerHandlers({ roots });
  let buffer = Buffer.alloc(0);
  let useContentLength = false;

  const writeResponse = (response) => {
    if (!response) return;
    const body = JSON.stringify(response);
    if (useContentLength) {
      const payload = Buffer.from(body, "utf8");
      process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`);
      process.stdout.write(payload);
    } else {
      process.stdout.write(`${body}\n`);
    }
  };

  const dispatchRawJson = (text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      writeResponse(handleRequest(msg));
    } catch (error) {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${error instanceof Error ? error.message : String(error)}` },
      });
    }
  };

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_STDIO_BUFFER_BYTES) {
      buffer = Buffer.alloc(0);
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: `Request frame exceeds maximum buffer budget (${MAX_STDIO_FRAME_BYTES} bytes).` },
      });
      return;
    }
    while (buffer.length > 0) {
      // Skip leading CR/LF/whitespace between frames
      let trimStart = 0;
      while (trimStart < buffer.length && (buffer[trimStart] === 0x0d || buffer[trimStart] === 0x0a || buffer[trimStart] === 0x20 || buffer[trimStart] === 0x09)) {
        trimStart += 1;
      }
      if (trimStart > 0) {
        buffer = buffer.subarray(trimStart);
        if (buffer.length === 0) return;
      }

      // NDJSON framing when message starts with '{'
      if (buffer[0] === 0x7b) {
        const nl = buffer.indexOf(0x0a);
        if (nl === -1) return;
        if (nl > MAX_STDIO_FRAME_BYTES) {
          buffer = buffer.subarray(nl + 1);
          writeResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: `NDJSON frame exceeds maximum size (${MAX_STDIO_FRAME_BYTES} bytes).` },
          });
          continue;
        }
        const line = buffer.subarray(0, nl).toString("utf8");
        buffer = buffer.subarray(nl + 1);
        dispatchRawJson(line);
        continue;
      }

      // Standard MCP / LSP header-framed message (supports multi-header order like Content-Type before Content-Length)
      const probe = buffer.subarray(0, Math.min(buffer.length, 64)).toString("ascii");
      if (/^[A-Za-z0-9-]+\s*:/.test(probe)) {
        useContentLength = true;
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          if (buffer.length > MAX_STDIO_HEADER_BYTES) {
            buffer = Buffer.alloc(0);
            writeResponse({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "MCP frame headers exceed maximum allowed length." },
            });
          }
          return;
        }
        if (headerEnd > MAX_STDIO_HEADER_BYTES) {
          buffer = Buffer.alloc(0);
          writeResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "MCP frame headers exceed maximum allowed length." },
          });
          return;
        }
        const headerStr = buffer.subarray(0, headerEnd).toString("ascii");
        let contentLen = null;
        for (const headerLine of headerStr.split("\r\n")) {
          const match = headerLine.match(/^Content-Length\s*:\s*(\d+)\s*$/i);
          if (match) {
            contentLen = Number.parseInt(match[1], 10);
            break;
          }
        }
        if (!Number.isInteger(contentLen) || contentLen < 0 || contentLen > MAX_STDIO_FRAME_BYTES) {
          buffer = Buffer.alloc(0);
          writeResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: `Invalid or oversized Content-Length header (${String(contentLen)}).` },
          });
          return;
        }
        const frameEnd = headerEnd + 4 + contentLen;
        if (buffer.length < frameEnd) return;
        const bodyText = buffer.subarray(headerEnd + 4, frameEnd).toString("utf8");
        buffer = buffer.subarray(frameEnd);
        dispatchRawJson(bodyText);
        continue;
      }

      // Fallback line-delimited invalid input -> emit parse error instead of spinning
      const nl = buffer.indexOf(0x0a);
      if (nl === -1) return;
      const badLine = buffer.subarray(0, nl).toString("utf8");
      buffer = buffer.subarray(nl + 1);
      dispatchRawJson(badLine);
    }
  });
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  startStdioServer();
}
