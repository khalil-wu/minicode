import { useEffect, useState, type CSSProperties, type MouseEvent } from "react";
import { useI18n } from "../i18n";
import type { DesktopPetState } from "../desktop/runtime";
import { desktop } from "../desktop/runtime";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { MenuSourceIcon } from "../lib/menu-source-icons";
import { MenuControlSourceIcon, menuControlGlyphs } from "../lib/menu-control-source-icons";
import { SlidersHorizontal } from "../lib/icons";
import { openSettings } from "../lib/settings-navigation";
import { BrowserLinkIcon, ExternalLinkIcon } from "../lib/destination-icons";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { openPreferredWebLink } from "../lib/open-preferred-target";
import { resolveWebLinkClickDisposition } from "../lib/shortcut-navigation";
import { pushToast } from "../overlays/ToastContainer";
import { companionShortcut } from "../pets/companion-shortcut";
import { SourcePetIcon } from "../pets/SourcePetIcon";
import { useAppStore } from "../stores";
import "./AccountMenu.css";

// PehK tR/tD. These links use the same preferred browser owner as other web links.
const docsHref = "https://learn.chatgpt.com/docs/quickstart";
const changelogHref = "https://developers.openai.com/codex/changelog";

// PehK tF/tH → Ot7V.PQ: preserve the native primary-modifier tab disposition.
function openProfileHelpLink(href: string, event?: MouseEvent<HTMLButtonElement>) {
  event?.preventDefault();
  const modifiers = event ? {
    ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey,
  } : undefined;
  const disposition = event ? resolveWebLinkClickDisposition(event) : undefined;
  if (disposition) void openPreferredWebLink(href, undefined, modifiers, { disposition });
  else void openPreferredWebLink(href, undefined, modifiers);
}

type DesktopPetsApi = NonNullable<ReturnType<typeof desktop>>["pets"];

export interface ProfileAccountMenuProps {
  position: { x: number; y: number };
  anchor?: HTMLElement;
  returnFocusTo?: HTMLElement;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "end";
  alignOffset?: number;
  style?: CSSProperties;
  pets?: DesktopPetsApi;
  petState?: DesktopPetState;
  onOpenSettings: () => void;
  onClose: () => void;
}

/** Native footer fallback while desktop profile identity is unavailable. */
export function AccountRailAvatar({ size = 18 }: { size?: number } = {}) {
  return <MenuControlSourceIcon icon="gear" size={size} data-menu-source-icon="settings" data-source-icon={menuControlGlyphs.gear.sourceName} />;
}

export function ProfileAccountMenu({
  position,
  anchor,
  returnFocusTo,
  side = "right",
  align = "end",
  alignOffset = 0,
  style,
  pets,
  petState,
  onOpenSettings,
  onClose,
}: ProfileAccountMenuProps) {
  const { t, formatMessage } = useI18n();
  const { preferences } = useDesktopPreferences();
  const LinkDestinationIcon = desktop()?.embeddedBrowser && preferences?.urlOpenTarget === "in-app-browser"
    ? BrowserLinkIcon : ExternalLinkIcon;
  const settingsShortcut = useAppStore(state => state.shortcutBindings.settings);
  const shortcutsShortcut = useAppStore(state => state.shortcutBindings.shortcutHelp);
  const resolvedPets = pets ?? desktop()?.pets;
  const [internalPetState, setInternalPetState] = useState<DesktopPetState | undefined>(petState);
  useEffect(() => {
    if (petState !== undefined || !resolvedPets) return;
    let current = true;
    let receivedState = false;
    const unsubscribe = resolvedPets.onStateChanged(state => {
      receivedState = true;
      if (current) setInternalPetState(state);
    });
    void resolvedPets.getState().then(state => {
      if (current && !receivedState) setInternalPetState(state);
    }).catch(() => {});
    return () => {
      current = false;
      unsubscribe();
    };
  }, [petState, resolvedPets]);
  const effectivePetState = petState ?? internalPetState;
  const items: ContextMenuItem[] = [];

  // PehK t8/t4: the native state owns visibility; the shortcut is only shown when closed.
  if (resolvedPets && effectivePetState) {
    items.push({
      id: "pet",
      label: formatMessage(effectivePetState.miniOpen
        ? { id: "codex.profileFooter.hidePet", defaultMessage: "Hide Pet" }
        : { id: "codex.profileFooter.showPet", defaultMessage: "Show Pet" }),
      icon: <SourcePetIcon active={effectivePetState.miniOpen} />,
      shortcut: effectivePetState.miniOpen ? undefined : companionShortcut(effectivePetState),
      onClick: () => {
        void resolvedPets.update({ petVisible: !effectivePetState.miniOpen }).catch(error => pushToast(String(error), "error"));
      },
    });
  }
  items.push({
    id: "personalization",
    label: t("个性化"),
    icon: <SlidersHorizontal size={16} aria-hidden="true" />,
    onClick: () => openSettings("personalization"),
  }, {
    id: "settings",
    label: formatMessage({ id: "codex.profileDropdown.settingsPage", defaultMessage: "Settings" }),
    icon: <MenuSourceIcon kind="settings" />,
    shortcut: formatShortcutForDisplay(settingsShortcut),
    onClick: onOpenSettings,
  }, { id: "help-separator", label: "", separator: true }, {
    id: "help",
    label: formatMessage({ id: "sidebarHelp.submenu", defaultMessage: "Help" }),
    icon: <MenuSourceIcon kind="help" />,
    alignToParentBottom: true,
    submenuClassName: "mc-profile-help-menu mc-native-profile-help-menu",
    submenu: [
      // PehK tP's non-feed branch; local release notes do not own the native feed.
      {
        id: "whats-new",
        label: formatMessage({ id: "sidebarHelp.whatsNew", defaultMessage: "What's new" }),
        icon: <MenuSourceIcon kind="whats-new" />,
        onClick: event => openProfileHelpLink(changelogHref, event),
      },
      { id: "help-content-separator", label: "", separator: true },
      {
        id: "shortcuts",
        label: formatMessage({ id: "sidebarHelp.keyboardShortcuts", defaultMessage: "Keyboard shortcuts" }),
        icon: <MenuSourceIcon kind="shortcuts" />,
        shortcut: formatShortcutForDisplay(shortcutsShortcut),
        onClick: () => useAppStore.getState().toggleShortcutsHelp(),
      },
      {
        id: "guide",
        label: formatMessage({ id: "sidebarHelp.help", defaultMessage: "User guide" }),
        icon: <MenuSourceIcon kind="guide" />,
        rightIcon: <LinkDestinationIcon size={16} className="mc-profile-link-icon" data-no-autosize="true" aria-hidden="true" />,
        onClick: event => openProfileHelpLink(docsHref, event),
      },
    ],
  });

  // jQg8/PehK require desktop auth/current-account admission for profile and WHAM.
  // CLI account connections and conversation/provider quota caches are separate owners.
  return <ContextMenu
    items={items}
    position={position}
    anchor={anchor}
    returnFocusTo={returnFocusTo}
    side={side}
    align={align}
    alignOffset={alignOffset}
    style={style}
    className="mc-profile-menu-rail mc-native-profile-menu"
    ariaLabel={t("打开个人资料菜单")}
    onClose={onClose}
  />;
}
