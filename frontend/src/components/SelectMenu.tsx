import { Children, isValidElement, useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, KeyboardEvent, OptionHTMLAttributes, ReactElement, ReactNode } from "react";
import { Check, ChevronDown, Search } from "../lib/icons";
import { MenuControlSourceIcon } from "../lib/menu-control-source-icons";
import { synchronizeVisibleSpin } from "./loading-animation";
import { GoalLoadingIcon } from "../composer/goal-source-icons";
import { usePanelVisible } from "../shell/panel-visibility";
import { useI18n } from "../i18n";
import "./select-menu.css";

type SelectOption = {
  value: string;
  label: string;
  title?: string;
  disabled: boolean;
  group?: string;
  separatorBefore?: boolean;
};

type SelectMenuProps = ({
  multiple?: false;
  /** Plain menu commands can display the current value with a checkmark. */
  itemRole?: "option" | "menuitem" | "menuitemradio";
  value: string;
  onValueChange: (value: string) => void;
} | {
  multiple: true;
  value: readonly string[];
  onValueChange: (value: string[]) => void;
}) & {
  /** A radio menu may also use the regular settings button (QyE3.vg). */
  triggerChevron?: "regular" | "toolbar";
  menuCheckIcon?: "menuCheck" | "menuCheckMedium";
  selectedLabel?: string;
  selectedDescription?: string;
  optionActions?: Readonly<Record<string, () => void>>;
  onOpen?: () => void;
  /** Non-option messages rendered after the actual menu options. */
  status?: ReactNode;
  children: ReactNode;
  ariaLabel: string;
  ariaDescribedBy?: string;
  id?: string;
  title?: string;
  disabled?: boolean;
  loading?: boolean;
  className?: string;
  popoverClassName?: string;
  popoverMargin?: number;
  style?: CSSProperties;
  menuMaxHeight?: number | "viewport";
  menuTitle?: string;
  optionListMaxHeight?: number;
  menuWidth?: number;
  sideOffset?: number;
  align?: "start" | "end";
  hideTriggerIcon?: boolean;
  renderOptionIcon?: (value: string) => ReactNode;
  optionDescriptions?: Readonly<Record<string, string>>;
  search?: {
    placeholder: string;
    actionValue: string;
    matches: (value: string, query: string) => boolean;
  };
};

const nodeText = (node: ReactNode): string => Children.toArray(node)
  .map((item) => typeof item === "string" || typeof item === "number" ? String(item) : "")
  .join("")
  .trim();

const optionsFromChildren = (children: ReactNode, group?: string, groupDisabled = false): SelectOption[] => {
  const options: SelectOption[] = [];
  let separatorBefore = false;
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    if (child.type === "hr") { separatorBefore = true; return; }
    if (child.type === "optgroup") {
      const props = child.props as { label?: string; disabled?: boolean; children?: ReactNode };
      const grouped = optionsFromChildren(props.children, String(props.label || "").trim() || undefined, Boolean(props.disabled));
      if (grouped.length > 0) { grouped[0].separatorBefore ||= separatorBefore; separatorBefore = false; }
      options.push(...grouped);
      return;
    }
    if (child.type !== "option") return;
    const option = child as ReactElement<OptionHTMLAttributes<HTMLOptionElement>>;
    options.push({
      value: String(option.props.value ?? ""),
      label: nodeText(option.props.children) || String(option.props.value ?? ""),
      title: option.props.title,
      disabled: groupDisabled || Boolean(option.props.disabled),
      group,
      separatorBefore,
    });
    separatorBefore = false;
  });
  return options;
};

function SelectMenuLoadingIndicator() {
  const element = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => synchronizeVisibleSpin(element.current!), []);
  return (
    <span
      ref={element}
      className="mc-select-trigger-loading animate-spin"
      data-loading-indicator=""
      aria-hidden="true"
    >
      <GoalLoadingIcon size={12} />
    </span>
  );
}

// 49173 k26l.PopperContent → tILS.l observes layout shifts without
// polling each animation frame. ResizeObserver alone misses a translated row.
function followAnchor(trigger: HTMLButtonElement, place: () => void) {
  if (typeof IntersectionObserver !== "function") return;
  const root = trigger.ownerDocument.documentElement;
  let observer: IntersectionObserver | undefined;
  const watch = (threshold = 1) => {
    observer?.disconnect();
    const { left, top, width, height } = trigger.getBoundingClientRect();
    const rootMargin = [top, root.clientWidth - left - width, root.clientHeight - top - height, left]
      .map(inset => `${-Math.floor(inset)}px`).join(" ");
    observer = new IntersectionObserver(([entry], source) => {
      if (source !== observer || !entry) return;
      const next = trigger.getBoundingClientRect();
      if (next.left !== left || next.top !== top || next.width !== width || next.height !== height) {
        place();
        watch();
      } else if (entry.intersectionRatio < threshold) {
        // The anchor may already be clipped by its scroll container.
        watch(entry.intersectionRatio);
      } else if (threshold < 1 && entry.intersectionRatio === 1) {
        watch();
      }
    }, { root: trigger.ownerDocument, rootMargin, threshold });
    observer.observe(trigger);
  };
  const watchViewport = () => watch();
  watch();
  window.addEventListener("resize", watchViewport);
  return () => {
    window.removeEventListener("resize", watchViewport);
    observer?.disconnect();
    observer = undefined;
  };
}

export const SelectMenu = (props: SelectMenuProps) => {
  const {
    value,
    multiple = false,
    selectedLabel,
    selectedDescription,
    optionActions,
    onOpen,
    status,
    children,
    ariaLabel,
    ariaDescribedBy,
    id,
    title,
    disabled = false,
    loading = false,
    className = "",
    popoverClassName = "",
    popoverMargin = 0,
    style,
    menuMaxHeight = 280,
    menuTitle,
    optionListMaxHeight,
    menuWidth,
    sideOffset: requestedSideOffset,
    align = "start",
    renderOptionIcon,
    optionDescriptions,
    search,
  } = props;
  const effectiveDisabled = disabled || loading;
  const visible = usePanelVisible();
  const { t } = useI18n();
  const [expanded, setOpen] = useState(false);
  const open = expanded && visible;
  const [position, setPosition] = useState({ left: 0, top: 0, width: 0, maxHeight: menuMaxHeight === "viewport" ? undefined : menuMaxHeight, above: false });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeSearchValue, setActiveSearchValue] = useState<string>();
  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };
  const openedByKeyboard = useRef(false);
  const [pressedItems] = useState(() => new WeakSet<HTMLButtonElement>());
  const typeahead = useRef({ value: "", time: 0 });
  const menuId = useId();
  const options = useMemo(() => optionsFromChildren(children), [children]);
  const settingsSelect = className.split(/\s+/).includes("settings-select");
  const selected = typeof value === "string" ? options.find((option) => option.value === value) : undefined;
  const selectedText = selectedLabel ?? selected?.label;
  const itemRole = props.multiple ? "menuitemcheckbox" : search ? "option" : props.itemRole ?? "option";
  const radioMenu = itemRole === "menuitemradio";
  const toolbarChevron = props.triggerChevron ? props.triggerChevron === "toolbar" : radioMenu;
  // 49173 G6yb.CheckboxItem shares the MenuContent keyboard and placement
  // behavior with RadioItem. The 17px checkmark renders in a 16px icon slot.
  const checkboxMenu = multiple && settingsSelect;
  const commandMenu = radioMenu || checkboxMenu || itemRole === "menuitem";
  const checkIcon = radioMenu || checkboxMenu ? "radioCheck" : commandMenu ? props.menuCheckIcon ?? "menuCheck" : "check";
  const settingsMenu = settingsSelect && commandMenu && !search;
  const popupRole = search ? "dialog" : multiple || commandMenu ? "menu" : "listbox";
  const optionSelector = multiple || commandMenu ? '[role^="menuitem"]' : '[role="option"]';
  const actionOption = search && options.find(option => option.value === search.actionValue);
  const menuOptions = search ? options.filter(option => option.value !== search.actionValue && search.matches(option.value, searchQuery)) : options;
  const enabledOptions = menuOptions.filter((option) => !option.disabled);
  const activeSearchOption = search && activeSearchValue !== search.actionValue
    ? enabledOptions.find(option => option.value === activeSearchValue) ?? enabledOptions[0] : undefined;
  const optionId = (option: SelectOption) => `${menuId}-option-${options.indexOf(option)}`;

  useEffect(() => {
    if (effectiveDisabled || !visible) setOpen(false);
  }, [effectiveDisabled, visible]);

  useEffect(() => {
    if (!open) return undefined;
    const close = (event: PointerEvent) => {
      const path = event.composedPath();
      if (!path.includes(rootRef.current!) && !path.includes(menuRef.current!)) closeMenu();
    };
    // 182679 MenuContent dismisses on focus outside, not a blur with no new target.
    const closeOnOutsideFocus = (event: FocusEvent) => {
      if (!event.composedPath().includes(menuRef.current!)) closeMenu();
    };
    const handleDocumentEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      const activeEl = document.activeElement;
      const activeModal = activeEl instanceof Element ? activeEl.closest('[role="dialog"][aria-modal="true"]') : null;
      const hostModal = rootRef.current?.closest('[role="dialog"][aria-modal="true"]') ?? null;
      if (activeModal && activeModal !== hostModal && !(menuRef.current && activeModal.contains(menuRef.current))) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      closeMenu(true);
    };
    const closeOnViewportChange = () => setOpen(false);
    const closeOnScroll = (event: Event) => { if (!event.composedPath().includes(menuRef.current!)) setOpen(false); };
    if (settingsMenu) document.addEventListener("focusin", closeOnOutsideFocus);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", handleDocumentEscape, true);
    if (!settingsSelect) {
      window.addEventListener("resize", closeOnViewportChange);
      window.addEventListener("scroll", closeOnScroll, true);
    }
    return () => {
      document.removeEventListener("focusin", closeOnOutsideFocus);
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", handleDocumentEscape, true);
      window.removeEventListener("resize", closeOnViewportChange);
      window.removeEventListener("scroll", closeOnScroll, true);
    };
  }, [open, settingsSelect, settingsMenu]);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = triggerRef.current!.getBoundingClientRect();
      const menu = menuRef.current!;
      const sideOffset = requestedSideOffset ?? (settingsSelect ? 2 : 6);
      // MrQ5 bounds an uncapped menu by the viewport and the space on its chosen side.
      const limit = menuMaxHeight === "viewport" ? Math.max(0, window.innerHeight - 16) : menuMaxHeight;
      const margin = popoverMargin * 2;
      const inset = menuMaxHeight === "viewport" ? 12 - margin : 14;
      const height = Math.min(menu.scrollHeight + margin, limit);
      const below = window.innerHeight - rect.bottom - inset;
      const above = rect.top - inset;
      const useAbove = below < height && above > below;
      const maxHeight = Math.max(0, Math.min(limit, useAbove ? above : below));
      // Menus size to their contents unless the consumer requests a width.
      const minWidth = Math.min(menuWidth ?? 0, window.innerWidth - 16);
      // G6yb places the floating box at its fractional CSS size and rounds only
      // the final translation. Listboxes can have a scaled entrance transform.
      const bounds = commandMenu ? menu.getBoundingClientRect() : undefined;
      const width = Math.min(Math.max(bounds?.width ?? menu.offsetWidth, minWidth) + margin, window.innerWidth - 16);
      const left = align === "end" ? rect.right - width : rect.left;
      // Codex MrQ5 uses the floating box (including subpixels), not rounded scrollHeight.
      const heightInView = Math.min((bounds?.height ?? menu.scrollHeight) + margin, maxHeight);
      const top = useAbove ? rect.top - sideOffset - heightInView : rect.bottom + sideOffset;
      // Match the desktop floating UI renderer (563538) at fractional device scales.
      const dpr = window.devicePixelRatio || 1;
      const snap = (value: number) => commandMenu ? Math.round(value * dpr) / dpr : value;
      setPosition({ left: snap(Math.max(8, Math.min(left, window.innerWidth - width - 8))),
        top: snap(settingsSelect ? Math.max(8, Math.min(top, window.innerHeight - heightInView - 8)) : top),
        width: minWidth, maxHeight: Math.max(0, maxHeight - margin), above: useAbove });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(triggerRef.current!); observer.observe(menuRef.current!);
    const stopFollowing = settingsMenu ? followAnchor(triggerRef.current!, place) : undefined;
    // Nonmodal settings menus follow their anchor while ancestors scroll;
    // scrolling is not an outside interaction that dismisses them.
    const followScroll = (event: Event) => { if (!event.composedPath().includes(menuRef.current!)) place(); };
    if (settingsSelect) {
      window.addEventListener("resize", place);
      window.addEventListener("scroll", followScroll, true);
    }
    return () => {
      observer.disconnect();
      stopFollowing?.();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", followScroll, true);
    };
  }, [open, menuMaxHeight, menuWidth, popoverMargin, requestedSideOffset, options, align, settingsSelect, settingsMenu, commandMenu]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      if (search) { searchRef.current!.focus({ preventScroll: true }); return; }
      const selectedOption = menuRef.current?.querySelector<HTMLButtonElement>(`${optionSelector}[${multiple || radioMenu ? "aria-checked" : "aria-selected"}="true"]:not(:disabled)`);
      const first = menuRef.current?.querySelector<HTMLButtonElement>(`${optionSelector}:not(:disabled)`);
      if (settingsSelect) (openedByKeyboard.current ? first ?? menuRef.current : menuRef.current)?.focus({ preventScroll: true });
      else (selectedOption ?? first)?.focus();
    });
    return () => { active = false; };
  }, [open, settingsSelect, search, multiple, radioMenu, optionSelector]);
  useEffect(() => {
    // Desktop settings menus focus on open only. A preference refresh can
    // rebuild their options after a blur without moving focus off the body.
    if (!open || settingsMenu) return;
    let active = true;
    queueMicrotask(() => {
      if (!active || !menuRef.current) return;
      const current = document.activeElement;
      if (current && current !== document.body && current !== document.documentElement) return;
      if (search) { searchRef.current?.focus({ preventScroll: true }); return; }
      const selectedOption = menuRef.current.querySelector<HTMLButtonElement>(`${optionSelector}[${multiple || radioMenu ? "aria-checked" : "aria-selected"}="true"]:not(:disabled)`);
      const first = menuRef.current.querySelector<HTMLButtonElement>(`${optionSelector}:not(:disabled)`);
      (selectedOption ?? first ?? menuRef.current).focus({ preventScroll: true });
    });
    return () => { active = false; };
  }, [open, options, search, multiple, radioMenu, optionSelector, settingsMenu]);

  const openMenu = (keyboard = false) => {
    if (effectiveDisabled || !visible) return;
    openedByKeyboard.current = keyboard;
    typeahead.current = { value: "", time: 0 };
    if (search) setActiveSearchValue(undefined);
    setOpen(true);
    if (!open) onOpen?.();
  };

  const selectValue = (nextValue: string) => {
    const action = optionActions?.[nextValue];
    if (action) { closeMenu(true); action(); return; }
    if (props.multiple) {
      props.onValueChange(props.value.includes(nextValue)
        ? props.value.filter(item => item !== nextValue) : [...props.value, nextValue]);
    } else {
      closeMenu(true);
      props.onValueChange(nextValue);
    }
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeMenu(); return; }
    if (event.key === "ArrowDown" || (!commandMenu && event.key === "ArrowUp") || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      openMenu(true);
    }
  };

  const handleOptionKeyDown = (event: KeyboardEvent<HTMLElement>, option?: SelectOption) => {
    if (search && (event.nativeEvent.isComposing || event.keyCode === 229)) return;
    if (event.key === "Tab") {
      if (search) return;
      if (settingsSelect) { event.preventDefault(); return; }
      closeMenu(true); return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (search && event.currentTarget === searchRef.current && event.key === "Enter") {
      event.preventDefault(); event.stopPropagation();
      if (option) selectValue(option.value);
      return;
    }
    if (option && (event.key === "Enter" || (event.key === " " && event.currentTarget !== searchRef.current && (!typeahead.current.value || Date.now() - typeahead.current.time >= 1000)))) {
      event.preventDefault();
      event.stopPropagation();
      selectValue(option.value);
      return;
    }
    if (!search && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      const now = Date.now();
      const value = `${now - typeahead.current.time < 1000 ? typeahead.current.value : ""}${event.key.toLocaleLowerCase()}`;
      typeahead.current = { value, time: now };
      const query = [...value].every(char => char === value[0]) ? value[0] : value;
      const current = enabledOptions.findIndex(item => item.value === option?.value);
      const start = query.length === 1 ? current + 1 : Math.max(0, current);
      const ordered = [...enabledOptions.slice(start), ...enabledOptions.slice(0, start)];
      const match = ordered.find(item => item.label.toLocaleLowerCase().startsWith(query));
      if (match) Array.from(menuRef.current!.querySelectorAll<HTMLButtonElement>(optionSelector))
        .find(item => item.dataset.value === match.value)!.focus({ preventScroll: !settingsSelect });
      return;
    }
    // 182679 MenuContent and RovingFocusGroupItem share the first/last keys.
    if (settingsMenu && option && (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)) return;
    const navigationKey = settingsMenu && event.key === "PageUp" ? "Home"
      : settingsMenu && event.key === "PageDown" ? "End"
      : search && event.ctrlKey && ["n", "j"].includes(event.key) ? "ArrowDown"
      : search && event.ctrlKey && ["p", "k"].includes(event.key) ? "ArrowUp" : event.key;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(navigationKey)) return;
    event.preventDefault();
    event.stopPropagation();
    const current = enabledOptions.findIndex((item) => item.value === (search ? activeSearchOption : option)?.value);
    const nextIndex = navigationKey === "Home" || search && event.metaKey && navigationKey === "ArrowUp"
      ? 0
      : navigationKey === "End" || search && event.metaKey && navigationKey === "ArrowDown"
        ? enabledOptions.length - 1
        : search ? current + (navigationKey === "ArrowDown" ? 1 : -1)
          : current === -1 ? navigationKey === "ArrowUp" ? enabledOptions.length - 1 : 0
          : settingsSelect ? Math.max(0, Math.min(enabledOptions.length - 1, current + (navigationKey === "ArrowDown" ? 1 : -1)))
            : (current + (navigationKey === "ArrowDown" ? 1 : -1) + enabledOptions.length) % enabledOptions.length;
    const nextOption = enabledOptions[nextIndex];
    if (search) { if (nextOption) setActiveSearchValue(nextOption.value); return; }
    Array.from(menuRef.current!.querySelectorAll<HTMLButtonElement>(optionSelector))
      .find((item) => item.dataset.value === nextOption?.value)
      ?.focus();
  };

  let previousGroup = "";
  const renderOption = (option: SelectOption, action = false) => {
    const showGroup = Boolean(option.group && option.group !== previousGroup);
    previousGroup = option.group || "";
    const actionItem = Boolean(optionActions?.[option.value]);
    const active = !actionItem && (typeof value === "string" ? option.value === value : value.includes(option.value));
    const highlighted = action ? option.value === activeSearchValue : option === activeSearchOption;
    return <div key={`${option.group || ""}:${option.value}`} className="mc-select-option-wrap">
      {option.separatorBefore && <div className="mc-select-separator" role="separator"><div /></div>}
      {showGroup && <div className="mc-select-group">{option.group}</div>}
      <button
        id={search ? optionId(option) : undefined}
        type="button"
        role={actionItem && itemRole !== "option" ? "menuitem" : itemRole}
        tabIndex={action ? 0 : -1}
        aria-selected={multiple || commandMenu ? undefined : search ? highlighted : active}
        aria-checked={(multiple || radioMenu) && !actionItem ? active : undefined}
        data-search-active={search && highlighted ? "true" : undefined}
        data-value={option.value}
        title={option.title ?? (commandMenu ? undefined : option.label)}
        className="mc-select-option"
        disabled={option.disabled}
        onPointerMove={search && !option.disabled ? () => setActiveSearchValue(option.value) : undefined}
        onMouseMove={search ? undefined : event => { if (!option.disabled) event.currentTarget.focus({ preventScroll: true }); }}
        onPointerDown={settingsMenu ? event => { pressedItems.add(event.currentTarget); } : undefined}
        onPointerUp={settingsMenu ? event => {
          // 182679 MenuItem: release after dragging from the trigger has no native click.
          if (!event.defaultPrevented && !pressedItems.has(event.currentTarget)) event.currentTarget.click();
        } : undefined}
        onPointerLeave={settingsMenu ? event => {
          // 182679 MenuContent.onItemLeave returns focus to the menu for mouse input.
          if (event.pointerType === "mouse") menuRef.current?.focus();
        } : undefined}
        onClick={() => selectValue(option.value)}
        onKeyDown={event => handleOptionKeyDown(event, option)}
      >
        <span className="mc-select-check" data-visible={active ? "true" : "false"}>{settingsSelect ? <MenuControlSourceIcon icon={checkIcon} size={radioMenu ? 18 : 16} /> : <Check size={14} />}</span>
        <span className="mc-select-option-content">
          {renderOptionIcon && <span className="mc-select-option-icon" aria-hidden="true">{renderOptionIcon(option.value)}</span>}
          {optionDescriptions?.[option.value] ? <span className="mc-select-option-copy">
            <span className="mc-select-option-label">{option.label}</span><small>{optionDescriptions[option.value]}</small>
          </span> : <span className="mc-select-option-label">{option.label}</span>}
        </span>
      </button>
    </div>;
  };
  // Desktop menu content with an outer margin sits in the translated floating box.
  const positionMenu = (content: ReactNode) => popoverMargin ? (
    <div className="mc-select-positioner" style={{ transform: `translate(${position.left}px, ${position.top}px)` }}>
      {content}
    </div>
  ) : content;
  return (
    <div ref={rootRef} className={`mc-select-menu ${className}`.trim()} style={style} data-open={open ? "true" : "false"}
      onBlur={(event) => {
        if (!settingsMenu && !event.currentTarget.contains(event.relatedTarget) && !menuRef.current?.contains(event.relatedTarget)) closeMenu();
      }}
    >
      <select
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-hidden="true"
        tabIndex={-1}
        multiple={multiple}
        value={value}
        disabled={effectiveDisabled}
        onChange={(event) => {
          if (props.multiple) {
            const next = Array.from(event.target.selectedOptions, option => option.value);
            const action = next.find(value => optionActions?.[value]);
            if (action !== undefined) selectValue(action);
            else props.onValueChange(next);
          } else selectValue(event.target.value);
        }}
        className="mc-select-native-proxy"
      >
        {!multiple && typeof value === "string" && !selected && selectedLabel !== undefined && <option value={value}>{selectedLabel}</option>}
        {options.map(option => <option key={`${option.group || ""}:${option.value}`} value={option.value} disabled={option.disabled} title={option.title}>{option.label}</option>)}
      </select>
      <button
        id={id}
        ref={triggerRef}
        type="button"
        className="mc-select-trigger"
        aria-label={t("{label}，当前：{value}", {
          label: ariaLabel,
          value: (selectedDescription ? `${selectedText || t("未选择")}（${selectedDescription}）` : selectedText) || t("未选择"),
        })}
        aria-describedby={ariaDescribedBy}
        aria-busy={loading || undefined}
        aria-expanded={open}
        aria-haspopup={popupRole}
        aria-controls={open ? menuId : undefined}
        title={title || (commandMenu ? undefined : (selectedDescription ? `${selectedText} (${selectedDescription})` : selectedText) || ariaLabel)}
        disabled={effectiveDisabled}
        onPointerDown={event => {
          if (!settingsSelect || event.button !== 0 || event.ctrlKey) return;
          if (open) closeMenu(true);
          else { event.preventDefault(); openMenu(); }
        }}
        onClick={event => { if (!settingsSelect || event.detail === 0) open ? closeMenu() : openMenu(); }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="mc-select-trigger-value">
          {loading && <SelectMenuLoadingIndicator />}
          {selected && !props.hideTriggerIcon && renderOptionIcon && <span className="mc-select-option-icon" aria-hidden="true">{renderOptionIcon(selected.value)}</span>}
          <span className="mc-select-trigger-label">{selectedText || t("请选择")}</span>
          {selectedDescription && <span className="mc-select-trigger-description">{selectedDescription}</span>}
        </span>
        {settingsSelect ? <MenuControlSourceIcon icon={toolbarChevron ? "toolbarChevron" : "chevronDown"} size={toolbarChevron ? 12 : 14} /> : <ChevronDown size={15} aria-hidden="true" />}
      </button>
      {open && createPortal(positionMenu(
        <div
          ref={menuRef}
          id={menuId}
          role={popupRole}
          aria-orientation={commandMenu ? "vertical" : undefined}
          tabIndex={-1}
          aria-label={ariaLabel}
          onKeyDown={event => { if (event.target === event.currentTarget) handleOptionKeyDown(event, activeSearchOption); }}
          className={[
            "mc-select-popover",
            className.split(/\s+/).includes("mc-select-menu-mono") ? "mc-select-menu-mono" : "",
            popoverClassName,
          ].filter(Boolean).join(" ")}
          data-placement={position.above ? "top" : "bottom"}
          data-settings-select={settingsSelect ? "true" : undefined}
          style={{ ...(popoverMargin ? { position: "static", margin: popoverMargin } : { left: position.left, top: position.top }),
            minWidth: position.width, width: menuWidth, maxHeight: position.maxHeight }}
        >
          {menuTitle && <div className="mc-select-title">{menuTitle}</div>}
          {search ? <>
            <div className="mc-select-search">
              <Search size={16} aria-hidden="true" />
              <input ref={searchRef} type="text" role="combobox" aria-label={search.placeholder} aria-expanded="true"
                aria-autocomplete="list" aria-controls={`${menuId}-list`}
                aria-activedescendant={activeSearchOption ? optionId(activeSearchOption) : undefined}
                autoComplete="off" autoCorrect="off" spellCheck={false} placeholder={search.placeholder} value={searchQuery}
                onChange={event => { setSearchQuery(event.target.value); setActiveSearchValue(undefined); }}
                onKeyDown={event => handleOptionKeyDown(event, activeSearchOption)} />
            </div>
            {actionOption && renderOption(actionOption, true)}
            <div id={`${menuId}-list`} role="listbox" aria-label={ariaLabel} className="mc-select-search-options">
              {menuOptions.map(option => renderOption(option))}
            </div>
          </> : optionListMaxHeight !== undefined
            ? <div className="mc-select-options" style={{ maxHeight: optionListMaxHeight }}>{menuOptions.map(option => renderOption(option))}</div>
            : menuOptions.map(option => renderOption(option))}
          {status}
        </div>), document.body
      )}
    </div>
  );
};
