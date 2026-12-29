import { useId, useLayoutEffect, useMemo, useState, type KeyboardEvent } from "react";
import { SourceNavigationAddProject, SourceNavigationProjectSearch } from "../components/SourceNavigationButton";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { useI18n } from "../i18n";
import { Check, Folder, X } from "../lib/icons";
import { createNativeTextMatcher } from "../lib/native-text-matcher";
import { projectDisplayLabel, projectWorkspaceRoots } from "../lib/project-registry";
import type { RecentWorkspaceProjection } from "../stores/types";

interface ProjectSearchOptionsProps {
  projects: readonly RecentWorkspaceProjection[];
  selectedPath?: string;
  inProject: boolean;
  onSelect: (project: RecentWorkspaceProjection) => void;
  onCreate: () => void;
  onClear: () => void;
}

// 49173 toDz.ef → bSz9.V and cKy9.u/W. Only path-like queries match parent directories.
function filterProjects(projects: readonly RecentWorkspaceProjection[], term: string) {
  if (!term) return projects;
  const withPaths = /[/\\]/.test(term);
  const score = createNativeTextMatcher(term);
  const normalized = term.normalize("NFC");
  const scoreNormalized = normalized === term ? score : createNativeTextMatcher(normalized);
  const match = (value: string) => score(value) || scoreNormalized(value.normalize("NFC"));
  return projects.map(project => {
    let rank = match(projectDisplayLabel(project));
    if (withPaths) for (const root of projectWorkspaceRoots(project)) rank = Math.max(rank, match(root));
    return { project, rank };
  }).filter(item => item.rank > 0).sort((a, b) => b.rank - a.rank).map(item => item.project);
}

// Codex 26.1218.102019 (49173) webview, toDz.ef → zqfT.G / MzGW.O and BEkd.A / U9EF.
// Keep the active suggestion separate from the workspace checkmark and from DOM focus.
export function ProjectSearchOptions({ projects, selectedPath, inProject, onSelect, onCreate, onClear }: ProjectSearchOptionsProps) {
  const { formatMessage } = useI18n();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState<number | null>(null);
  const term = query.trim();
  const filtered = useMemo(() => filterProjects(projects, term), [projects, term]);
  const last = filtered.length + 1;
  const active = Math.min(highlight ?? 0, last);
  const optionId = (index: number) => `${listId}-${index}`;
  const activeId = optionId(active);
  useLayoutEffect(() => {
    document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  const navigate = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.metaKey) return;
    const key = event.ctrlKey ? event.key.toLowerCase() : event.key;
    let next: number;
    if (key === "ArrowDown" || (event.ctrlKey && (key === "n" || key === "j"))) next = Math.min(active + 1, last);
    else if (key === "ArrowUp" || (event.ctrlKey && (key === "p" || key === "k"))) next = Math.max(active - 1, 0);
    else if (key === "Home") next = 0;
    else if (key === "End") next = last;
    else if (key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      // Empty searches highlight the first action, but require explicit navigation to activate it.
      if (term && !filtered.length && highlight === null) return;
      document.getElementById(activeId)?.click();
      return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
    setHighlight(next);
  };

  const option = (index: number) => ({
    id: optionId(index),
    role: "option",
    tabIndex: -1,
    "aria-selected": index === active,
    onPointerMove: () => setHighlight(index),
  });
  const search = formatMessage({ id: "composer.localCwdDropdown.searchPlaceholder" });
  return <>
    <label>
      <SourceNavigationProjectSearch size={14} aria-hidden="true" />
      <input role="combobox" aria-label={search} aria-autocomplete="list" aria-controls={listId}
        aria-activedescendant={activeId} aria-expanded="true" autoComplete="off" autoCorrect="off"
        spellCheck={false} placeholder={search} value={query} onKeyDown={navigate}
        onChange={event => { setQuery(event.target.value); setHighlight(null); }} />
    </label>
    <div className="composer-project-divider" aria-hidden="true" />
    <div id={listId} role="listbox" tabIndex={-1} aria-label="Suggestions" aria-activedescendant={activeId}
      onMouseDown={event => event.preventDefault()}>
      <div className="composer-project-options">
        {filtered.map((project, index) => <button type="button" key={project.path} {...option(index)}
          title={projectWorkspaceRoots(project).join("\n")} onClick={() => onSelect(project)}>
          <Folder size={16} aria-hidden="true" />
          <span>{projectDisplayLabel(project)}</span>
          {project.path === selectedPath && <Check size={16} className="composer-project-selected" aria-hidden="true" />}
        </button>)}
        {!filtered.length && <p className="composer-project-no-results">{formatMessage({ id: "composer.localCwdDropdown.noProjectsFound" })}</p>}
      </div>
      <div className="composer-project-divider" aria-hidden="true" />
      <div className="composer-project-actions">
        <button type="button" {...option(filtered.length)} onClick={onCreate}>
          <SourceNavigationAddProject size={16} aria-hidden="true" />
          <span>{formatMessage({ id: "composer.localCwdDropdown.newProject" })}</span>
        </button>
        <button type="button" {...option(last)} aria-checked={!inProject} onClick={onClear}>
          <X size={16} aria-hidden="true" />
          <span>{formatMessage({ id: "composer.localCwdDropdown.clearProject" })}</span>
        </button>
      </div>
    </div>
  </>;
}
