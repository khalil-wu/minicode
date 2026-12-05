import { useState, type CSSProperties } from "react";
import "./BrandIcon.css";
import codexIcon from "@lobehub/icons-static-svg/icons/codex.svg?url";
import antigravityIcon from "@lobehub/icons-static-svg/icons/antigravity-color.svg?url";
import claudeIcon from "@lobehub/icons-static-svg/icons/claude-color.svg?url";
import cursorIcon from "@lobehub/icons-static-svg/icons/cursor.svg?url";
import grokIcon from "@lobehub/icons-static-svg/icons/grok.svg?url";
import kiroIcon from "@lobehub/icons-static-svg/icons/kiro-color.svg?url";
import opencodeIcon from "@lobehub/icons-static-svg/icons/opencode.svg?url";
import piIcon from "@lobehub/icons-static-svg/icons/pi.svg?url";
import metaIcon from "@lobehub/icons-static-svg/icons/meta-color.svg?url";
import qoderIcon from "@lobehub/icons-static-svg/icons/qoder-color.svg?url";
import codebuddyIcon from "@lobehub/icons-static-svg/icons/codebuddy-color.svg?url";
import kimiIcon from "@lobehub/icons-static-svg/icons/kimi-color.svg?url";
import qwenIcon from "@lobehub/icons-static-svg/icons/qwen-color.svg?url";
import minimaxIcon from "@lobehub/icons-static-svg/icons/minimax-color.svg?url";
import zhipuIcon from "@lobehub/icons-static-svg/icons/zhipu-color.svg?url";
import geminiCliIcon from "@lobehub/icons-static-svg/icons/geminicli-color.svg?url";
import githubCopilotIcon from "@lobehub/icons-static-svg/icons/githubcopilot.svg?url";
import clineIcon from "@lobehub/icons-static-svg/icons/cline.svg?url";
import gooseIcon from "@lobehub/icons-static-svg/icons/goose.svg?url";
import kilocodeIcon from "@lobehub/icons-static-svg/icons/kilocode.svg?url";
import mistralIcon from "@lobehub/icons-static-svg/icons/mistral-color.svg?url";
import devinIcon from "@lobehub/icons-static-svg/icons/devin-color.svg?url";
import ampIcon from "@lobehub/icons-static-svg/icons/amp-color.svg?url";
import junieIcon from "@lobehub/icons-static-svg/icons/junie-color.svg?url";
import ibmIcon from "@lobehub/icons-static-svg/icons/ibm.svg?url";
import snowflakeIcon from "@lobehub/icons-static-svg/icons/snowflake-color.svg?url";

const brands: Record<string, { asset: string; color?: boolean }> = {
  codex: { asset: codexIcon },
  antigravity: { asset: antigravityIcon, color: true },
  claude: { asset: claudeIcon, color: true },
  cursor: { asset: cursorIcon },
  grok: { asset: grokIcon },
  kiro: { asset: kiroIcon, color: true },
  opencode: { asset: opencodeIcon },
  pi: { asset: piIcon },
  muse: { asset: metaIcon, color: true },
  qoder: { asset: qoderIcon, color: true },
  codebuddy: { asset: codebuddyIcon, color: true },
  "codebuddy-code": { asset: codebuddyIcon, color: true },
  "kimi-code": { asset: kimiIcon, color: true },
  kimi: { asset: kimiIcon, color: true },
  qwen: { asset: qwenIcon, color: true },
  "qwen-code": { asset: qwenIcon, color: true },
  minimax: { asset: minimaxIcon, color: true },
  "minimax-code": { asset: minimaxIcon, color: true },
  glm: { asset: zhipuIcon, color: true },
  "glm-acp-agent": { asset: zhipuIcon, color: true },
  gemini: { asset: geminiCliIcon, color: true },
  copilot: { asset: githubCopilotIcon },
  "github-copilot-cli": { asset: githubCopilotIcon },
  cline: { asset: clineIcon },
  goose: { asset: gooseIcon },
  kilo: { asset: kilocodeIcon },
  mistral: { asset: mistralIcon, color: true },
  "mistral-vibe": { asset: mistralIcon, color: true },
  devin: { asset: devinIcon, color: true },
  amp: { asset: ampIcon, color: true },
  "amp-acp": { asset: ampIcon, color: true },
  junie: { asset: junieIcon, color: true },
  bob: { asset: ibmIcon },
  "cortex-code": { asset: snowflakeIcon, color: true },
};

const brandAliases: Record<string, string> = {
  "claude code": "claude",
  "grok build": "grok",
  "muse code": "muse",
  "acp 智能体": "acp",
  "codex-acp": "codex",
  "claude-acp": "claude",
  "antigravity-acp": "antigravity",
  "grok-build": "grok",
  "opencode-v2": "opencode",
  "pi-acp": "pi",
  "muse-code": "muse",
  "factory-droid": "droid",
  "factory droid": "droid",
  "auggie cli": "auggie",
};

const nameKeywordToBrand: readonly [string, string][] = [
  ["qoder", "qoder"],
  ["codebuddy", "codebuddy-code"],
  ["kimi", "kimi-code"],
  ["qwen", "qwen-code"],
  ["minimax", "minimax-code"],
  ["glm", "glm-acp-agent"],
  ["zhipu", "glm-acp-agent"],
  ["gemini", "gemini"],
  ["copilot", "github-copilot-cli"],
  ["cline", "cline"],
  ["goose", "goose"],
  ["kilo", "kilo"],
  ["mistral", "mistral-vibe"],
  ["vibe", "mistral-vibe"],
  ["factory", "droid"],
  ["droid", "droid"],
  ["auggie", "auggie"],
  ["devin", "devin"],
  ["amp", "amp-acp"],
  ["junie", "junie"],
  ["bob", "bob"],
  ["cortex", "cortex-code"],
];

const customVectorBrands = new Set(["fx", "droid", "auggie"]);

function normalizeBrandKey(provider: string, agentId?: string, name?: string) {
  const providerKey = provider.trim().toLowerCase();
  const normalizedProvider = brandAliases[providerKey] ?? providerKey;
  if (normalizedProvider !== "acp") return normalizedProvider;

  const normalizedAgentId = agentId?.trim().toLowerCase() ?? "";
  const matchedById = brandAliases[normalizedAgentId] ?? normalizedAgentId;
  if (matchedById && (brands[matchedById] || customVectorBrands.has(matchedById))) return matchedById;

  const lowerName = (name ?? "").trim().toLowerCase();
  if (lowerName) {
    for (const [keyword, brandKey] of nameKeywordToBrand) {
      if (lowerName.includes(keyword)) return brandKey;
    }
  }
  return "acp";
}

function renderCustomBrandVector(key: string, size: number) {
  if (key === "fx") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M11 4.5H9.2a2.5 2.5 0 0 0-2.5 2.5v12.5" />
        <path d="M4.5 11.5h5.2" />
        <path d="M13.5 11.5l5.5 6.5" />
        <path d="M19 11.5l-5.5 6.5" />
      </svg>
    );
  }
  if (key === "droid") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x={4.5} y={4.5} width={15} height={15} rx={3.5} />
        <path d="M12 8v8M8 12h8" />
      </svg>
    );
  }
  if (key === "auggie") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 3.5l2.4 5.9 6.1.6-4.6 4.1 1.4 6-5.3-3.2-5.3 3.2 1.4-6-4.6-4.1 6.1-.6z" />
      </svg>
    );
  }
  if (key === "acp") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx={6} cy={12} r={2.4} />
        <circle cx={18} cy={6.5} r={2.4} />
        <circle cx={18} cy={17.5} r={2.4} />
        <path d="M8.2 11l7.6-3.5M8.2 13l7.6 3.5" />
      </svg>
    );
  }
  return null;
}

/** Use the runtime's brand rather than inferring it from the selected model. */
export function OfficialAccountIcon({
  provider,
  agentId,
  name,
  iconUrl,
  size = 16,
  className,
}: {
  provider: string;
  agentId?: string;
  name?: string;
  iconUrl?: string;
  size?: number;
  className?: string;
}) {
  const [failedIconUrl, setFailedIconUrl] = useState<string>("");
  const key = normalizeBrandKey(provider, agentId, name);
  const brand = brands[key];
  const validRemoteIcon = Boolean(!brand && iconUrl && iconUrl.startsWith("https://") && failedIconUrl !== iconUrl);
  const vector = brand || validRemoteIcon ? null : renderCustomBrandVector(key, size);
  const style: CSSProperties = { width: size, height: size, flex: "0 0 auto", display: "inline-flex", alignItems: "center", justifyContent: "center" };
  return <span className={className} style={style} aria-hidden="true" data-official-account-brand={key}>
    {brand ? (
      <img
        src={brand.asset}
        alt=""
        width={size}
        height={size}
        className="brand-icon-image"
        data-icon-kind={brand.color ? "color" : "mono"}
        style={{ objectFit: "contain" }}
      />
    ) : validRemoteIcon ? (
      <img
        src={iconUrl}
        alt=""
        width={size}
        height={size}
        referrerPolicy="no-referrer"
        className="brand-icon-image"
        data-icon-kind="color"
        style={{ objectFit: "contain", borderRadius: 3 }}
        onError={() => setFailedIconUrl(iconUrl!)}
      />
    ) : vector ?? (
      <span style={{ fontSize: Math.max(10, size * 0.65), fontWeight: 600 }}>{(name || provider).slice(0, 2)}</span>
    )}
  </span>;
}
