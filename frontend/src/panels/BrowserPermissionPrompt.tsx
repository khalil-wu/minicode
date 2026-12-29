import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { BrowserPermissionDecision, BrowserSiteCategory } from "../desktop/runtime";
import { Bell, X } from "../lib/codex-source-icons";
import {
  PermissionBell20, PermissionCamera, PermissionClipboard, PermissionGlobe, PermissionLaptop,
  PermissionLocation, PermissionMicrophone, PermissionShield,
} from "./browser-permission-icons";
import "./BrowserPermissionPrompt.css";

// Codex 26.1218.102019 (49173), webview.asar async/364208.0f8164e4b5.js
// As4T.PermissionPromptView, browser placement. Labels use browser.permission.*
// from keys.9a4479b386f00385 and zh-CN 1d8f3847cbd1412d.
const capabilities = {
  camera: [PermissionCamera, "Use your cameras", "使用你的摄像头"],
  microphone: [PermissionMicrophone, "Use your microphones", "使用你的麦克风"],
  notifications: [PermissionBell20, "Show notifications", "显示通知"],
  geolocation: [PermissionLocation, "Know your location", "获取你的位置信息"],
  "clipboard-read": [PermissionClipboard, "See text and images copied to the clipboard", "查看已复制到剪贴板的文本和图像"],
  localNetwork: [PermissionGlobe, "Access other devices on your local network", "访问本地网络中的其他设备"],
  loopbackNetwork: [PermissionLaptop, "Access other apps and services on this device", "访问此设备上的其他应用和服务"],
  handlers: [PermissionShield, "Open links for a protocol", "打开使用特定协议的链接"],
  mediaKeySystem: [PermissionShield, "Know your device unique identifier", "获知你的设备唯一标识符"],
  automaticDownloads: [PermissionShield, "Download multiple files", "下载多个文件"],
} as const;

export interface PendingSitePermissionPrompt {
  id: string;
  tabId: string;
  origin: string;
  embeddingOrigin?: string;
  categories: BrowserSiteCategory[];
}

export type PermissionDecision = BrowserPermissionDecision;

type Props = {
  prompt: PendingSitePermissionPrompt;
  anchorRef: RefObject<HTMLDivElement | null>;
  english: boolean;
  onRespond: (decision: PermissionDecision) => Promise<boolean>;
};

function capability(name: string) {
  return Object.hasOwn(capabilities, name)
    ? capabilities[name as keyof typeof capabilities]
    : [PermissionShield, `Use ${name}`, `使用 ${name}`] as const;
}

const siteName = (origin: string) => origin.replace(/^https:\/\//, "");
const interactionDelay = 500;

export function BrowserPermissionPrompt({ prompt, anchorRef, english, onRespond }: Props) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const dialogId = useId();
  const titleId = useId();
  const descriptionId = useId();
  const readyAt = useRef(Infinity);
  const guardTimer = useRef<number | undefined>(undefined);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const requested = prompt.categories;
  const TriggerIcon = requested.length !== 1 ? PermissionShield
    : requested[0] === "notifications" ? Bell : capability(requested[0])[0];
  const label = english ? `Website permission request from ${prompt.origin}` : `来自 ${prompt.origin} 的网站权限请求`;
  // Electron supports a stored site decision (allow/block), an in-document
  // grant (allow-once) and a dismissal that leaves site settings unchanged.
  const actions = [
    ["allow", "allow-always", english ? "Allow while visiting the site" : "访问此网站期间允许"],
    ["allow-once", "allow-once", english ? "Allow this time" : "本次允许"],
    ["block", "block", english ? "Never allow" : "永不允许"],
  ] as const;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const anchor = anchorRef.current ?? triggerRef.current?.closest<HTMLElement>(".mc-browser-toolbar");
    if (!dialog || !anchor) return;
    const position = () => {
      const bounds = anchor.getBoundingClientRect();
      const width = dialog.getBoundingClientRect().width;
      dialog.style.left = Math.max(8, Math.min(innerWidth - width - 8, bounds.left + (bounds.width - width) / 2)) + "px";
      const top = Math.max(8, bounds.bottom - 8);
      dialog.style.top = top + "px";
      dialog.style.maxHeight = Math.max(0, innerHeight - top - 8) + "px";
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(anchor);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
    };
  }, [anchorRef]);

  // Match the native focus guard. An incoming permission must not inherit a
  // click or repeated keystroke intended for the underlying browser surface.
  const guard = (focused: boolean) => {
    window.clearTimeout(guardTimer.current);
    setReady(false);
    readyAt.current = focused ? performance.now() + interactionDelay : Infinity;
    if (focused) guardTimer.current = window.setTimeout(() => setReady(true), interactionDelay);
  };
  useLayoutEffect(() => {
    let focused = true;
    guard(focused);
    const unsubscribe = window.__MINICODE_RUNTIME__?.desktop?.windowControls?.onStateChanged?.(state => {
      if (state.isFocused === focused) return;
      focused = state.isFocused;
      guard(focused);
    });
    return () => { window.clearTimeout(guardTimer.current); unsubscribe?.(); };
  }, []);

  const respond = async (decision: PermissionDecision) => {
    if (submitting.current) return;
    if (decision !== "dismiss") {
      if (readyAt.current === Infinity) return;
      const tooSoon = performance.now() < readyAt.current;
      guard(true);
      if (tooSoon) return;
    }
    submitting.current = true;
    setBusy(true);
    setFailed(false);
    try {
      if (!await onRespond(decision)) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      void respond("dismiss");
    };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  });

  return <>
    <button ref={triggerRef} type="button" className="mc-browser-permission-trigger"
      aria-label={label} aria-controls={dialogId} aria-haspopup="dialog" aria-expanded
      data-browser-sidebar-skip-address-commit="true" disabled={busy}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => { event.stopPropagation(); void respond("dismiss"); }}>
      <TriggerIcon aria-hidden="true" size={16} />
    </button>
    {createPortal(<div role="dialog" id={dialogId} ref={dialogRef} tabIndex={-1}
      data-testid="browser-permission-prompt" data-permission-request={prompt.id}
      aria-labelledby={titleId} aria-describedby={descriptionId}
      className="mc-browser-permission-prompt" onClick={event => event.stopPropagation()}
      onKeyDown={event => { if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault(); }}>
      <div className="mc-permission-body">
        <div className="mc-permission-header">
          <div id={titleId}><span><bdi>{siteName(prompt.origin)}</bdi>{english ? " wants to" : " 想要"}</span></div>
          <button type="button" aria-label={english ? "Close permission request" : "关闭权限请求"}
            disabled={busy} onClick={() => void respond("dismiss")}><X size={16} aria-hidden="true" /></button>
        </div>
        {prompt.embeddingOrigin && prompt.embeddingOrigin !== prompt.origin && <>
          {english ? "Embedded in " : "嵌入在 "}<bdi>{siteName(prompt.embeddingOrigin)}</bdi>{english ? "" : " 中"}
        </>}
        <div id={descriptionId} className="mc-permission-requests"><ul>
          {requested.map(name => {
            const [Icon, en, zh] = capability(name);
            return <li key={name}><Icon aria-hidden="true" size={20} /><div>{english ? en : zh}</div></li>;
          })}
        </ul></div>
        {failed && <p role="alert">{english ? "Couldn’t send your choice. Try again" : "未能发送你的选择，请重试。"}</p>}
        <div className="mc-permission-actions">
          {actions.map(([decision, id, text]) => <button type="button" key={decision}
            disabled={busy} aria-disabled={!ready || busy} data-testid={`browser-permission-${id}`} onClick={() => void respond(decision)}>{text}</button>)}
        </div>
      </div>
    </div>, document.body)}
  </>;
}
