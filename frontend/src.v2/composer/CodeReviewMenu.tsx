import { useEffect, useRef, useState } from "react";
import { LoaderCircle } from "../lib/icons";
import { useI18n } from "../i18n";
import { fetchCodeReviewOptions } from "../protocol/code-review";
import type { CodeReviewOptions } from "../protocol/code-review-types";
import "./CodeReviewMenu.css";

export interface CodeReviewOwner { conversationId?: string; draftId?: string | null; cwd: string; input: string; selectedCommand: string | null; dismissed?: boolean; }

export function CodeReviewMenu({ owner, pending, onClose, onSelect }: {
  owner: CodeReviewOwner; pending: boolean; onClose: () => void;
  onSelect: (mode: "uncommitted" | "base-branch", options: CodeReviewOptions, branch?: string) => void;
}) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const ref = useRef<HTMLDivElement>(null);
  const [options, setOptions] = useState<CodeReviewOptions>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [activeSelection, setActiveSelection] = useState<string | null>(null);
  useEffect(() => {
    if (!pending) setActiveSelection(null);
  }, [pending]);
  useEffect(() => {
    let active = true;
    setOptions(undefined); setError("");
    fetchCodeReviewOptions(owner.conversationId, owner.cwd).then(value => { if (active) setOptions(value); })
      .catch(reason => {
        if (!active) return;
        const msg = (reason instanceof Error ? reason.message : typeof reason === "string" ? reason : String(reason ?? "")).trim();
        setError(msg || (isEn ? "Failed to load branches" : "加载分支列表失败"));
      });
    return () => { active = false; };
  }, [owner, revision, isEn]);
  useEffect(() => {
    const pointer = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const ownerContainer = ref.current?.closest(".composer-container");
      if (ownerContainer && !ownerContainer.contains(event.target as Node)) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); return; }
      if (!["ArrowDown", "ArrowUp", "Home", "End", "Enter"].includes(event.key)) return;
      const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? [])];
      if (!buttons.length) return;
      event.preventDefault(); event.stopPropagation();
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "Enter") { buttons[Math.max(0, index)].click(); return; }
      const next = event.key === "Home" ? 0
        : event.key === "End" ? buttons.length - 1
        : event.key === "ArrowUp" ? (index <= 0 ? buttons.length - 1 : index - 1)
        : (index + 1) % buttons.length;
      buttons[next].focus();
    };
    document.addEventListener("pointerdown", pointer);
    document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("pointerdown", pointer); document.removeEventListener("keydown", key, true); };
  }, [onClose]);
  const fallbackOptions: CodeReviewOptions = options ?? {
    cwd: owner.cwd,
    gitRoot: owner.cwd,
    currentBranch: "",
    branches: [],
    defaultBaseBranch: null,
    comparisonStatus: "expected",
    reason: "default_branch_unavailable",
  };
  const showUncommittedSpinner = pending && (activeSelection === null || activeSelection === "uncommitted");
  return <div ref={ref} className="code-review-menu" role="menu" aria-label={t("代码审阅")} data-code-review-menu>
    {!options && !error ? <div className="code-review-menu-loading"><LoaderCircle size={15} className="animate-spin" />{t("正在加载分支…")}</div>
      : <>
        <button
          type="button"
          role="menuitem"
          disabled={pending}
          data-review-target="uncommitted"
          onClick={() => { setActiveSelection("uncommitted"); onSelect("uncommitted", fallbackOptions); }}
        >
          <span>{t("审阅未提交的更改")}</span>{showUncommittedSpinner && <LoaderCircle size={15} className="animate-spin" />}
        </button>
        <div className="code-review-menu-section">{t("与基础分支比较")}</div>
        {error ? (
          <div className="code-review-menu-error" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => setRevision(value => value + 1)}>{t("重试")}</button>
          </div>
        ) : options ? (
          <>
            {options.comparisonStatus === "expected" && <div className="code-review-menu-section" role="status"
              data-comparison-status={options.comparisonStatus} data-comparison-reason={options.reason}>{t("选择分支")}</div>}
            {options.branches.length === 0 && options.comparisonStatus !== "expected" && (
              <div className="code-review-menu-section" role="status">
                {isEn ? "No other branches available." : "当前仓库没有其他可比较分支。"}
              </div>
            )}
            {options.branches.map(branch => <button
              key={branch}
              type="button"
              role="menuitem"
              disabled={pending}
              data-review-target="base-branch"
              data-review-branch={branch}
              onClick={() => { setActiveSelection(`branch:${branch}`); onSelect("base-branch", options, branch); }}
            >
              <span>{branch}</span>
              {pending && activeSelection === `branch:${branch}` && <LoaderCircle size={15} className="animate-spin" />}
            </button>)}
          </>
        ) : null}
      </>}
  </div>;
}
