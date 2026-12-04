import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { desktop, onEmbeddedBrowserEvent, type BrowserDesignChangeset } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { ArrowUp, Crosshair, Plus, RotateCcw, SlidersHorizontal, Trash2, X } from "../lib/icons";

const DESIGN_FIELD_GROUPS = [
  {
    title: "布局",
    fields: [
      { key: "display", label: "display", kind: "text" as const },
      { key: "gap", label: "gap", kind: "px" as const },
    ],
  },
  {
    title: "尺寸与圆角",
    fields: [
      { key: "width", label: "width", kind: "px" as const },
      { key: "height", label: "height", kind: "px" as const },
      { key: "borderRadius", label: "border-radius", kind: "px" as const },
      { key: "opacity", label: "opacity", kind: "text" as const },
    ],
  },
  {
    title: "排版与颜色",
    fields: [
      { key: "fontSize", label: "font-size", kind: "px" as const },
      { key: "fontWeight", label: "font-weight", kind: "text" as const },
      { key: "color", label: "color", kind: "color" as const },
      { key: "backgroundColor", label: "background-color", kind: "color" as const },
    ],
  },
] as const;

const BOX_SIDES = [
  { key: "Top", short: "T" },
  { key: "Right", short: "R" },
  { key: "Bottom", short: "B" },
  { key: "Left", short: "L" },
] as const;

const COLOR_SWATCHES = ["#0f172a", "#ffffff", "#0285ff", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "transparent"] as const;

const toKebabCss = (prop: string) => prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

function parsePx(value: string): number {
  const match = /-?\d+(?:\.\d+)?/.exec(String(value || ""));
  return match ? Number(match[0]) : 0;
}

function normalizeHexColor(value: string): string {
  const trimmed = String(value || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed;
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(trimmed);
  if (rgb) {
    const hex = [rgb[1], rgb[2], rgb[3]]
      .map((n) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, "0"))
      .join("");
    return `#${hex}`;
  }
  return "#0285ff";
}

function buildCssFromChangesets(
  changesets: readonly BrowserDesignChangeset[],
  activeSelector: string,
  localOverrides: Record<string, string>,
): string {
  const merged = new Map<string, Record<string, string>>();
  for (const item of changesets) {
    if (item.selector && item.styles && Object.keys(item.styles).length > 0) {
      merged.set(item.selector, { ...item.styles });
    }
  }
  const activeTrim = activeSelector.trim();
  const dirtyLocal = Object.entries(localOverrides).filter(([, val]) => val.trim() !== "");
  if (activeTrim && dirtyLocal.length > 0) {
    merged.set(activeTrim, { ...(merged.get(activeTrim) ?? {}), ...Object.fromEntries(dirtyLocal.map(([k, v]) => [k, v.trim()])) });
  }
  if (merged.size === 0) return "";
  const blocks: string[] = [];
  for (const [sel, styles] of merged.entries()) {
    const declarations = Object.entries(styles)
      .filter(([, val]) => String(val).trim() !== "")
      .map(([prop, val]) => `  ${toKebabCss(prop)}: ${String(val).trim()};`)
      .join("\n");
    if (declarations) blocks.push(`${sel} {\n${declarations}\n}`);
  }
  return blocks.length > 0 ? `\`\`\`css\n${blocks.join("\n\n")}\n\`\`\`` : "";
}

export interface BrowserDesignPanelProps {
  conversationId: string;
  tabId: string;
  selector: string;
  onPickElement: () => void;
  onReset?: () => void;
  onAttachCssDiff: (snippet: string) => void;
  onSendCssDiff?: (snippet: string) => void;
  onClose: () => void;
}

export function BrowserDesignPanel({
  conversationId,
  tabId,
  selector,
  onPickElement,
  onReset,
  onAttachCssDiff,
  onSendCssDiff,
  onClose,
}: BrowserDesignPanelProps) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const [activeSelector, setActiveSelector] = useState(selector);
  const [selectorInput, setSelectorInput] = useState(selector);
  const [tagInfo, setTagInfo] = useState<{ tagName: string; className: string } | null>(null);
  const [computed, setComputed] = useState<Record<string, string>>({});
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [changesets, setChangesets] = useState<BrowserDesignChangeset[]>([]);
  const [loading, setLoading] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState("");
  const scrubRef = useRef<{ prop: string; startX: number; startPx: number } | null>(null);

  useEffect(() => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.designOverlay) return;
    let alive = true;
    void api.designOverlay({ id: tabId, conversationId, action: "set-enabled", enabled: true })
      .then((res) => {
        if (!alive || !res) return;
        const state = res.designOverlay ?? res;
        if (Array.isArray(state.changesets)) setChangesets(state.changesets);
      })
      .catch(() => {});
    const unsubscribe = onEmbeddedBrowserEvent((event) => {
      if (event.id !== tabId || event.conversationId !== conversationId) return;
      if (event.type === "design-overlay-changed" && event.designOverlay) {
        setChangesets(Array.isArray(event.designOverlay.changesets) ? event.designOverlay.changesets : []);
      }
    });
    return () => {
      alive = false;
      unsubscribe?.();
      void api.designOverlay?.({ id: tabId, conversationId, action: "set-enabled", enabled: false }).catch(() => {});
    };
  }, [conversationId, tabId]);

  useEffect(() => {
    setActiveSelector(selector);
    setSelectorInput(selector);
    const existing = changesets.find((item) => item.selector === selector);
    setOverrides(existing?.styles ? { ...existing.styles } : {});
  }, [selector]);

  useEffect(() => {
    const target = activeSelector.trim();
    if (!target) {
      setTagInfo(null);
      setComputed({});
      setNotFound(false);
      setError("");
      return;
    }
    const api = desktop()?.embeddedBrowser;
    if (!api?.designOverlay && !api?.pageCommand) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    const inspectPromise = api.designOverlay
      ? api.designOverlay({ id: tabId, conversationId, action: "select", selector: target }).then((res) => {
          if (res?.designOverlay?.changesets) setChangesets(res.designOverlay.changesets);
          return res?.inspected ?? res;
        })
      : api.pageCommand({ id: tabId, conversationId, action: "design-inspect", selector: target });
    void inspectPromise
      .then((res) => {
        if (cancelled) return;
        if (!res?.found) {
          setTagInfo(null);
          setComputed({});
          setNotFound(true);
          return;
        }
        setNotFound(false);
        setTagInfo({ tagName: res.tagName || "", className: res.className || "" });
        setComputed(res.computed || {});
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSelector, conversationId, tabId]);

  const handleStyleChange = (prop: string, value: string) => {
    const target = activeSelector.trim();
    setOverrides((prev) => ({ ...prev, [prop]: value }));
    if (!target) return;
    const api = desktop()?.embeddedBrowser;
    if (!api?.designOverlay && !api?.pageCommand) return;
    setError("");
    const applyPromise = api.designOverlay
      ? api.designOverlay({ id: tabId, conversationId, action: "upsert", selector: target, styles: { [prop]: value } }).then((res) => {
          if (res?.designOverlay?.changesets) setChangesets(res.designOverlay.changesets);
        })
      : api.pageCommand({ id: tabId, conversationId, action: "design-apply", selector: target, styles: { [prop]: value } }).then(() => {});
    void applyPromise.catch((err) => setError(err instanceof Error ? err.message : String(err)));
  };

  const handleResetSelector = (targetSelector?: string) => {
    const target = (targetSelector ?? activeSelector).trim();
    const api = desktop()?.embeddedBrowser;
    if (!api?.designOverlay && !api?.pageCommand) return;
    setError("");
    const resetPromise = api.designOverlay
      ? (target
        ? api.designOverlay({ id: tabId, conversationId, action: "delete", selector: target })
        : api.designOverlay({ id: tabId, conversationId, action: "clear" }))
      : api.pageCommand({ id: tabId, conversationId, action: "design-reset", ...(target ? { selector: target } : {}) });
    void resetPromise
      .then((res) => {
        if (res && "designOverlay" in res && res.designOverlay?.changesets) {
          setChangesets(res.designOverlay.changesets);
        } else if (!target) {
          setChangesets([]);
        } else {
          setChangesets((prev) => prev.filter((item) => item.selector !== target));
        }
        if (!target || target === activeSelector.trim()) {
          setOverrides({});
        }
        onReset?.();
        if (target && target === activeSelector.trim()) {
          return api.designOverlay
            ? api.designOverlay({ id: tabId, conversationId, action: "select", selector: target }).then((r) => r?.inspected ?? r)
            : api.pageCommand({ id: tabId, conversationId, action: "design-inspect", selector: target });
        }
        return null;
      })
      .then((res) => {
        if (res?.found) {
          setComputed(res.computed || {});
          setNotFound(false);
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  };

  const startScrub = (prop: string, currentValue: string, event: ReactPointerEvent<HTMLElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    scrubRef.current = { prop, startX: event.clientX, startPx: parsePx(currentValue) };
  };

  const moveScrub = (event: ReactPointerEvent<HTMLElement>) => {
    if (!scrubRef.current) return;
    const { prop, startX, startPx } = scrubRef.current;
    const nextPx = Math.round(startPx + (event.clientX - startX));
    handleStyleChange(prop, `${nextPx}px`);
  };

  const endScrub = () => {
    scrubRef.current = null;
  };

  const cssSnippet = useMemo(
    () => buildCssFromChangesets(changesets, activeSelector, overrides),
    [activeSelector, changesets, overrides],
  );
  const hasChanges = Boolean(cssSnippet);

  const selectChangeset = (item: BrowserDesignChangeset) => {
    setActiveSelector(item.selector);
    setSelectorInput(item.selector);
    setOverrides({ ...item.styles });
  };

  return (
    <section className="mc-browser-design-panel" role="region" aria-label={t("样式调优")} data-browser-design-overlay="true">
      <div className="mc-browser-design-header">
        <div className="mc-browser-design-title">
          <SlidersHorizontal size={14} aria-hidden="true" />
          <strong>{t("样式调优")}</strong>
          {tagInfo?.tagName && (
            <code className="mc-browser-design-tag">
              &lt;{tagInfo.tagName}&gt;{tagInfo.className ? `.${tagInfo.className.trim().split(/\s+/).slice(0, 2).join(".")}` : ""}
            </code>
          )}
        </div>
        <div className="mc-browser-design-actions">
          <button type="button" onClick={onPickElement}>
            <Crosshair size={13} aria-hidden="true" />
            <span>{t("重新选点")}</span>
          </button>
          <button type="button" onClick={() => handleResetSelector(activeSelector)} disabled={!activeSelector.trim() && !hasChanges}>
            <RotateCcw size={13} aria-hidden="true" />
            <span>{t("还原样式")}</span>
          </button>
          <button type="button" onClick={() => cssSnippet && onAttachCssDiff(cssSnippet)} disabled={!hasChanges}>
            <Plus size={13} aria-hidden="true" />
            <span>{t("附加 CSS 修改到标注")}</span>
          </button>
          {onSendCssDiff && (
            <button type="button" onClick={() => cssSnippet && onSendCssDiff(cssSnippet)} disabled={!hasChanges}>
              <ArrowUp size={13} aria-hidden="true" />
              <span>{isEn ? "Send to Agent" : "发送给 Agent"}</span>
            </button>
          )}
          <button type="button" className="mc-browser-design-close" aria-label={t("关闭样式调优")} onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </div>

      {changesets.length > 0 && (
        <div className="mc-browser-design-changesets" data-design-changesets="true">
          <div className="mc-browser-design-changesets-header">
            <span>{isEn ? `Changed elements (${changesets.length})` : `已修改元素（${changesets.length}）`}</span>
            <button type="button" onClick={() => handleResetSelector("")}>
              {isEn ? "Reset all" : "全部还原"}
            </button>
          </div>
          <div className="mc-browser-design-changeset-list">
            {changesets.map((item) => (
              <div
                key={item.selector}
                className="mc-browser-design-changeset-chip"
                data-active={item.selector === activeSelector.trim() ? "true" : undefined}
              >
                <button type="button" onClick={() => selectChangeset(item)}>
                  <code>{item.selector}</code>
                  <small>{Object.keys(item.styles || {}).length}</small>
                </button>
                <button
                  type="button"
                  aria-label={isEn ? `Revert ${item.selector}` : `撤销 ${item.selector}`}
                  onClick={() => handleResetSelector(item.selector)}
                >
                  <Trash2 size={11} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <form
        className="mc-browser-design-selector-row"
        onSubmit={(event) => {
          event.preventDefault();
          const next = selectorInput.trim();
          setActiveSelector(next);
          const existing = changesets.find((item) => item.selector === next);
          setOverrides(existing?.styles ? { ...existing.styles } : {});
        }}
      >
        <input
          type="text"
          value={selectorInput}
          onChange={(event) => setSelectorInput(event.target.value)}
          placeholder={t("输入 CSS 选择器或点击重新选点（例如 .hero-title）")}
          aria-label={t("目标元素选择器")}
          spellCheck={false}
        />
        <button type="submit" disabled={!selectorInput.trim() || loading}>
          {t("读取样式")}
        </button>
      </form>

      {error && <div className="mc-browser-design-status" role="alert">{error}</div>}
      {notFound && !error && (
        <div className="mc-browser-design-status" role="status">{t("未在页面中找到匹配元素，请重新选点或调整选择器")}</div>
      )}

      {!activeSelector.trim() ? (
        <div className="mc-browser-design-empty">{t("请选择页面元素或输入 CSS 选择器以实时调节样式")}</div>
      ) : (
        <div className="mc-browser-design-groups">
          <div className="mc-browser-design-group" data-design-box-model="true">
            <div className="mc-browser-design-group-title">{isEn ? "Box Model (drag label to scrub)" : "盒模型（拖拽标签左右微调）"}</div>
            {(["margin", "padding"] as const).map((boxProp) => (
              <div key={boxProp} className="mc-browser-design-box-row">
                <span className="mc-browser-design-box-name">{boxProp}</span>
                <div className="mc-browser-design-box-sides">
                  {BOX_SIDES.map((side) => {
                    const propKey = `${boxProp}${side.key}`;
                    const currentValue = overrides[propKey] ?? computed[propKey] ?? "0px";
                    return (
                      <label key={propKey} className="mc-browser-design-box-side">
                        <span
                          className="mc-browser-design-scrub"
                          title={isEn ? "Drag horizontally to adjust px" : "左右拖拽调节像素值"}
                          onPointerDown={(event) => startScrub(propKey, currentValue, event)}
                          onPointerMove={moveScrub}
                          onPointerUp={endScrub}
                          onPointerCancel={endScrub}
                        >
                          {side.short}
                        </span>
                        <input
                          type="text"
                          value={currentValue}
                          aria-label={`${boxProp}-${side.key.toLowerCase()}`}
                          spellCheck={false}
                          onChange={(event) => handleStyleChange(propKey, event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                              event.preventDefault();
                              const delta = (event.shiftKey ? 8 : 1) * (event.key === "ArrowUp" ? 1 : -1);
                              handleStyleChange(propKey, `${parsePx(currentValue) + delta}px`);
                            }
                          }}
                        />
                      </label>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          {DESIGN_FIELD_GROUPS.map((group) => (
            <div key={group.title} className="mc-browser-design-group">
              <div className="mc-browser-design-group-title">{t(group.title)}</div>
              <div className="mc-browser-design-grid">
                {group.fields.map((field) => {
                  const currentValue = overrides[field.key] ?? computed[field.key] ?? "";
                  return (
                    <label key={field.key} className="mc-browser-design-field">
                      <span
                        className={field.kind === "px" ? "mc-browser-design-scrub" : undefined}
                        onPointerDown={field.kind === "px" ? (event) => startScrub(field.key, currentValue, event) : undefined}
                        onPointerMove={field.kind === "px" ? moveScrub : undefined}
                        onPointerUp={field.kind === "px" ? endScrub : undefined}
                        onPointerCancel={field.kind === "px" ? endScrub : undefined}
                      >
                        {field.label}
                      </span>
                      <div className="mc-browser-design-field-input">
                        {field.kind === "color" && (
                          <input
                            type="color"
                            aria-label={`${field.label} picker`}
                            value={normalizeHexColor(currentValue)}
                            onChange={(event) => handleStyleChange(field.key, event.target.value)}
                          />
                        )}
                        <input
                          type="text"
                          value={currentValue}
                          aria-label={field.label}
                          placeholder={computed[field.key] || ""}
                          spellCheck={false}
                          onChange={(event) => handleStyleChange(field.key, event.target.value)}
                        />
                      </div>
                      {field.kind === "color" && (
                        <div className="mc-browser-design-swatches" role="group" aria-label={`${field.label} swatches`}>
                          {COLOR_SWATCHES.map((swatch) => (
                            <button
                              key={swatch}
                              type="button"
                              className="mc-browser-design-swatch"
                              aria-label={`${field.label} ${swatch}`}
                              title={swatch}
                              style={{ background: swatch === "transparent" ? "repeating-conic-gradient(#ccc 0 25%, #fff 0 50%) 50% / 8px 8px" : swatch }}
                              onClick={() => handleStyleChange(field.key, swatch)}
                            />
                          ))}
                        </div>
                      )}
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

