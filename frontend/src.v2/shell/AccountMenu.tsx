import { useEffect, useState, type CSSProperties, type MouseEvent } from "react";
import { useI18n } from "../i18n";
import type { DesktopPetState } from "../desktop/runtime";
import { desktop } from "../desktop/runtime";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { MenuSourceIcon } from "../lib/menu-source-icons";
import { createSourceIconFactory } from "../lib/source-icon";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { openPreferredWebLink } from "../lib/open-preferred-target";
import { resolveWebLinkClickDisposition } from "../lib/shortcut-navigation";
import { pushToast } from "../overlays/ToastContainer";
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

// aQvR → bVeK → o5rU/Eg8l: the registered native 16px destination artwork.
const profileLinkIcon = createSourceIconFactory({
  "open-link-light-16": {
    "viewBox": "0 0 16 16",
    "body": "<path d=\"M6.6625 2.475c0.3 0 0.525 0.2375 0.525 0.525 0 0.2875-0.225 0.525-0.525 0.525h-1.325c-1 0-1.8125 0.8125-1.8125 1.8125v5.325c0 1 0.8125 1.8125 1.8125 1.8125h5.325c1 0 1.8125-0.8125 1.8125-1.8125v-1.325c0-0.3 0.2375-0.525 0.525-0.525 0.2875 0 0.525 0.225 0.525 0.525v1.325c0 1.5875-1.275 2.8625-2.8625 2.8625h-5.325c-1.5875 0-2.8625-1.275-2.8625-2.8625v-5.325c0-1.5875 1.275-2.8625 2.8625-2.8625h1.325z\" fill=\"currentColor\"/> <path d=\"M13.4125 1.8125c0.425 0 0.775 0.35 0.775 0.775l0 3.2875c0 0.2875-0.2375 0.525-0.525 0.525-0.3 0-0.525-0.2375-0.525-0.525v-2.2625l-3.925 3.925c-0.2 0.2-0.5375 0.2-0.7375 0-0.2125-0.2125-0.2125-0.5375 0-0.75l3.925-3.925h-2.275c-0.2875 0-0.525-0.225-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h3.2875z\" fill=\"currentColor\"/>"
  },
  "globe-light-16": {
    "viewBox": "0 0 16 16",
    "body": "<path d=\"M8 1.475c3.6 0 6.525 2.925 6.525 6.525 0 3.6-2.925 6.525-6.525 6.525-3.6 0-6.525-2.925-6.525-6.525 0-3.6 2.925-6.525 6.525-6.525zM5.875 8.525c0.05 1.3875 0.325 2.6125 0.725 3.5 0.2125 0.5125 0.475 0.8875 0.725 1.125 0.25 0.2375 0.475 0.325 0.675 0.325 0.2 0 0.425-0.0875 0.675-0.325 0.25-0.2375 0.5125-0.6125 0.725-1.125 0.4-0.8875 0.675-2.1125 0.725-3.5h-4.25zM2.55 8.525c0.2 2.075 1.55 3.8 3.4 4.55-0.1125-0.1875-0.2125-0.4-0.3125-0.625-0.4625-1.0375-0.7625-2.4125-0.8125-3.925h-2.275zM11.175 8.525c-0.05 1.5125-0.35 2.8875-0.8125 3.925-0.1 0.225-0.2 0.4375-0.3125 0.625 1.85-0.75 3.2-2.475 3.4-4.55h-2.275zM5.95 2.925c-1.85 0.75-3.2 2.475-3.4 4.55h2.275c0.05-1.5125 0.35-2.8875 0.8125-3.925 0.1-0.225 0.2-0.4375 0.3125-0.625zM8 2.525c-0.2 0-0.425 0.0875-0.675 0.325-0.25 0.2375-0.5125 0.6125-0.725 1.125-0.4 0.8875-0.675 2.1125-0.725 3.5h4.25c-0.05-1.3875-0.325-2.6125-0.725-3.5-0.2125-0.5125-0.475-0.8875-0.725-1.125-0.25-0.2375-0.475-0.325-0.675-0.325zM10.05 2.925c0.1125 0.1875 0.2125 0.4 0.3125 0.625 0.4625 1.0375 0.7625 2.4125 0.8125 3.925h2.275c-0.2-2.075-1.55-3.8-3.4-4.55z\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" fill=\"currentColor\"/>"
  }
});
const ProfileExternalLinkIcon = profileLinkIcon(["open-link-light-16"]);
const ProfileBrowserLinkIcon = profileLinkIcon(["globe-light-16"]);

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
export function AccountRailAvatar(_props: { size?: number } = {}) {
  return <MenuSourceIcon kind="settings" />;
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
    ? ProfileBrowserLinkIcon : ProfileExternalLinkIcon;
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
      shortcut: effectivePetState.miniOpen ? undefined : formatShortcutForDisplay(["Alt+Space"]),
      onClick: () => {
        void resolvedPets.update({ petVisible: !effectivePetState.miniOpen }).catch(error => pushToast(String(error), "error"));
      },
    });
  }
  items.push({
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
        rightIcon: <LinkDestinationIcon size={16} className="mc-profile-link-icon" data-no-autosize="true" aria-hidden="true" />,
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
