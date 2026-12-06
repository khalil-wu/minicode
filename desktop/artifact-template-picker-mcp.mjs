#!/usr/bin/env node
/**
 * MiniCode Artifact Template Picker MCP Server (stdio JSON-RPC 2.0)
 * 1:1 aligned with Codex `Resources/artifact-template-picker/server.mjs`:
 * - Scans enabled `artifact-template-*` skill directories under configured roots
 *   and optional `CODEX_ARTIFACT_TEMPLATE_SKILLS` / `MINICODE_ARTIFACT_TEMPLATE_SKILLS`
 * - Enforces hard caps: MAX_TEMPLATES = 100, MAX_OFFERED_TEMPLATES = 10,
 *   MAX_TOTAL_DESCRIPTION_BYTES = 24 KiB, PNG preview byte/pixel budgets
 * - Enforces realpath containment to prevent symlink / directory traversal escapes
 * - Exposes `list_artifact_templates` and interactive `choose_artifact_template`
 *   with user preview selection, cancel/decline, custom reference upload + save-template
 *   roundtrip via `openai/elicitation/create`, `openai/form`, MCP 2026-07-28 `input_required`,
 *   or standard MCP `elicitation/create` (never silently auto-selecting on behalf of the user).
 */

import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const SERVER_NAME = "minicode_artifact_template_picker";
export const SERVER_VERSION = "1.0.0";
export const PROTOCOL_VERSION = "2025-06-18";
export const MCP_2026_REVISION = "2026-07-28";
export const MAX_TEMPLATES = 100;
export const MAX_OFFERED_TEMPLATES = 10;
export const MAX_REQUEST_CHARS = 1_000;
export const MAX_TOTAL_DESCRIPTION_BYTES = 24 * 1024;
export const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_PREVIEW_BYTES = 32 * 1024 * 1024;
export const MAX_PREVIEW_PIXELS = 16 * 1024 * 1024;
export const MAX_TOTAL_PREVIEW_PIXELS = 32 * 1024 * 1024;
export const MAX_STDIO_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_STDIO_HEADER_BYTES = 16 * 1024;
export const MAX_STDIO_BUFFER_BYTES = MAX_STDIO_FRAME_BYTES + MAX_STDIO_HEADER_BYTES;
export const SUPPORTED_ARTIFACT_TYPES = Object.freeze(["document", "presentation", "spreadsheet"]);

const DEFAULT_FALLBACK_PREVIEW_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const DEFAULT_FALLBACK_PREVIEW_DATA_URL = `data:image/png;base64,${DEFAULT_FALLBACK_PREVIEW_PNG.toString("base64")}`;

const ARTIFACT_KINDS = new Map([
  ["document", { extension: "docx" }],
  ["presentation", { extension: "pptx" }],
  ["spreadsheet", { extension: "xlsx" }],
  ["google-docs", { family: "document", workspacePath: "document" }],
  ["google-slides", { family: "presentation", workspacePath: "presentation" }],
  ["google-sheets", { family: "spreadsheet", workspacePath: "spreadsheets" }],
]);

const ARTIFACT_TYPE_ALIASES = new Map([
  ["document", "document"],
  ["doc", "document"],
  ["docx", "document"],
  ["word", "document"],
  ["google-docs", "google-docs"],
  ["presentation", "presentation"],
  ["deck", "presentation"],
  ["slides", "presentation"],
  ["pptx", "presentation"],
  ["google-slides", "google-slides"],
  ["spreadsheet", "spreadsheet"],
  ["workbook", "spreadsheet"],
  ["sheet", "spreadsheet"],
  ["xlsx", "spreadsheet"],
  ["google-sheets", "google-sheets"],
]);

const EXTENSION_BY_TYPE = {
  document: ".docx",
  presentation: ".pptx",
  spreadsheet: ".xlsx",
};

const REQUIRED_STRING = { type: "string", minLength: 1 };

class RequestError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class InvalidParamsError extends RequestError {
  constructor(message) {
    super(-32602, message);
  }
}

function normalizeArtifactKind(raw) {
  if (typeof raw !== "string") return null;
  return ARTIFACT_TYPE_ALIASES.get(raw.trim().toLowerCase()) || null;
}

function artifactFamilyOf(kind) {
  const info = ARTIFACT_KINDS.get(kind);
  if (!info) return null;
  return info.family ?? kind;
}

function artifactExtensionOf(kind) {
  const family = artifactFamilyOf(kind);
  if (!family) return null;
  return ARTIFACT_KINDS.get(family)?.extension ?? null;
}

function isPathInsideRoot(rootRealPath, candidateRealPath) {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isStrictlyInsideRoot(rootRealPath, candidateRealPath) {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return Boolean(rel) && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..";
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

function parseOpenAiYamlInterface(yamlText) {
  const text = String(yamlText || "");
  const parseScalar = (raw) => {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
        return trimmed.slice(1, -1);
      }
      return trimmed;
    }
  };
  const displayName = parseScalar(/^ {2}display_name:\s*(.+?)\s*$/mu.exec(text)?.[1] ?? "");
  const iconLarge = parseScalar(/^ {2}icon_large:\s*(.+?)\s*$/mu.exec(text)?.[1] ?? "");
  return { displayName, iconLarge };
}

function hasCanonicalGoogleUrl(value, workspacePath) {
  try {
    const url = new URL(value);
    const id = url.pathname.split("/")[3];
    const resourceKey = url.searchParams.get("resourcekey");
    return (
      id !== "e"
      && /^[A-Za-z0-9_-]+$/u.test(id ?? "")
      && value === `https://docs.google.com/${workspacePath}/d/${id}/edit${resourceKey == null ? "" : `?resourcekey=${encodeURIComponent(resourceKey)}`}`
    );
  } catch {
    return false;
  }
}

function readTrustedTextSync(rootReal, relativePath) {
  const candidate = path.resolve(rootReal, relativePath);
  const realPath = fs.realpathSync(candidate);
  const stats = fs.statSync(realPath);
  if (!isStrictlyInsideRoot(rootReal, realPath) || !stats.isFile() || stats.size > 64 * 1024) {
    throw new Error("Invalid template metadata");
  }
  return fs.readFileSync(realPath, "utf8");
}

function readValidatedPngPreviewSync(skillReal, candidateRelPath) {
  if (typeof candidateRelPath !== "string" || !candidateRelPath.trim() || path.isAbsolute(candidateRelPath)) {
    return null;
  }
  try {
    const candidate = path.resolve(skillReal, candidateRelPath.trim());
    const previewReal = fs.realpathSync(candidate);
    if (!isStrictlyInsideRoot(skillReal, previewReal)) return null;
    if (path.extname(previewReal).toLowerCase() !== ".png") return null;
    const stats = fs.statSync(previewReal);
    if (!stats.isFile() || stats.size < 45 || stats.size > MAX_PREVIEW_BYTES) return null;
    const buf = fs.readFileSync(previewReal);
    if (
      buf.length !== stats.size
      || buf.toString("hex", 0, 8) !== "89504e470d0a1a0a"
      || buf.toString("ascii", 12, 16) !== "IHDR"
    ) {
      return null;
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const pixels = width * height;
    if (!pixels || Math.max(width, height) > 8_192 || pixels > MAX_PREVIEW_PIXELS) {
      return null;
    }
    return {
      path: previewReal,
      buffer: buf,
      bytes: buf.length,
      pixels,
      dataUrl: `data:image/png;base64,${buf.toString("base64")}`,
    };
  } catch {
    return null;
  }
}

function inferArtifactType(dirName, meta, dirEntries) {
  const explicit = normalizeArtifactKind(meta.artifactKind || meta.artifactType || meta.artifact_type || meta.kind || meta.type || "");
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

function parseCatalogEnvSkills(env = process.env) {
  const raw = env?.CODEX_ARTIFACT_TEMPLATE_SKILLS || env?.MINICODE_ARTIFACT_TEMPLATE_SKILLS || "";
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item) => item && typeof item === "object" && typeof item.skillName === "string" && item.skillName.trim(),
    );
  } catch {
    return [];
  }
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

function loadTemplateFromDirectory(skillReal, rootReal, templateId, fallbackDescription = "") {
  if (fs.existsSync(path.join(skillReal, ".disabled"))) return null;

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

  let strictManifest = null;
  const artifactManifestPath = path.join(skillReal, "artifact-template.json");
  if (fs.existsSync(artifactManifestPath)) {
    try {
      const manifestText = readTrustedTextSync(skillReal, "artifact-template.json");
      const parsed = JSON.parse(manifestText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        strictManifest = parsed;
        meta = { ...meta, ...parsed };
      }
    } catch {
      return null;
    }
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
  if (meta.enabled === false || meta.enabled === "false") return null;

  let yamlInterface = { displayName: null, iconLarge: null };
  const openAiYamlPath = path.join(skillReal, "agents", "openai.yaml");
  if (fs.existsSync(openAiYamlPath)) {
    try {
      yamlInterface = parseOpenAiYamlInterface(readTrustedTextSync(skillReal, "agents/openai.yaml"));
    } catch { /* ignore unreadable openai.yaml */ }
  }

  if (strictManifest) {
    const kindInfo = ARTIFACT_KINDS.get(strictManifest.kind);
    if (
      strictManifest.schemaVersion !== 1
      || !kindInfo
      || strictManifest.reference !== `assets/reference.${kindInfo.extension ?? "png"}`
      || (kindInfo.family && !hasCanonicalGoogleUrl(strictManifest.sourceUrl, kindInfo.workspacePath))
    ) {
      return null;
    }
  }

  const artifactKind = inferArtifactType(path.basename(skillReal), meta, childEntries);
  const family = artifactFamilyOf(artifactKind) || "document";
  const displayName = (typeof yamlInterface.displayName === "string" && yamlInterface.displayName.trim())
    || (typeof meta.displayName === "string" && meta.displayName.trim())
    || (typeof meta.name === "string" && meta.name.trim())
    || templateId;
  const rawDesc = (typeof fallbackDescription === "string" && fallbackDescription.trim())
    || (typeof meta.description === "string" && meta.description.trim())
    || instructionsBody.split(/\r?\n/).find((l) => l.trim())
    || `Template ${displayName}`;

  let templateFile = null;
  const declaredRel = (typeof strictManifest?.reference === "string" && strictManifest.reference.trim())
    || (typeof meta.templatePath === "string" && meta.templatePath.trim())
    || null;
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
    if (strictManifest && !templateFile) return null;
  } else {
    const expectedExt = EXTENSION_BY_TYPE[family];
    const foundAsset = childEntries.find((c) => c.isFile() && path.extname(c.name).toLowerCase() === expectedExt);
    if (foundAsset) {
      try {
        const realFile = fs.realpathSync(path.join(skillReal, foundAsset.name));
        if (isPathInsideRoot(skillReal, realFile)) templateFile = realFile;
      } catch { /* ignore */ }
    }
  }

  const previewRel = yamlInterface.iconLarge
    || (typeof strictManifest?.preview === "string" ? strictManifest.preview : null)
    || (typeof meta.preview === "string" ? meta.preview : null)
    || (fs.existsSync(path.join(skillReal, "assets", "preview.png")) ? "assets/preview.png" : null);
  let preview = null;
  if (previewRel) {
    preview = readValidatedPngPreviewSync(skillReal, previewRel);
    if (strictManifest) {
      if (!preview) return null;
      if (
        typeof strictManifest.preview === "string"
        && path.resolve(skillReal, strictManifest.preview) !== preview.path
      ) {
        return null;
      }
    }
  } else if (strictManifest) {
    return null;
  }

  return {
    id: templateId,
    skillName: templateId,
    name: displayName,
    title: displayName,
    artifactKind,
    artifactType: family,
    extension: EXTENSION_BY_TYPE[family] || ".docx",
    rawDesc,
    skillDirectory: skillReal,
    skillMdPath: verifiedSkillMdPath,
    templateFile,
    rootDirectory: rootReal,
    instructionsBody,
    previewDataUrl: preview?.dataUrl || DEFAULT_FALLBACK_PREVIEW_DATA_URL,
    previewBytes: preview?.bytes ?? DEFAULT_FALLBACK_PREVIEW_PNG.length,
    previewPixels: preview?.pixels ?? 1,
    hasStrictPreview: Boolean(preview),
  };
}

export function discoverArtifactTemplates({
  roots = resolveDefaultTemplateRoots(),
  catalogSkills = parseCatalogEnvSkills(),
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

  const pushLoaded = (loaded) => {
    if (!loaded || seenIds.has(loaded.id)) return;
    if (templates.length >= effectiveMaxTemplates) {
      truncatedByCount = true;
      return;
    }
    const remainingBytes = Math.max(0, effectiveMaxDescBytes - totalDescriptionBytes);
    let description = "";
    if (remainingBytes > 0) {
      const fitted = truncateUtf8Bytes(loaded.rawDesc, remainingBytes);
      description = fitted.text;
      totalDescriptionBytes += fitted.bytes;
      if (fitted.truncated) truncatedByBudget = true;
    } else {
      truncatedByBudget = true;
    }
    seenIds.add(loaded.id);
    templates.push({
      id: loaded.id,
      skillName: loaded.skillName,
      name: loaded.name,
      title: loaded.title,
      artifactKind: loaded.artifactKind,
      artifactType: loaded.artifactType,
      extension: loaded.extension,
      description,
      skillDirectory: loaded.skillDirectory,
      skillMdPath: loaded.skillMdPath,
      templateFile: loaded.templateFile,
      rootDirectory: loaded.rootDirectory,
      instructionsPreview: truncateUtf8Bytes(loaded.instructionsBody, 2048).text,
      previewDataUrl: loaded.previewDataUrl,
      previewBytes: loaded.previewBytes,
      previewPixels: loaded.previewPixels,
    });
  };

  for (const entry of catalogSkills || []) {
    if (templates.length >= effectiveMaxTemplates) {
      truncatedByCount = true;
      break;
    }
    const skillName = String(entry?.skillName || "").trim();
    const skillPath = typeof entry?.skillPath === "string" ? entry.skillPath.trim() : "";
    if (!skillName || !skillPath || !path.isAbsolute(skillPath) || path.basename(skillPath) !== "SKILL.md") continue;
    const unqualified = skillName.split(":").at(-1) || "";
    if (!/^artifact-template-[a-z0-9][a-z0-9._-]*$/u.test(unqualified)) continue;
    try {
      const skillMdReal = fs.realpathSync(skillPath);
      const skillReal = path.dirname(skillMdReal);
      const rootReal = path.dirname(skillReal);
      const loaded = loadTemplateFromDirectory(skillReal, rootReal, skillName, entry.description || "");
      if (loaded) pushLoaded(loaded);
    } catch { /* skip invalid configured skill */ }
  }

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
      const loaded = loadTemplateFromDirectory(skillReal, rootReal, entry.name);
      if (loaded) pushLoaded(loaded);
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

function usesMcp2026(params) {
  return params?._meta?.["io.modelcontextprotocol/protocolVersion"] === MCP_2026_REVISION;
}

function toolResult(result) {
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

function formatSuggestedTemplateName(filePath) {
  return path
    .basename(filePath, path.extname(filePath))
    .replace(/[_-]+/gu, " ")
    .trim()
    .replace(/(?:^|\s)\p{L}/gu, (wordStart) => wordStart.toUpperCase())
    .slice(0, 64);
}

function isSafeTemplateIdentifier(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    return false;
  }
  return true;
}

export function createTemplatePickerHandlers({
  roots = resolveDefaultTemplateRoots(),
  catalogSkills = parseCatalogEnvSkills(),
  requestClient = null,
} = {}) {
  let initializedCapabilities = null;
  let stateKey = null;

  const tools = [
    {
      name: "list_artifact_templates",
      description:
        "List all compatible enabled templates. Rank the returned titles and descriptions by relevance before opening the user template picker.",
      inputSchema: {
        type: "object",
        properties: {
          artifactKind: {
            type: "string",
            enum: Array.from(ARTIFACT_KINDS.keys()),
            description: "Target artifact kind (document, presentation, spreadsheet, google-docs, google-slides, google-sheets).",
          },
          artifactType: {
            type: "string",
            enum: ["document", "presentation", "spreadsheet"],
            description: "Optional alias for artifactKind (document=docx, presentation=pptx, spreadsheet=xlsx).",
          },
          request: {
            ...REQUIRED_STRING,
            maxLength: MAX_REQUEST_CHARS,
            description: "User request description used for ranking compatible templates.",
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
      description:
        "Show the ten most relevant enabled templates, or all available when fewer exist, in model-selected order so the user can preview and select a template, upload a reference file, or cancel.",
      inputSchema: {
        type: "object",
        properties: {
          artifactKind: {
            type: "string",
            enum: Array.from(ARTIFACT_KINDS.keys()),
          },
          artifactType: {
            type: "string",
            enum: ["document", "presentation", "spreadsheet"],
          },
          templates: {
            type: "array",
            maxItems: MAX_TEMPLATES,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["skillName"],
              properties: {
                skillName: REQUIRED_STRING,
                skillPath: REQUIRED_STRING,
              },
            },
          },
          request: {
            ...REQUIRED_STRING,
            maxLength: MAX_REQUEST_CHARS,
          },
          includeAllTemplates: {
            type: "boolean",
          },
        },
        required: ["artifactKind", "templates"],
        additionalProperties: false,
      },
    },
  ];

  function signPickerState(params, state) {
    if (!stateKey) stateKey = randomBytes(32);
    const meta = params?._meta || {};
    const signature = createHmac("sha256", stateKey)
      .update(JSON.stringify([meta.threadId ?? null, meta.itemId ?? null, meta.callId ?? null, params?.arguments ?? null, state]))
      .digest("base64url");
    return JSON.stringify([state, signature]);
  }

  function resolveClientInteractionMode(params) {
    const mcp2026 = usesMcp2026(params);
    const caps = mcp2026
      ? params?._meta?.["io.modelcontextprotocol/clientCapabilities"]
      : initializedCapabilities;
    const extensions = caps?.extensions;
    if (extensions?.["openai/elicitation"]?.form) {
      return { supported: true, mode: "openai/elicitation", mcp2026 };
    }
    if (!mcp2026 && extensions?.["openai/form"]) {
      return { supported: true, mode: "openai/form", mcp2026: false };
    }
    if (!mcp2026 && (caps?.elicitation?.form || caps?.elicitation === true)) {
      return { supported: true, mode: "mcp/elicitation", mcp2026: false };
    }
    return { supported: false, mode: null, mcp2026 };
  }

  function buildFormRpcPayload(prompt, mode, extraMeta = null) {
    const baseMeta = { autoResolutionMs: 30_000, ...(extraMeta || {}) };
    if (mode === "openai/elicitation") {
      return {
        method: "openai/elicitation/create",
        params: {
          ...prompt,
          mode: "form",
          _meta: baseMeta,
        },
      };
    }
    if (mode === "openai/form") {
      return {
        method: "openai/form",
        params: {
          ...prompt,
          _meta: baseMeta,
        },
      };
    }
    return {
      method: "elicitation/create",
      params: {
        ...prompt,
        mode: "form",
        _meta: baseMeta,
      },
    };
  }

  function buildSelectionPrompt(artifactKind, offered, mode) {
    const family = artifactFamilyOf(artifactKind);
    const extension = artifactExtensionOf(artifactKind);
    const title = `What style should this ${family} use?`;
    const options = Array.from(offered.values(), ({ item, skillName }) => ({
      uri: item.id,
      name: skillName,
      title: item.title,
      icons: [{ src: item.image }],
    }));

    if (mode === "openai/elicitation") {
      return {
        prompt: {
          message: title,
          requestedSchema: {
            type: "object",
            required: ["selection"],
            properties: {
              selection: {
                title,
                type: "string",
                format: "uri",
                "x-openai-input": {
                  type: "file",
                  options,
                  userOptions: { accept: [`.${extension}`] },
                },
              },
            },
          },
        },
        extraMeta: null,
      };
    }

    if (mode === "openai/form") {
      return {
        prompt: {
          message: title,
          requestedSchema: {
            type: "object",
            required: ["selection"],
            properties: {
              selection: {
                title,
                type: "openai/imagePicker",
                items: Array.from(offered.values(), ({ item }) => item),
                file: {
                  accept: [`.${extension}`],
                  title: "Upload a reference",
                },
              },
            },
          },
        },
        extraMeta: null,
      };
    }

    // Standard MCP `elicitation/create` strictly conforming to ElicitationFormSchema
    // while transporting preview icons and accepted upload extensions in `_meta`.
    const optionSummary = options.map((opt) => `${opt.title} (${opt.uri})`).join(", ");
    return {
      prompt: {
        message: title,
        requestedSchema: {
          type: "object",
          required: ["selection"],
          properties: {
            selection: {
              title,
              description: optionSummary
                ? `Choose a template URI (${optionSummary}) or provide a file:// URI to upload a .${extension} reference.`
                : `Provide a file:// URI to upload a .${extension} reference.`,
              type: "string",
              format: "uri",
            },
          },
        },
      },
      extraMeta: {
        artifactTemplatePicker: {
          artifactKind,
          family,
          extension,
          options,
          userOptions: { accept: [`.${extension}`] },
        },
      },
    };
  }

  function buildSaveReferencePrompt(selectedPath) {
    const suggestedName = formatSuggestedTemplateName(selectedPath);
    return {
      message: "Save this reference as a reusable template? Continue to save it, or skip to use it only for this task.",
      requestedSchema: {
        type: "object",
        required: ["displayName"],
        properties: {
          displayName: {
            type: "string",
            title: "Template name",
            default: suggestedName,
            minLength: 1,
            maxLength: 64,
          },
        },
      },
    };
  }

  function resolveSaveReference(selectedPath, saveResult) {
    if (!saveResult || typeof saveResult !== "object") {
      throw new InvalidParamsError("Invalid form response");
    }
    if (saveResult.action === "cancel") {
      return toolResult({ status: "cancelled" });
    }
    if (saveResult.action === "decline") {
      return toolResult({
        status: "uploaded",
        path: selectedPath,
        saveForFutureUse: false,
      });
    }
    const displayName = saveResult.content?.displayName;
    if (
      saveResult.action !== "accept"
      || typeof displayName !== "string"
      || displayName !== displayName.trim()
      || displayName.length === 0
      || displayName.length > 64
      || /[<>\0\r\n]/u.test(displayName)
      || !/[A-Za-z0-9]/u.test(displayName.normalize("NFKD"))
    ) {
      throw new InvalidParamsError("Invalid form response");
    }
    return toolResult({
      status: "uploaded",
      path: selectedPath,
      saveForFutureUse: true,
      displayName,
    });
  }

  function verifySelectedTemplateContainment(selectedRecord) {
    if (!selectedRecord?.template) return;
    const { skillDirectory, rootDirectory } = selectedRecord.template;
    if (!skillDirectory || !rootDirectory) return;
    let realSkill;
    let realRoot;
    try {
      realSkill = fs.realpathSync(skillDirectory);
      realRoot = fs.realpathSync(rootDirectory);
    } catch {
      throw new InvalidParamsError(`Artifact template directory is no longer accessible: ${selectedRecord.skillName}`);
    }
    if (!isPathInsideRoot(realRoot, realSkill)) {
      throw new InvalidParamsError("Selected template escapes configured skills root.");
    }
  }

  async function resolveSelection(params, result, offered, interaction) {
    if (!result || typeof result !== "object") {
      throw new InvalidParamsError("Invalid form response");
    }
    if (result.action === "decline" || result.action === "cancel") {
      return toolResult({
        status: result.action === "cancel" ? "cancelled" : "declined",
      });
    }
    if (result.action !== "accept" || typeof result.content?.selection !== "string") {
      throw new InvalidParamsError("Invalid form response");
    }
    const args = params?.arguments || {};
    const artifactKind = normalizeArtifactKind(args.artifactKind || args.artifactType);
    const selection = result.content.selection.trim();
    let selected = offered.get(selection) || null;
    if (!selected) {
      for (const candidate of offered.values()) {
        if (candidate.skillName === selection) {
          selected = candidate;
          break;
        }
      }
    }
    if (selected) {
      verifySelectedTemplateContainment(selected);
      const payload = {
        status: "selected",
        skillName: selected.skillName,
        ...(selected.skillPath ? { skillPath: selected.skillPath } : {}),
        ...(selected.template ? {
          selected: {
            id: selected.template.id,
            name: selected.template.name,
            artifactKind: selected.template.artifactKind,
            artifactType: selected.template.artifactType,
            extension: selected.template.extension,
            description: selected.template.description,
            skillDirectory: selected.template.skillDirectory,
            skillMdPath: selected.template.skillMdPath,
            templateFile: selected.template.templateFile,
          },
        } : {}),
      };
      return toolResult(payload);
    }

    const extension = artifactExtensionOf(artifactKind);
    let selectedPath;
    if (selection.startsWith("file://")) {
      try {
        selectedPath = fileURLToPath(selection);
      } catch {
        throw new InvalidParamsError("Selected template is unavailable");
      }
    } else if (path.isAbsolute(selection)) {
      selectedPath = selection;
    } else {
      throw new InvalidParamsError("Selected template is unavailable");
    }

    if (
      !path.isAbsolute(selectedPath)
      || path.extname(selectedPath).slice(1).toLowerCase() !== extension
    ) {
      throw new InvalidParamsError("Selected template is unavailable");
    }

    const savePrompt = buildSaveReferencePrompt(selectedPath);
    if (interaction.mcp2026) {
      return {
        resultType: "input_required",
        inputRequests: {
          form: buildFormRpcPayload(savePrompt, "openai/elicitation"),
        },
        requestState: signPickerState(params, { referencePath: selectedPath }),
      };
    }
    if (typeof requestClient !== "function") {
      return toolResult({ status: "unsupported" });
    }
    const saveRpc = buildFormRpcPayload(savePrompt, interaction.mode);
    const saveResponse = await requestClient(saveRpc);
    return resolveSaveReference(selectedPath, saveResponse);
  }

  async function handleChooseArtifactTemplate(params) {
    const interaction = resolveClientInteractionMode(params);
    const resuming = interaction.mcp2026 && (params?.requestState != null || params?.inputResponses != null);

    if (resuming) {
      let state;
      try {
        [state] = JSON.parse(params.requestState);
      } catch {
        throw new InvalidParamsError("Invalid template picker continuation");
      }
      const answer = params.inputResponses?.form;
      if (!state || !answer || params.requestState !== signPickerState(params, state)) {
        throw new InvalidParamsError("Invalid template picker continuation");
      }
      if (state.referencePath != null) {
        return resolveSaveReference(state.referencePath, answer);
      }
      return resolveSelection(params, answer, new Map(state.choices || []), interaction);
    }

    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    const rawKind = args.artifactKind ?? args.artifactType;
    const artifactKind = normalizeArtifactKind(rawKind);
    const rawTemplates = Array.isArray(args.templates)
      ? args.templates
      : (typeof args.templateId === "string" ? [{ skillName: args.templateId }] : null);

    if (
      !artifactKind
      || !Array.isArray(rawTemplates)
      || rawTemplates.length > MAX_TEMPLATES
      || (args.request != null && (typeof args.request !== "string" || !args.request.trim() || Array.from(args.request).length > MAX_REQUEST_CHARS))
      || (args.includeAllTemplates != null && typeof args.includeAllTemplates !== "boolean")
    ) {
      throw new InvalidParamsError("Invalid template selection");
    }

    const discovered = discoverArtifactTemplates({ roots, catalogSkills });
    const byId = new Map(discovered.templates.map((tpl) => [tpl.id, tpl]));
    const byLowerName = new Map(discovered.templates.map((tpl) => [tpl.name.toLowerCase(), tpl]));
    const requestedFamily = artifactFamilyOf(artifactKind);

    const candidates = new Map();
    for (const selected of rawTemplates) {
      const rawSkillName = typeof selected?.skillName === "string" ? selected.skillName.trim() : "";
      if (!isSafeTemplateIdentifier(rawSkillName) || candidates.has(rawSkillName)) {
        throw new InvalidParamsError("Invalid or duplicate template");
      }
      const matched = byId.get(rawSkillName) || byLowerName.get(rawSkillName.toLowerCase()) || null;
      if (!matched && typeof selected?.skillPath !== "string") {
        throw new InvalidParamsError("Selected template is not enabled");
      }
      if (matched) {
        candidates.set(matched.id, {
          template: matched,
          includeSkillPath: selected.skillPath !== undefined && selected.skillPath !== matched.skillMdPath,
        });
      } else {
        const skillPath = selected.skillPath.trim();
        if (!path.isAbsolute(skillPath) || path.basename(skillPath) !== "SKILL.md") {
          throw new InvalidParamsError("Selected template is not enabled");
        }
        try {
          const realMd = fs.realpathSync(skillPath);
          const skillReal = path.dirname(realMd);
          const rootReal = path.dirname(skillReal);
          const loaded = loadTemplateFromDirectory(skillReal, rootReal, rawSkillName);
          if (!loaded) throw new InvalidParamsError("Selected template is not enabled");
          candidates.set(loaded.id, {
            template: {
              ...loaded,
              description: loaded.rawDesc,
            },
            includeSkillPath: false,
          });
        } catch (err) {
          if (err instanceof RequestError) throw err;
          throw new InvalidParamsError("Selected template is not enabled");
        }
      }
    }

    if (args.includeAllTemplates) {
      for (const tpl of discovered.templates) {
        if (!candidates.has(tpl.id)) {
          candidates.set(tpl.id, { template: tpl, includeSkillPath: true });
        }
      }
    }

    // Never silently select on behalf of the user when the client cannot display an interactive picker.
    if (!interaction.supported || (!interaction.mcp2026 && typeof requestClient !== "function")) {
      return toolResult({ status: "unsupported" });
    }

    const offered = new Map();
    const identities = new Set();
    let totalBytes = 0;
    let totalPixels = 0;
    const useUriItemId = interaction.mode !== "openai/form";

    for (const candidate of candidates.values()) {
      const tpl = candidate.template;
      if (!tpl) continue;
      if (artifactFamilyOf(tpl.artifactKind || tpl.artifactType) !== requestedFamily) continue;
      const identity = `${tpl.artifactKind || tpl.artifactType}:${tpl.skillName}`;
      if (identities.has(identity)) continue;
      totalBytes += tpl.previewBytes ?? 0;
      totalPixels += tpl.previewPixels ?? 0;
      if (totalBytes > MAX_TOTAL_PREVIEW_BYTES || totalPixels > MAX_TOTAL_PREVIEW_PIXELS) {
        throw new InvalidParamsError("Template previews exceed the allowed size");
      }
      identities.add(identity);
      const itemId = useUriItemId
        ? `artifact-template:${encodeURIComponent(tpl.skillName)}`
        : tpl.skillName;
      if (offered.has(itemId)) {
        throw new InvalidParamsError("Template identities must be unique");
      }
      offered.set(itemId, {
        item: {
          id: itemId,
          title: tpl.title || tpl.name || tpl.skillName,
          image: tpl.previewDataUrl || DEFAULT_FALLBACK_PREVIEW_DATA_URL,
        },
        skillName: tpl.skillName,
        skillPath: candidate.includeSkillPath ? tpl.skillMdPath : undefined,
        template: tpl,
      });
      if (offered.size === MAX_OFFERED_TEMPLATES) break;
    }

    if (offered.size === 0 && candidates.size > 0) {
      return toolResult({ status: "unavailable" });
    }

    const { prompt, extraMeta } = buildSelectionPrompt(artifactKind, offered, interaction.mode);
    if (interaction.mcp2026) {
      const choices = Array.from(offered, ([id, { skillName, skillPath, template }]) => [
        id,
        { skillName, skillPath, template },
      ]);
      return {
        resultType: "input_required",
        inputRequests: {
          form: buildFormRpcPayload(prompt, "openai/elicitation", extraMeta),
        },
        requestState: signPickerState(params, { choices }),
      };
    }

    const rpcPayload = buildFormRpcPayload(prompt, interaction.mode, extraMeta);
    const response = await requestClient(rpcPayload);
    return resolveSelection(params, response, offered, interaction);
  }

  function handleListArtifactTemplates(args = {}) {
    const rawKind = args.artifactKind ?? args.artifactType;
    const kindFilter = rawKind ? normalizeArtifactKind(rawKind) : null;
    if (rawKind && !kindFilter) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unsupported artifactKind: ${String(rawKind)}` }],
      };
    }
    if (
      args.request != null
      && (typeof args.request !== "string" || !args.request.trim() || Array.from(args.request).length > MAX_REQUEST_CHARS)
    ) {
      throw new InvalidParamsError("Invalid template request");
    }
    const discovered = discoverArtifactTemplates({ roots, catalogSkills });
    const familyFilter = kindFilter ? artifactFamilyOf(kindFilter) : null;
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    let filtered = discovered.templates;
    if (familyFilter) {
      filtered = filtered.filter((t) => artifactFamilyOf(t.artifactKind || t.artifactType) === familyFilter);
    }
    if (query) {
      filtered = filtered.filter(
        (t) => t.id.toLowerCase().includes(query)
          || t.name.toLowerCase().includes(query)
          || t.description.toLowerCase().includes(query),
      );
    }
    const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, MAX_TEMPLATES) : MAX_TEMPLATES;
    const resultPayload = {
      templates: filtered.slice(0, limit).map(({
        instructionsPreview: _p,
        previewDataUrl: _img,
        previewBytes: _b,
        previewPixels: _px,
        ...rest
      }) => rest),
      totalMatched: filtered.length,
      truncated: discovered.truncated,
      limits: discovered.limits,
      selectionGuidance:
        "Rank these templates by relevance to the user's request, then pass the ten most relevant to choose_artifact_template, or all templates when fewer than ten are available.",
    };
    return toolResult(resultPayload);
  }

  const handleRequest = async (message) => {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: message?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
      };
    }
    const { id = null, method, params = {} } = message;
    if (method === "notifications/initialized") {
      return null;
    }
    try {
      if (method === "server/discover") {
        const extensions = params?._meta?.["io.modelcontextprotocol/clientCapabilities"]?.extensions;
        const legacyOnly = Boolean(extensions?.["openai/form"] && !extensions?.["openai/elicitation"]?.form);
        if (legacyOnly) {
          throw new RequestError(-32601, "Method not found");
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            ttlMs: 0,
            cacheScope: "private",
            supportedVersions: [MCP_2026_REVISION],
            capabilities: { tools: { listChanged: false } },
            _meta: { "io.modelcontextprotocol/serverInfo": { name: SERVER_NAME, version: SERVER_VERSION } },
          },
        };
      }
      if (method === "initialize") {
        initializedCapabilities = params?.capabilities && typeof params.capabilities === "object"
          ? params.capabilities
          : {};
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        };
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "tools/list") {
        const listResult = {
          ...(usesMcp2026(params) ? { ttlMs: 0, cacheScope: "private" } : {}),
          tools,
        };
        return {
          jsonrpc: "2.0",
          id,
          result: usesMcp2026(params) ? { resultType: "complete", ...listResult } : listResult,
        };
      }
      if (method === "tools/call") {
        const toolName = String(params?.name || "");
        const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
        if (toolName === "list_artifact_templates") {
          const res = handleListArtifactTemplates(args);
          return {
            jsonrpc: "2.0",
            id,
            result: usesMcp2026(params) ? { resultType: "complete", ...res } : res,
          };
        }
        if (toolName === "choose_artifact_template") {
          const res = await handleChooseArtifactTemplate(params);
          const wrapped = usesMcp2026(params) && !res?.resultType
            ? { resultType: "complete", ...res }
            : res;
          return {
            jsonrpc: "2.0",
            id,
            result: wrapped,
          };
        }
        throw new RequestError(-32601, `Unknown tool: ${toolName}`);
      }
      throw new RequestError(-32601, `Method not found: ${String(method || "")}`);
    } catch (error) {
      const expected = error instanceof RequestError;
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: expected ? error.code : -32603,
          message: expected ? error.message : "Internal server error",
        },
      };
    }
  };

  return { tools, handleRequest };
}

function startStdioServer() {
  const roots = resolveDefaultTemplateRoots(process.env, process.argv.slice(2));
  const catalogSkills = parseCatalogEnvSkills(process.env);
  let buffer = Buffer.alloc(0);
  let useContentLength = false;
  let nextServerRequestId = 0;
  const pendingClientRequests = new Map();

  const writeMessage = (payload) => {
    if (!payload) return;
    const body = JSON.stringify(payload);
    if (useContentLength) {
      const bytes = Buffer.from(body, "utf8");
      process.stdout.write(`Content-Length: ${bytes.length}\r\n\r\n`);
      process.stdout.write(bytes);
    } else {
      process.stdout.write(`${body}\n`);
    }
  };

  const requestClient = ({ method, params }) => {
    const id = `picker_${++nextServerRequestId}`;
    return new Promise((resolve, reject) => {
      pendingClientRequests.set(id, { resolve, reject });
      writeMessage({
        jsonrpc: "2.0",
        id,
        method,
        params,
      });
    });
  };

  const { handleRequest } = createTemplatePickerHandlers({
    roots,
    catalogSkills,
    requestClient,
  });

  const dispatchRawJson = (text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (error) {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${error instanceof Error ? error.message : String(error)}` },
      });
      return;
    }
    // Handle client responses to server-initiated form/elicitation requests
    if (msg && typeof msg === "object" && msg.jsonrpc === "2.0" && typeof msg.method !== "string") {
      const pending = pendingClientRequests.get(msg.id);
      if (pending) {
        pendingClientRequests.delete(msg.id);
        if (msg.error != null) {
          pending.reject(new Error(String(msg.error?.message || "Template selection was unavailable")));
        } else {
          pending.resolve(msg.result);
        }
        return;
      }
      writeMessage({
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: { code: -32602, message: "Invalid request" },
      });
      return;
    }
    void Promise.resolve(handleRequest(msg))
      .then((response) => {
        if (response) writeMessage(response);
      })
      .catch((error) => {
        writeMessage({
          jsonrpc: "2.0",
          id: msg?.id ?? null,
          error: {
            code: error instanceof RequestError ? error.code : -32603,
            message: error instanceof RequestError ? error.message : "Internal server error",
          },
        });
      });
  };

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_STDIO_BUFFER_BYTES) {
      buffer = Buffer.alloc(0);
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: `Request frame exceeds maximum buffer budget (${MAX_STDIO_FRAME_BYTES} bytes).` },
      });
      return;
    }
    while (buffer.length > 0) {
      let trimStart = 0;
      while (trimStart < buffer.length && (buffer[trimStart] === 0x0d || buffer[trimStart] === 0x0a || buffer[trimStart] === 0x20 || buffer[trimStart] === 0x09)) {
        trimStart += 1;
      }
      if (trimStart > 0) {
        buffer = buffer.subarray(trimStart);
        if (buffer.length === 0) return;
      }

      if (buffer[0] === 0x7b) {
        const nl = buffer.indexOf(0x0a);
        if (nl === -1) return;
        if (nl > MAX_STDIO_FRAME_BYTES) {
          buffer = buffer.subarray(nl + 1);
          writeMessage({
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

      const probe = buffer.subarray(0, Math.min(buffer.length, 64)).toString("ascii");
      if (/^[A-Za-z0-9-]+\s*:/.test(probe)) {
        useContentLength = true;
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          if (buffer.length > MAX_STDIO_HEADER_BYTES) {
            buffer = Buffer.alloc(0);
            writeMessage({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "MCP frame headers exceed maximum allowed length." },
            });
          }
          return;
        }
        if (headerEnd > MAX_STDIO_HEADER_BYTES) {
          buffer = Buffer.alloc(0);
          writeMessage({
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
          writeMessage({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: `Invalid or oversized Content-Length header (${String(contentLen)}).` },
          });
          return;
        }
        const frameStart = headerEnd + 4;
        if (buffer.length < frameStart + contentLen) return;
        const body = buffer.subarray(frameStart, frameStart + contentLen).toString("utf8");
        buffer = buffer.subarray(frameStart + contentLen);
        dispatchRawJson(body);
        continue;
      }

      buffer = Buffer.alloc(0);
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: unexpected stream prefix." },
      });
      return;
    }
  });
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  startStdioServer();
}
