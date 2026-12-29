import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Eye, EyeOff, Globe2, MoreHorizontal, Search, X } from "../lib/icons";
import { XmarkCircleFill } from "../lib/codex-source-icons";
import { desktop, type BrowserContact, type BrowserContactSettings, type BrowserPersonalDataState, type BrowserSavedPassword } from "../desktop/runtime";
import { useI18n, type Translate } from "../i18n";
import { isImeComposingEvent, useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { ContextMenu } from "../components/ContextMenu";
import { registerActiveSurfaceUndoHandler } from "../composer/composer-edit-history";
import { BrowserSiteSettings, type SiteBreadcrumb } from "./BrowserSiteSettings";
import type { BrowserSitePage } from "./browser-site-navigation";
import {
  getContactAddressFormat,
  getContactCountryOptions,
} from "./browser-contact-countries";

type ManagementSection = "passwords" | "contacts" | "sites";
type PersonalDataErrorField = "origin" | "username" | "password" | "note" | "fullName" | "email" | null;
type PasswordOriginIssue = "invalid_url" | "unsupported_protocol" | "url_credentials";

const PASSWORD_NOTE_WARNING_CHARACTER_COUNT = 900;
const PASSWORD_NOTE_MAX_CHARACTER_COUNT = 1000;
const PASSWORD_UNDO_TOAST_DURATION_MS = 5000;
const CONTACT_PHONE_MAX_LENGTH = 1000;

const EMPTY_CONTACT: BrowserContact = { id: "", fullName: "", organization: "", addressLine1: "", addressLine2: "", city: "", region: "", postalCode: "", country: "", email: "", phone: "" };
const CONTACT_FIELDS = [
  ["fullName", "姓名"], ["organization", "公司"], ["addressLine1", "地址行 1"], ["addressLine2", "地址行 2"],
  ["city", "城市"], ["region", "省/州"], ["postalCode", "邮政编码"], ["country", "国家或地区"], ["email", "电子邮箱"], ["phone", "电话号码"],
] as const;
const CONTACT_SUMMARY_ORDER: Array<keyof Omit<BrowserContact, "id">> = [
  "fullName", "email", "addressLine1", "phone", "organization", "addressLine2", "city", "region", "postalCode", "country",
];
const CONTACT_EMAIL_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function contactSummaryLabel(item: BrowserContact): string {
  for (const field of CONTACT_SUMMARY_ORDER) {
    const value = typeof item[field] === "string" ? item[field].trim() : "";
    if (value) return value;
  }
  return "";
}

function contactSummarySublabel(item: BrowserContact, primary: string): string {
  const standard = [item.addressLine1, item.city, item.email, item.phone].filter(Boolean).join(" · ");
  if (standard) return standard;
  return [item.organization, item.addressLine2, item.region, item.postalCode, item.country]
    .filter(value => Boolean(value) && value !== primary)
    .join(" · ");
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.closest('[contenteditable]:not([contenteditable="false"])')) return true;
  const tag = target.tagName.toLowerCase();
  if (tag === "textarea" || tag === "select") return true;
  if (tag !== "input") return false;
  const type = (target as HTMLInputElement).type.toLowerCase();
  return !["button", "submit", "reset", "checkbox", "radio", "file", "range", "color"].includes(type);
}

function normalizePasswordDraft(item: BrowserSavedPassword): BrowserSavedPassword {
  return {
    id: item.id,
    origin: item.origin,
    username: item.username,
    password: item.password,
    note: typeof item.note === "string" ? item.note : "",
  };
}

function normalizeSavedPasswordOrigin(origin: string): string {
  try {
    return new URL(origin.trim()).origin;
  } catch {
    return origin.trim();
  }
}

function formatPasswordSiteLabel(origin: string): string {
  try {
    return new URL(origin.trim()).host || origin.trim();
  } catch {
    return origin.trim();
  }
}

function safePasswordSiteHref(origin: string): string | undefined {
  try {
    const trimmed = origin.trim();
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function isValidContactEmail(email: string, input?: HTMLInputElement | null): boolean {
  return !input?.validity?.typeMismatch && CONTACT_EMAIL_RE.test(email);
}

const IPC_ERROR_PREFIX_RE = /^(?:(?:[A-Za-z]*Error:\s*)?Error invoking remote method '[^']+':\s*)+(?:[A-Za-z]*Error:\s*)?/i;

function stripElectronIpcPrefix(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason ?? "");
  const withoutStack = raw.split(/\r?\n\s+at\s+/)[0].trim();
  const stripped = withoutStack
    .replace(IPC_ERROR_PREFIX_RE, "")
    .replace(/^(?:Error|TypeError|RangeError):\s*/i, "")
    .trim();
  if (/minicode:browserPersonalData|Error invoking remote method/i.test(stripped)) return "";
  return stripped;
}

function isStorageUnavailable(reason: unknown) {
  return /secure storage is unavailable/i.test(stripElectronIpcPrefix(reason));
}

function classifyPasswordOriginIssue(origin: string): PasswordOriginIssue | null {
  let parsed: URL;
  try {
    parsed = new URL(origin.trim());
  } catch {
    return "invalid_url";
  }
  if (!["http:", "https:"].includes(parsed.protocol)) return "unsupported_protocol";
  if (parsed.username || parsed.password) return "url_credentials";
  return null;
}

function isLocalOrIpHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost"
    || normalized.endsWith(".localhost")
    || normalized.includes(":")
    || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(normalized);
}

function websiteNeedsTldSuggestion(rawWebsite: string): boolean {
  try {
    const parsed = new URL(rawWebsite.trim());
    const hostname = parsed.hostname;
    if (!hostname) return true;
    if (isLocalOrIpHostname(hostname)) return false;
    return !hostname.includes(".");
  } catch {
    return !rawWebsite.includes(".");
  }
}

function originIssueMessage(issue: PasswordOriginIssue, t: Translate): string {
  switch (issue) {
    case "unsupported_protocol":
      return t("网站地址仅支持 http:// 或 https:// 协议。");
    case "url_credentials":
      return t("网站地址不能包含用户名或密码。");
    case "invalid_url":
      return t("请输入有效的 HTTP 或 HTTPS 网站地址。");
  }
}

function formatPersonalDataError(
  reason: unknown,
  t: Translate,
  context: { scope: "save" | "action"; origin?: string; hasOrigin?: boolean; isEdit?: boolean },
): { field: PersonalDataErrorField; message: string } {
  console.warn("[browser-personal-data]", reason);
  const detail = stripElectronIpcPrefix(reason);

  if (/already exists/i.test(detail)) {
    return { field: context.isEdit ? "username" : "origin", message: t("该网站和用户名已保存过密码。") };
  }
  if (/1000 characters or fewer/i.test(detail)) {
    return { field: "note", message: t("备注不能超过 {max} 个字符。", { max: PASSWORD_NOTE_MAX_CHARACTER_COUNT }) };
  }
  if (/Password note must be text/i.test(detail)) {
    return { field: "note", message: t("备注必须是文本。") };
  }
  if (/no removed password to restore/i.test(detail)) {
    return { field: null, message: t("没有可撤销的已删除密码。") };
  }
  if (/without URL credentials/i.test(detail)) {
    const inferred = context.origin ? classifyPasswordOriginIssue(context.origin) : null;
    if (inferred === "unsupported_protocol" || inferred === "url_credentials") {
      return { field: "origin", message: originIssueMessage(inferred, t) };
    }
    return { field: "origin", message: t("网站地址仅支持 http:// 或 https://，且不能包含用户名或密码。") };
  }
  if (/must use HTTP or HTTPS/i.test(detail)) {
    return { field: "origin", message: t("网站地址仅支持 http:// 或 https:// 协议。") };
  }
  if (/valid HTTP or HTTPS website URL|Invalid URL/i.test(detail)) {
    return { field: "origin", message: t("请输入有效的 HTTP 或 HTTPS 网站地址。") };
  }
  if (/Enter a website and password/i.test(detail)) {
    return { field: context.hasOrigin === false ? "origin" : "password", message: t("请输入网站地址和密码。") };
  }
  if (/secure storage is unavailable/i.test(detail)) {
    return { field: null, message: t("操作系统安全存储不可用，无法保存更改。") };
  }
  if (/saved password no longer exists/i.test(detail)) {
    return { field: null, message: t("该已保存密码已不存在，请刷新列表后重试。") };
  }
  if (/saved contact no longer exists/i.test(detail)) {
    return { field: null, message: t("该联系信息已不存在，请刷新列表后重试。") };
  }
  if (/Enter contact information/i.test(detail)) {
    return { field: "fullName", message: t("请至少填写一项联系信息。") };
  }
  if (/valid email address/i.test(detail)) {
    return { field: "email", message: t("请输入有效的电子邮箱地址。") };
  }
  if (/Contact fields must contain text/i.test(detail)) {
    return { field: "fullName", message: t("联系信息字段格式无效。") };
  }

  if (context.scope === "save") {
    return {
      field: null,
      message: detail ? t("未能保存更改：{detail}", { detail }) : t("未能保存更改，请稍后重试。"),
    };
  }
  return {
    field: null,
    message: detail ? t("操作未完成：{detail}", { detail }) : t("操作未完成，请稍后重试。"),
  };
}

export function BrowserPersonalDataSettings(props: { section: ManagementSection; active: boolean; breadcrumb: SiteBreadcrumb; sitePage?: BrowserSitePage }) {
  return props.section === "sites" ? <BrowserSiteSettings active={props.active} breadcrumb={props.breadcrumb} page={props.sitePage} /> : <BrowserPersonalDataManagement section={props.section} active={props.active} breadcrumb={current => props.breadcrumb(current)} />;
}

function BrowserPersonalDataManagement({ section, active, breadcrumb }: { section: "passwords" | "contacts"; active: boolean; breadcrumb: (current: string) => ReactNode }) {
  const { locale, t, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<BrowserPersonalDataState | BrowserContactSettings | { available: false }>();
  const accessRevision = useRef(0);
  const contacts = status?.available && "contacts" in status ? status.contacts : [];
  const savedPasswords = status?.available && "items" in status ? status.items : [];
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [openingPassword, setOpeningPassword] = useState(false);
  const passwordRead = useRef<symbol | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const firstPasswordButtonRef = useRef<HTMLButtonElement | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const unavailableRef = useRef<HTMLParagraphElement>(null);
  const editorReturnFocusRef = useRef<HTMLElement | null>(null);
  const menuId = useId();
  const wasOpeningPassword = useRef(false);
  const busyRef = useRef(false);
  const undoInFlightRef = useRef(false);
  const undoTokensRef = useRef<Array<{ token?: string }>>([]);
  const toastTimerRef = useRef<number | null>(null);
  const undoSeqRef = useRef(0);
  const prevRenderedPasswordCountRef = useRef<number | null>(null);
  const searchAnnouncementSeqRef = useRef(0);
  const editorReturnFocusTargetRef = useMemo<RefObject<HTMLElement | null>>(() => ({
    get current() {
      const primary = editorReturnFocusRef.current;
      if (primary && document.body.contains(primary) && !("disabled" in primary && Boolean((primary as HTMLButtonElement).disabled))) {
        return primary;
      }
      const fallback = addButtonRef.current;
      if (fallback && document.body.contains(fallback) && !fallback.disabled) {
        return fallback;
      }
      return unavailableRef.current;
    },
  }), []);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [passwordDetails, setPasswordDetails] = useState<BrowserSavedPassword | null>(null);
  const [passwordDraft, setPasswordDraft] = useState<BrowserSavedPassword | null>(null);
  const [contactDraft, setContactDraft] = useState<BrowserContact | null>(null);
  const [contactToDelete, setContactToDelete] = useState<BrowserContact | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLButtonElement; gesture: "pointer" | "keyboard"; id: string } | null>(null);
  const [hasUndoablePassword, setHasUndoablePassword] = useState(false);
  const [passwordUndoToast, setPasswordUndoToast] = useState<{ id: number; token?: string } | null>(null);
  const [searchAnnouncement, setSearchAnnouncement] = useState<{ id: number; count: number } | null>(null);

  busyRef.current = busy;

  useEffect(() => () => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    setOpeningPassword(false);
    if (!active) {
      setMenu(null);
      setStatus(undefined);
      setPasswordDetails(null);
    }
    return () => { accessRevision.current++; passwordRead.current = null; };
  }, [active, section]);

  const storageDenied = useCallback(() => {
    accessRevision.current++;
    passwordRead.current = null;
    setOpeningPassword(false);
    setStatus({ available: false });
    setLoading(false);
    setQuery("");
    setError("");
    setMenu(null);
    setPasswordDetails(null);
    // Never redisplay a stored record after revocation. A new, unsaved draft
    // belongs to the user and is still available to correct or dismiss.
    setPasswordDraft(draft => draft?.id ? null : draft);
    setContactDraft(draft => draft?.id ? null : draft);
    setContactToDelete(null);
    setPasswordUndoToast(null);
    setSearchAnnouncement(null);
    undoTokensRef.current = [];
    setHasUndoablePassword(false);
  }, []);

  useLayoutEffect(() => {
    if (!active || status?.available !== false || passwordDraft || contactDraft) return;
    if (!document.activeElement || document.activeElement === document.body) {
      unavailableRef.current?.focus({ preventScroll: true });
    }
  }, [active, status, passwordDraft, contactDraft]);

  useEffect(() => {
    setPasswordDetails(null);
    setPasswordDraft(null);
    setContactDraft(null);
    setContactToDelete(null);
    setMenu(null);
  }, [section]);

  useEffect(() => {
    const failedBeforeOpen = wasOpeningPassword.current && !openingPassword && !passwordDraft && !passwordDetails && !contactDraft;
    wasOpeningPassword.current = openingPassword;
    if (!failedBeforeOpen || !active) return;
    const current = document.activeElement;
    if (!current || current === document.body || current === document.documentElement) {
      editorReturnFocusTargetRef.current?.focus({ preventScroll: true });
    }
  }, [active, contactDraft, editorReturnFocusTargetRef, openingPassword, passwordDetails, passwordDraft]);

  useEffect(() => {
    if (!active) return;
    const request = ++accessRevision.current;
    const isCurrent = () => accessRevision.current === request;
    const accept = (next: BrowserContactSettings | BrowserPersonalDataState) => {
      if (!isCurrent()) return;
      if (next.available) setStatus(next);
      else storageDenied();
    };
    setLoading(true); setError("");
    const load = async () => {
      const api = desktop()!.browserPersonalData;
      if (section === "contacts" && api.getContactSettings) {
        return accept(await api.getContactSettings());
      }
      const settings = await api.listPasswords();
      if (!isCurrent()) return;
      if (section === "passwords") return accept(settings);
      // Older preloads only expose the address toggle with password metadata.
      const { available, contactAutofillEnabled } = settings;
      const records = available ? await api.listContacts() : [];
      accept({ available, contactAutofillEnabled, contacts: records });
    };
    void load()
      .catch(reason => {
        if (!isCurrent()) return;
        if (isStorageUnavailable(reason)) return storageDenied();
        setStatus(undefined);
        setError(formatPersonalDataError(reason, t, { scope: "action" }).message);
      })
      .finally(() => { if (isCurrent()) setLoading(false); });
    return () => { accessRevision.current++; };
  }, [section, active, revision, storageDenied, t]);

  const clearToastTimer = () => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  };

  const showPasswordDeletedToast = (token?: string) => {
    clearToastTimer();
    const toastId = ++undoSeqRef.current;
    setPasswordUndoToast({ id: toastId, token });
    toastTimerRef.current = window.setTimeout(() => {
      setPasswordUndoToast(current => (current?.id === toastId ? null : current));
      toastTimerRef.current = null;
    }, PASSWORD_UNDO_TOAST_DURATION_MS);
  };

  const deletePassword = async (id: string, { rethrowOnError = false }: { rethrowOnError?: boolean } = {}) => {
    setBusy(true);
    setError("");
    try {
      const receipt = await desktop()!.browserPersonalData.removePassword({ id });
      const token = receipt && typeof receipt === "object" && "undoToken" in receipt && typeof receipt.undoToken === "string"
        ? receipt.undoToken
        : undefined;
      undoTokensRef.current.push({ token });
      setHasUndoablePassword(true);
      showPasswordDeletedToast(token);
      setPasswordDetails(current => (current?.id === id ? null : current));
      setRevision(current => current + 1);
    } catch (reason) {
      if (isStorageUnavailable(reason)) return storageDenied();
      if (rethrowOnError) throw reason;
      setError(formatPersonalDataError(reason, t, { scope: "action" }).message);
    } finally {
      setBusy(false);
    }
  };

  const findUndoEntryIndex = (token?: string) => {
    const entries = undoTokensRef.current;
    if (!token) return entries.length - 1;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      if (entries[index]?.token === token) return index;
    }
    return -1;
  };

  const discardUndoEntry = (token?: string) => {
    const removeAt = findUndoEntryIndex(token);
    if (removeAt >= 0) undoTokensRef.current.splice(removeAt, 1);
    setHasUndoablePassword(undoTokensRef.current.length > 0);
    clearToastTimer();
    setPasswordUndoToast(null);
  };

  const undoRemovedPassword = useCallback(async (explicitToken?: string) => {
    if (busyRef.current || undoInFlightRef.current) return;
    const targetIndex = findUndoEntryIndex(explicitToken);
    if (targetIndex < 0) {
      clearToastTimer();
      setPasswordUndoToast(null);
      setHasUndoablePassword(false);
      return;
    }
    const targetToken = undoTokensRef.current[targetIndex]?.token;
    undoInFlightRef.current = true;
    setBusy(true);
    setError("");
    try {
      await desktop()!.browserPersonalData.undoRemovePassword(targetToken ? { token: targetToken } : undefined);
      discardUndoEntry(targetToken);
      setRevision(current => current + 1);
    } catch (reason) {
      const detail = stripElectronIpcPrefix(reason);
      if (isStorageUnavailable(reason)) return storageDenied();
      if (/already exists|no removed password to restore/i.test(detail)) {
        discardUndoEntry(targetToken);
      }
      setError(formatPersonalDataError(reason, t, { scope: "action" }).message);
    } finally {
      undoInFlightRef.current = false;
      setBusy(false);
    }
  }, [storageDenied, t]);

  const undoRemovedPasswordRef = useRef(undoRemovedPassword);
  undoRemovedPasswordRef.current = undoRemovedPassword;

  const canHandlePasswordUndoShortcut = active
    && section === "passwords"
    && hasUndoablePassword
    && !passwordDraft
    && !passwordDetails
    && !contactDraft
    && !contactToDelete;

  useEffect(() => {
    if (!canHandlePasswordUndoShortcut) return;
    const unregisterSurfaceUndo = registerActiveSurfaceUndoHandler(() => {
      if (isEditableKeyboardTarget(document.activeElement)) return false;
      void undoRemovedPasswordRef.current();
      return true;
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "z") return;
      if (isEditableKeyboardTarget(document.activeElement) || isEditableKeyboardTarget(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      void undoRemovedPasswordRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      unregisterSurfaceUndo();
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [canHandlePasswordUndoShortcut]);

  const captureEditorReturnFocus = (returnFocusTarget?: HTMLElement | null) => {
    editorReturnFocusRef.current = returnFocusTarget
      ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  };

  const fetchPasswordRecord = async (
    id: string,
    returnFocusTarget: HTMLElement | null | undefined,
    onLoaded: (value: BrowserSavedPassword) => void,
  ) => {
    if (!active || busy || openingPassword) return;
    captureEditorReturnFocus(returnFocusTarget);
    const operation = passwordRead.current = Symbol();
    setOpeningPassword(true); setError("");
    try {
      const value = await desktop()!.browserPersonalData.getPassword({ id });
      if (passwordRead.current === operation) onLoaded(normalizePasswordDraft(value));
    } catch (reason) {
      if (passwordRead.current !== operation) return;
      if (isStorageUnavailable(reason)) return storageDenied();
      setError(formatPersonalDataError(reason, t, { scope: "action" }).message);
    } finally {
      if (passwordRead.current === operation) {
        passwordRead.current = null;
        setOpeningPassword(false);
      }
    }
  };

  const openPasswordDetails = (id: string, returnFocusTarget?: HTMLElement | null) =>
    fetchPasswordRecord(id, returnFocusTarget, value => setPasswordDetails(value));

  const editPassword = (id: string, returnFocusTarget?: HTMLElement | null) =>
    fetchPasswordRecord(id, returnFocusTarget, value => setPasswordDraft(value));

  const openNewPassword = (returnFocusTarget?: HTMLElement | null) => {
    captureEditorReturnFocus(returnFocusTarget);
    setPasswordDraft({ id: "", origin: "", username: "", password: "", note: "" });
  };

  const openContactEditor = (draft: BrowserContact, returnFocusTarget?: HTMLElement | null) => {
    captureEditorReturnFocus(returnFocusTarget);
    setContactDraft(draft);
  };

  const confirmRemoveContact = (id: string, returnFocusTarget?: HTMLElement | null) => {
    const target = contacts.find(item => item.id === id);
    if (!target) return;
    captureEditorReturnFocus(returnFocusTarget);
    setContactToDelete(target);
  };

  const title = section === "passwords"
    ? formatMessage({ id: "settings.browserUse.passwordManager.breadcrumb", defaultMessage: isEn ? "Password manager" : "密码管理器" })
    : formatMessage({ id: "settings.browserUse.contactInfo.breadcrumb", defaultMessage: isEn ? "Contact info" : "联系信息" });
  const description = section === "passwords"
    ? formatMessage({ id: "settings.browserUse.passwordManager.description", defaultMessage: isEn ? "Add, delete, and edit saved passwords" : "添加、删除和编辑已保存的密码" })
    : formatMessage({ id: "settings.browserUse.contactInfo.description", defaultMessage: isEn ? "Add, delete, and edit saved addresses, phone numbers, and email addresses" : "添加、删除和编辑已保存的地址、电话号码和电子邮箱地址" });
  const retryLabel = formatMessage({ id: "common.retry", defaultMessage: isEn ? "Retry" : "重试" });
  const autofillEnabled = status?.available && ("items" in status ? status.passwordAutofillEnabled : status.contactAutofillEnabled);
  const toggleAutofill = async () => {
    if (!status?.available || busyRef.current) return;
    const request = accessRevision.current;
    const field = section === "passwords" ? "passwordAutofillEnabled" : "contactAutofillEnabled";
    busyRef.current = true;
    setBusy(true); setError("");
    try {
      const receipt = await desktop()!.browserPersonalData.setAutofillSettings({ [field]: !autofillEnabled });
      if (accessRevision.current !== request) return;
      if (receipt?.available === false) return storageDenied();
      if (receipt?.available !== true || typeof receipt[field] !== "boolean") {
        // With an older or incomplete receipt, re-read the authoritative state.
        setRevision(current => current + 1);
        return;
      }
      // Old bridges return the password directory too. Only use the flag.
      setStatus(current => current?.available ? { ...current, [field]: receipt[field] } : current);
    } catch (reason) {
      if (accessRevision.current !== request) return;
      if (isStorageUnavailable(reason)) return storageDenied();
      setError(formatPersonalDataError(reason, t, { scope: "action" }).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const search = query.trim().toLocaleLowerCase();
  const passwords = savedPasswords.filter(item => `${item.origin} ${item.username}`.toLocaleLowerCase().includes(search));
  const matchingContacts = contacts.filter(item => Object.values(item).join(" ").toLocaleLowerCase().includes(search));
  const canObservePasswordCount = active && section === "passwords" && !loading && Boolean(status?.available);
  const renderedPasswordCount = passwords.length;
  const trimmedPasswordQuery = query.trim();

  useEffect(() => {
    if (!canObservePasswordCount) {
      prevRenderedPasswordCountRef.current = null;
      setSearchAnnouncement(null);
      return;
    }
    const previousCount = prevRenderedPasswordCountRef.current;
    prevRenderedPasswordCountRef.current = renderedPasswordCount;
    if (!trimmedPasswordQuery) {
      setSearchAnnouncement(null);
      return;
    }
    if (previousCount === null || previousCount !== renderedPasswordCount) {
      setSearchAnnouncement({
        id: ++searchAnnouncementSeqRef.current,
        count: renderedPasswordCount,
      });
    }
  }, [canObservePasswordCount, renderedPasswordCount, trimmedPasswordQuery]);

  const searchAnnouncementText = searchAnnouncement
    ? searchAnnouncement.count === 0
      ? t("未找到密码")
      : searchAnnouncement.count === 1
        ? t("找到 1 条结果")
        : t("找到 {count} 条结果", { count: searchAnnouncement.count })
    : "";

  const actions = (event: MouseEvent<HTMLButtonElement>, id: string) => {
    const anchor = event.currentTarget;
    const gesture = event.detail === 0 ? "keyboard" : "pointer";
    setMenu(current => current?.anchor === anchor ? null : { anchor, gesture, id });
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (section !== "passwords" || isImeComposingEvent(event) || event.currentTarget.disabled) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      setQuery("");
      event.currentTarget.blur();
      return;
    }
    if (event.key !== "Enter") return;
    if (!query.trim() || passwords.length === 0) return;
    const target = firstPasswordButtonRef.current;
    if (!target || target.disabled) return;
    event.preventDefault();
    target.focus();
  };

  return <section className="settings-browser-personal-data" aria-label={title}>
    {breadcrumb(title)}
    <header className="settings-page-heading"><div className="settings-page-heading-copy"><h2>{title}</h2><p>{description}</p></div></header>
    {error && (
      <div className={!loading && !status ? "settings-row" : undefined}>
        <p role="alert">{error}</p>
        {!loading && !status && (
          <button
            type="button"
            className="settings-action-button"
            onClick={() => setRevision(current => current + 1)}
          >
            {retryLabel}
          </button>
        )}
      </div>
    )}
    {loading ? <p role="status">{t("正在加载…")}</p> : status?.available === false
      ? <p ref={unavailableRef} tabIndex={-1} role={passwordDraft || contactDraft ? undefined : "alert"}>{t("操作系统安全存储不可用，无法管理浏览器个人数据。")}</p>
      : !status ? null : <>
      <div className="settings-card"><div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{section === "passwords" ? t("自动填充密码") : t("保存并填写地址")}</div></div><button type="button" role="switch" className="settings-toggle" aria-label={section === "passwords" ? t("自动填充密码") : t("保存并填写地址")} aria-checked={autofillEnabled} data-active={autofillEnabled} disabled={busy || openingPassword} onClick={toggleAutofill}><span /></button></div></div>
      <div className="settings-search settings-browser-history-search">
        <Search size={16} aria-hidden="true" />
        <input
          ref={searchInputRef}
          aria-label={t("搜索 {title}", { title })}
          placeholder={t("搜索 {title}", { title })}
          value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={handleSearchKeyDown}
        />
        {query.length > 0 && (
          <button
            type="button"
            className="settings-search-clear"
            aria-label={t("清除搜索")}
            title={t("清除搜索")}
            onClick={() => {
              setQuery("");
              searchInputRef.current?.focus();
            }}
          >
            <XmarkCircleFill size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="settings-browser-history-section-heading"><h3>{section === "passwords" ? t("已保存的密码") : t("已保存的地址")}</h3><button ref={addButtonRef} type="button" className="settings-action-button" disabled={busy || openingPassword} onClick={event => section === "passwords" ? openNewPassword(event.currentTarget) : openContactEditor({ ...EMPTY_CONTACT }, event.currentTarget)}>{t("添加")}</button></div>
      {section === "passwords" ? passwords.length ? <div className="settings-card" role="list" aria-label={t("已保存的密码")}>{passwords.map((item, index) => {
        const siteLabel = formatPasswordSiteLabel(item.origin);
        return <div className="settings-row settings-browser-personal-row" role="listitem" key={item.id}><Globe2 size={18} aria-hidden="true" /><button ref={index === 0 ? firstPasswordButtonRef : undefined} type="button" disabled={busy || openingPassword} className="settings-browser-personal-item" aria-label={[siteLabel, item.username].filter(Boolean).join(" ")} onClick={event => void openPasswordDetails(item.id, event.currentTarget)}><span>{siteLabel}</span><small>{item.username}</small></button><button type="button" className="settings-browser-history-actions" aria-label={t("密码操作：{site}", { site: item.origin })} aria-haspopup="menu" aria-expanded={menu?.id === item.id} aria-controls={menu?.id === item.id ? menuId : undefined} disabled={busy || openingPassword} onClick={event => actions(event, item.id)}><MoreHorizontal size={16} /></button></div>;
      })}</div> : <p>{query ? t("没有匹配的密码") : t("尚未保存密码")}</p>
        : matchingContacts.length ? <div className="settings-card">{matchingContacts.map(item => {
          const primary = contactSummaryLabel(item);
          const sublabel = contactSummarySublabel(item, primary);
          const itemLabel = [primary, sublabel].filter(Boolean).join(" ");
          return <div className="settings-row settings-browser-personal-row" key={item.id}><button type="button" disabled={busy || openingPassword} className="settings-browser-personal-item" aria-label={itemLabel} onClick={event => openContactEditor({ ...item }, event.currentTarget)}><span>{primary}</span>{sublabel && <small>{sublabel}</small>}</button><button type="button" className="settings-browser-history-actions" aria-label={t("联系信息操作：{name}", { name: primary })} aria-haspopup="menu" aria-expanded={menu?.id === item.id} aria-controls={menu?.id === item.id ? menuId : undefined} disabled={busy || openingPassword} onClick={event => actions(event, item.id)}><MoreHorizontal size={16} /></button></div>;
        })}</div> : <p>{query ? t("没有匹配的联系信息") : t("尚未保存地址")}</p>}
    </>}
    {active && section === "passwords" && passwordUndoToast && (
      <div className="settings-browser-password-toast" role="status" aria-live="polite">
        <span>{t("密码已删除")}</span>
        <button
          type="button"
          className="settings-browser-password-toast-undo"
          disabled={busy}
          aria-description={t("撤销删除密码")}
          onClick={() => void undoRemovedPassword(passwordUndoToast.token)}
        >
          {t("撤销")}
        </button>
        <button
          type="button"
          className="settings-browser-password-toast-dismiss"
          aria-label={t("关闭通知")}
          onClick={() => {
            clearToastTimer();
            setPasswordUndoToast(null);
          }}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    )}
    {active && menu && <ContextMenu key={menu.id} id={menuId} anchor={menu.anchor} align="end" compactDropdown={menu.gesture}
      focusFirst={menu.gesture === "keyboard"} position={{ x: 0, y: 0 }} onClose={() => setMenu(null)} items={[
      { label: t("编辑"), onClick: () => {
        if (section === "passwords") {
          void editPassword(menu.id, menu.anchor);
          return;
        }
        const contact = contacts.find(item => item.id === menu.id);
        if (contact) openContactEditor({ ...contact }, menu.anchor);
      } },
      { label: t("删除"), onClick: () => section === "passwords" ? void deletePassword(menu.id) : confirmRemoveContact(menu.id, menu.anchor) },
    ]} />}
    {passwordDetails && (
      <PasswordDetailsDialog
        active={active && Boolean(status?.available) && !passwordDraft}
        record={passwordDetails}
        busy={busy}
        fallbackFocusRef={editorReturnFocusTargetRef}
        onClose={() => setPasswordDetails(null)}
        onEdit={() => setPasswordDraft({ ...passwordDetails })}
        onDelete={() => deletePassword(passwordDetails.id, { rethrowOnError: true })}
      />
    )}
    {passwordDraft && (
      <PasswordEditor
        active={active && (!passwordDraft.id || Boolean(status?.available))}
        onStorageDenied={storageDenied}
        initial={passwordDraft}
        existingPasswords={savedPasswords}
        fallbackFocusRef={editorReturnFocusTargetRef}
        onClose={() => setPasswordDraft(null)}
        onViewExistingPassword={recordId => {
          const returnFocusTarget = editorReturnFocusRef.current;
          setPasswordDraft(null);
          void openPasswordDetails(recordId, returnFocusTarget);
        }}
        onSaved={saved => {
          setPasswordDraft(null);
          setPasswordDetails(current => (current && current.id === saved.id ? saved : current));
          setRevision(current => current + 1);
        }}
      />
    )}
    {contactDraft && <ContactEditor
      active={active && (!contactDraft.id || Boolean(status?.available))} initial={contactDraft}
      onStorageDenied={storageDenied} fallbackFocusRef={editorReturnFocusTargetRef}
      onClose={() => setContactDraft(null)}
      onSaved={() => { setContactDraft(null); setRevision(current => current + 1); }}
    />}
    {contactToDelete && (
      <ContactRemoveConfirmDialog
        active={active && Boolean(status?.available)}
        onStorageDenied={storageDenied}
        contact={contactToDelete}
        fallbackFocusRef={editorReturnFocusTargetRef}
        onClose={() => setContactToDelete(null)}
        onDeleted={() => {
          setContactToDelete(null);
          setRevision(current => current + 1);
        }}
      />
    )}
    {active
      && section === "passwords"
      && searchAnnouncement
      && !passwordDraft
      && !passwordDetails
      && !contactDraft
      && !contactToDelete
      && createPortal(
        <div
          className="settings-browser-sr-only"
          role="alert"
          aria-live="polite"
          aria-relevant="additions"
          data-password-search-announcer="true"
        >
          <div key={searchAnnouncement.id}>{searchAnnouncementText}</div>
        </div>,
        document.body,
      )}
  </section>;
}

function PasswordDetailsDialog({
  active,
  record,
  busy,
  fallbackFocusRef,
  onClose,
  onEdit,
  onDelete,
}: {
  active: boolean;
  record: BrowserSavedPassword;
  busy: boolean;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onEdit: () => void;
  onDelete: () => Promise<void>;
}) {
  const { t } = useI18n();
  const trap = useFocusTrap(active, fallbackFocusRef);
  useWorkbenchFocusGuard(active);
  const [showPassword, setShowPassword] = useState(false);
  const [noteExpanded, setNoteExpanded] = useState(false);
  const [noteOverflows, setNoteOverflows] = useState(false);
  const [error, setError] = useState("");
  const noteValueRef = useRef<HTMLDivElement>(null);
  const passwordInputId = useId();
  const noteLabelId = useId();
  const titleId = useId();
  const noteText = record.note ?? "";
  const isNoteEmpty = noteText.length === 0;

  useEffect(() => {
    if (!active) setShowPassword(false);
  }, [active]);

  useEffect(() => {
    setShowPassword(false);
    setNoteExpanded(false);
    setError("");
  }, [record.id]);

  useLayoutEffect(() => {
    if (!active || isNoteEmpty) {
      setNoteOverflows(false);
      return;
    }
    const el = noteValueRef.current;
    const lineCount = noteText.split(/\r?\n/).length;
    const domOverflows = Boolean(el && el.scrollHeight > el.clientHeight + 1);
    setNoteOverflows(domOverflows || lineCount > 3 || noteText.length > 180);
  }, [active, isNoteEmpty, noteExpanded, noteText]);

  useEscapeKey(() => {
    if (!busy) onClose();
  }, active, trap);

  if (!active) return null;
  return createPortal(
    <div className="settings-browser-import-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <div
        ref={trap}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="settings-browser-import-dialog settings-browser-personal-dialog"
        onClick={event => event.stopPropagation()}
      >
        <header>
          <h2 id={titleId}>{t("密码详情")}</h2>
          <button type="button" aria-label={t("关闭")} disabled={busy} onClick={onClose}><X size={18} /></button>
        </header>
        <div className="settings-browser-password-details-list">
          <div className="settings-browser-personal-field">
            <span className="settings-browser-password-detail-label">{t("网站")}</span>
            <div className="settings-browser-password-detail-value">{record.origin}</div>
          </div>
          <div className="settings-browser-personal-field">
            <span className="settings-browser-password-detail-label">{t("用户名")}</span>
            <div className="settings-browser-password-detail-value" data-empty={record.username ? undefined : "true"}>
              {record.username || t("无用户名")}
            </div>
          </div>
          <div className="settings-browser-personal-field">
            <label htmlFor={passwordInputId}>{t("密码")}</label>
            <div className="settings-browser-password-input-wrap">
              <input
                id={passwordInputId}
                type={showPassword ? "text" : "password"}
                readOnly
                value={record.password}
              />
              <button
                type="button"
                className="settings-browser-password-toggle"
                aria-label={showPassword ? t("隐藏密码") : t("显示密码")}
                title={showPassword ? t("隐藏密码") : t("显示密码")}
                aria-pressed={showPassword}
                onClick={() => setShowPassword(visible => !visible)}
              >
                {showPassword ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
              </button>
            </div>
          </div>
          <div className="settings-browser-personal-field">
            <span id={noteLabelId} className="settings-browser-password-detail-label">{t("备注")}</span>
            <div className="settings-browser-password-note-card">
              <div
                ref={noteValueRef}
                role="textbox"
                aria-readonly="true"
                aria-multiline="true"
                aria-labelledby={noteLabelId}
                className="settings-browser-password-note-value"
                data-empty={isNoteEmpty ? "true" : undefined}
                data-clamped={!isNoteEmpty && !noteExpanded ? "true" : undefined}
              >
                <span>{isNoteEmpty ? t("未添加备注") : noteText}</span>
              </div>
              {!isNoteEmpty && !noteExpanded && noteOverflows && (
                <button
                  type="button"
                  className="settings-browser-password-note-more"
                  onClick={() => setNoteExpanded(true)}
                >
                  {t("显示更多")}
                </button>
              )}
            </div>
          </div>
        </div>
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" disabled={busy} onClick={onEdit}>{t("编辑")}</button>
          <button
            type="button"
            data-danger="true"
            disabled={busy}
            onClick={() => {
              setError("");
              void onDelete().catch(reason => {
                setError(formatPersonalDataError(reason, t, { scope: "action" }).message);
              });
            }}
          >
            {t("删除")}
          </button>
          <button type="button" data-primary="true" disabled={busy} onClick={onClose}>{t("完成")}</button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

function ContactRemoveConfirmDialog({
  active,
  contact,
  onStorageDenied,
  fallbackFocusRef,
  onClose,
  onDeleted,
}: {
  active: boolean;
  contact: BrowserContact;
  onStorageDenied: () => void;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useI18n();
  const trap = useFocusTrap(active, fallbackFocusRef);
  useWorkbenchFocusGuard(active);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const titleId = useId();
  const descriptionId = useId();

  useEscapeKey(() => {
    if (!busy) onClose();
  }, active, trap);

  if (!active) return null;
  return createPortal(
    <div className="settings-browser-import-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <div
        ref={trap}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        className="settings-browser-import-dialog settings-browser-personal-dialog"
        onClick={event => event.stopPropagation()}
      >
        <header>
          <h2 id={titleId}>{t("删除地址")}</h2>
          <button type="button" aria-label={t("关闭")} disabled={busy} onClick={onClose}><X size={18} /></button>
        </header>
        <p id={descriptionId} className="settings-browser-personal-confirm-description">
          {t("此地址将从此设备中删除。")}
        </p>
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>{t("取消")}</button>
          <button
            type="button"
            data-danger="true"
            disabled={busy}
            onClick={() => {
              if (busy) return;
              setBusy(true);
              setError("");
              void desktop()!.browserPersonalData.removeContact({ id: contact.id })
                .then(() => {
                  onDeleted();
                })
                .catch(reason => {
                  if (isStorageUnavailable(reason)) return onStorageDenied();
                  setError(formatPersonalDataError(reason, t, { scope: "action" }).message);
                })
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            {t("删除")}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

function PersonalDataDialog({
  active,
  title,
  children,
  busy,
  error,
  errorId,
  errorVersion = 0,
  errorFieldRef,
  fallbackFocusRef,
  canSave,
  onClose,
  onSave,
}: {
  active: boolean;
  title: string;
  children: ReactNode;
  busy: boolean;
  error: string;
  errorId?: string;
  errorVersion?: number;
  errorFieldRef?: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  canSave: boolean;
  onClose: () => void;
  onSave: () => void;
}) {
  const { t } = useI18n();
  const trap = useFocusTrap(active, fallbackFocusRef);
  useWorkbenchFocusGuard(active);
  const submitButtonRef = useRef<HTMLButtonElement>(null);
  const wasBusyRef = useRef(false);
  const handledErrorVersionRef = useRef(0);

  useEscapeKey(() => {
    if (!busy) onClose();
  }, active, trap);

  useEffect(() => {
    if (!active) {
      wasBusyRef.current = false;
      return;
    }
    const failedSave = !busy && error && (wasBusyRef.current || errorVersion > handledErrorVersionRef.current);
    wasBusyRef.current = busy;
    if (!failedSave) return;
    handledErrorVersionRef.current = errorVersion;

    const container = trap.current;
    const fieldTarget = errorFieldRef?.current;
    const submitTarget = submitButtonRef.current;
    const firstEnabledControl = container?.querySelector<HTMLElement>(
      "input:not([disabled]), button:not([disabled]), select:not([disabled]), textarea:not([disabled])",
    );
    const candidates = [fieldTarget, submitTarget, firstEnabledControl, container];
    for (const target of candidates) {
      if (!target || !document.body.contains(target) || ("disabled" in target && Boolean((target as HTMLButtonElement).disabled))) continue;
      target.focus({ preventScroll: true });
      break;
    }
  }, [active, busy, error, errorVersion, errorFieldRef, trap]);

  if (!active) return null;
  return createPortal(
    <div className="settings-browser-import-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <div
        ref={trap}
        role="dialog"
        aria-modal="true"
        aria-labelledby="browser-personal-editor-title"
        tabIndex={-1}
        className="settings-browser-import-dialog settings-browser-personal-dialog"
        onClick={event => event.stopPropagation()}
      >
        <form
          className="settings-browser-personal-form"
          noValidate
          onSubmit={event => {
            event.preventDefault();
            if (!busy && canSave) onSave();
          }}
        >
          <header>
            <h2 id="browser-personal-editor-title">{title}</h2>
            <button type="button" aria-label={t("关闭")} disabled={busy} onClick={onClose}><X size={18} /></button>
          </header>
          <fieldset disabled={busy}>{children}</fieldset>
          {error && <p id={errorId} role="alert">{error}</p>}
          <footer>
            <button type="button" disabled={busy} onClick={onClose}>{t("取消")}</button>
            <button ref={submitButtonRef} type="submit" data-primary="true" disabled={busy || !canSave}>{t("保存")}</button>
          </footer>
        </form>
      </div>
    </div>,
    document.body,
  );
}

function PasswordEditor({
  active,
  initial,
  onStorageDenied,
  existingPasswords = [],
  fallbackFocusRef,
  onClose,
  onViewExistingPassword,
  onSaved,
}: {
  active: boolean;
  initial: BrowserSavedPassword;
  onStorageDenied: () => void;
  existingPasswords?: Array<{ id: string; origin: string; username: string }>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onViewExistingPassword?: (id: string) => void;
  onSaved: (saved: BrowserSavedPassword) => void;
}) {
  const { t } = useI18n();
  const normalizedInitial = useMemo(() => normalizePasswordDraft(initial), [initial]);
  const isEdit = Boolean(normalizedInitial.id);
  const [draft, setDraft] = useState<BrowserSavedPassword>(() => normalizedInitial);
  const [showPassword, setShowPassword] = useState(false);
  const [isAddPasswordInvalid, setIsAddPasswordInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [errorField, setErrorField] = useState<PersonalDataErrorField>(null);
  const [websiteBlurError, setWebsiteBlurError] = useState<string | null>(null);
  const [errorVersion, setErrorVersion] = useState(0);
  const errorId = useId();
  const websiteErrorId = useId();
  const usernameInputId = useId();
  const usernameErrorId = useId();
  const noteHintId = useId();
  const passwordInputId = useId();
  const originRef = useRef<HTMLInputElement>(null);
  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!active) setShowPassword(false);
  }, [active]);

  const clearError = () => {
    if (error) setError("");
    if (errorField) setErrorField(null);
  };

  const noteText = draft.note ?? "";
  const showNoteCounter = noteText.length >= PASSWORD_NOTE_WARNING_CHARACTER_COUNT;
  const noteTooLong = noteText.length > PASSWORD_NOTE_MAX_CHARACTER_COUNT;
  const trimmedUsername = draft.username.trim();
  const rawWebsite = draft.origin.trim();
  const normalizedInitialOrigin = useMemo(
    () => normalizeSavedPasswordOrigin(normalizedInitial.origin),
    [normalizedInitial.origin],
  );
  const editUsernameConflict = isEdit
    && trimmedUsername !== normalizedInitial.username.trim()
    && existingPasswords.some(
      item =>
        item.id !== normalizedInitial.id
        && normalizeSavedPasswordOrigin(item.origin) === normalizedInitialOrigin
        && item.username.trim() === trimmedUsername,
    );
  const addOriginIssue = !isEdit && rawWebsite ? classifyPasswordOriginIssue(rawWebsite) : null;
  const normalizedAddOrigin = !isEdit && rawWebsite && !addOriginIssue
    ? normalizeSavedPasswordOrigin(rawWebsite)
    : null;
  const addDuplicateRecord = !isEdit && normalizedAddOrigin
    ? existingPasswords.find(
        item =>
          normalizeSavedPasswordOrigin(item.origin) === normalizedAddOrigin
          && item.username.trim() === trimmedUsername,
      ) ?? null
    : null;
  const addUsernameConflict = Boolean(addDuplicateRecord);
  const hasUsernameConflict = isEdit ? editUsernameConflict : addUsernameConflict;

  const handleWebsiteBlur = () => {
    if (isEdit) return;
    if (!rawWebsite) {
      setWebsiteBlurError(null);
      return;
    }
    const issue = classifyPasswordOriginIssue(rawWebsite);
    if (issue) {
      setWebsiteBlurError(originIssueMessage(issue, t));
      return;
    }
    if (websiteNeedsTldSuggestion(rawWebsite)) {
      setWebsiteBlurError(t("添加顶级域名，例如 {suggestion}", { suggestion: `${rawWebsite}.com` }));
      return;
    }
    setWebsiteBlurError(null);
  };

  const canSave = isEdit
    ? Boolean(draft.password) && !noteTooLong && !editUsernameConflict
    : Boolean(rawWebsite && draft.password) && !noteTooLong && !websiteBlurError && !addUsernameConflict;

  const save = async () => {
    if (busy) return;
    if (!isEdit) {
      const originIssue = classifyPasswordOriginIssue(rawWebsite);
      if (originIssue) {
        setWebsiteBlurError(null);
        setErrorField("origin");
        setError(originIssueMessage(originIssue, t));
        setErrorVersion(version => version + 1);
        return;
      }
      if (websiteNeedsTldSuggestion(rawWebsite)) {
        setWebsiteBlurError(null);
        setErrorField("origin");
        setError(t("添加顶级域名，例如 {suggestion}", { suggestion: `${rawWebsite}.com` }));
        setErrorVersion(version => version + 1);
        return;
      }
      if (addUsernameConflict) {
        setErrorField("username");
        setError(t("该网站和用户名已保存过密码。"));
        setErrorVersion(version => version + 1);
        return;
      }
    } else if (editUsernameConflict) {
      setErrorField("username");
      setError(t("该网站和用户名已保存过密码。"));
      setErrorVersion(version => version + 1);
      return;
    }
    if (!draft.password) {
      setErrorField("password");
      setError(t("请输入网站地址和密码。"));
      setErrorVersion(version => version + 1);
      return;
    }
    if (noteTooLong) {
      setErrorField("note");
      setError(t("备注不能超过 {max} 个字符。", { max: PASSWORD_NOTE_MAX_CHARACTER_COUNT }));
      setErrorVersion(version => version + 1);
      return;
    }

    const payload: BrowserSavedPassword = {
      ...draft,
      origin: isEdit ? normalizedInitial.origin : draft.origin,
      note: noteText,
    };
    setBusy(true);
    setError("");
    setErrorField(null);
    setWebsiteBlurError(null);
    try {
      await desktop()!.browserPersonalData.savePassword(payload);
      onSaved({
        ...payload,
        origin: isEdit ? normalizedInitial.origin : normalizeSavedPasswordOrigin(payload.origin),
        username: payload.username.trim(),
      });
    } catch (reason) {
      if (isStorageUnavailable(reason)) onStorageDenied();
      const formatted = formatPersonalDataError(reason, t, {
        scope: "save",
        origin: payload.origin,
        hasOrigin: Boolean(payload.origin.trim()),
        isEdit,
      });
      setErrorField(formatted.field);
      setError(formatted.message);
      setErrorVersion(version => version + 1);
    } finally {
      setBusy(false);
    }
  };

  const errorFieldRef = errorField === "password"
    ? passwordRef
    : errorField === "note"
      ? noteRef
      : errorField === "username"
        ? usernameRef
        : errorField === "origin"
          ? originRef
          : undefined;

  const showInlineWebsiteError = Boolean(!isEdit && websiteBlurError && !error);
  const showInlineUsernameError = Boolean(hasUsernameConflict && !error);
  const editSiteHref = isEdit ? safePasswordSiteHref(normalizedInitial.origin) : undefined;
  const editSiteLabel = isEdit ? formatPasswordSiteLabel(normalizedInitial.origin) : "";

  return (
    <PersonalDataDialog
      active={active}
      title={isEdit ? t("编辑密码") : t("添加密码")}
      busy={busy}
      error={error}
      errorId={errorId}
      errorVersion={errorVersion}
      errorFieldRef={errorFieldRef}
      fallbackFocusRef={fallbackFocusRef}
      canSave={canSave}
      onClose={onClose}
      onSave={() => void save()}
    >
      {isEdit ? (
        <div className="settings-browser-personal-field">
          <span className="settings-browser-password-detail-label">{t("网站")}</span>
          <div className="settings-browser-password-site-list">
            <a
              className="settings-browser-password-site-link"
              href={editSiteHref}
              target="_blank"
              rel="noreferrer"
            >
              {editSiteLabel}
            </a>
          </div>
        </div>
      ) : (
        <label>
          {t("网站")}
          <input
            ref={originRef}
            required
            autoFocus
            type="url"
            autoComplete="off"
            aria-invalid={errorField === "origin" || Boolean(websiteBlurError) ? true : undefined}
            aria-describedby={[
              showInlineWebsiteError ? websiteErrorId : "",
              error && errorField === "origin" ? errorId : "",
            ].filter(Boolean).join(" ") || undefined}
            value={draft.origin}
            onChange={event => {
              clearError();
              if (websiteBlurError) setWebsiteBlurError(null);
              setDraft(current => ({ ...current, origin: event.target.value }));
            }}
            onBlur={handleWebsiteBlur}
          />
          {showInlineWebsiteError && (
            <p id={websiteErrorId} className="settings-browser-personal-field-error" role="alert">
              {websiteBlurError}
            </p>
          )}
        </label>
      )}
      <div className="settings-browser-personal-field">
        <label htmlFor={usernameInputId}>{t("用户名")}</label>
        <input
          id={usernameInputId}
          ref={usernameRef}
          autoFocus={isEdit}
          autoComplete="off"
          aria-invalid={hasUsernameConflict || errorField === "username" ? true : undefined}
          aria-describedby={[
            showInlineUsernameError ? usernameErrorId : "",
            error && (errorField === "username" || errorField === "origin") ? errorId : "",
          ].filter(Boolean).join(" ") || undefined}
          value={draft.username}
          onChange={event => {
            clearError();
            setDraft(current => ({ ...current, username: event.target.value }));
          }}
        />
        {showInlineUsernameError && (
          <p id={usernameErrorId} className="settings-browser-personal-field-error" role="alert">
            {t("该网站和用户名已保存过密码。")}
          </p>
        )}
        {!isEdit && addDuplicateRecord && onViewExistingPassword && (
          <a
            href="#view-existing-password"
            className="settings-browser-password-existing-link"
            aria-description={t("查看 {site} 上用户名 {username} 的已有密码", {
              username: trimmedUsername || t("无用户名"),
              site: formatPasswordSiteLabel(addDuplicateRecord.origin),
            })}
            onClick={event => {
              event.preventDefault();
              onViewExistingPassword(addDuplicateRecord.id);
            }}
          >
            {t("查看已有密码")}
          </a>
        )}
      </div>
      <div className="settings-browser-personal-field">
        <label htmlFor={passwordInputId}>{t("密码")}</label>
        <div className="settings-browser-password-input-wrap">
          <input
            id={passwordInputId}
            ref={passwordRef}
            required
            type={showPassword ? "text" : "password"}
            autoComplete="new-password"
            aria-invalid={errorField === "password" || (isEdit ? !draft.password : isAddPasswordInvalid) ? true : undefined}
            aria-describedby={error && errorField === "password" ? errorId : undefined}
            value={draft.password}
            onChange={event => {
              clearError();
              const nextPassword = event.target.value;
              if (!isEdit) setIsAddPasswordInvalid(nextPassword.length === 0);
              setDraft(current => ({ ...current, password: nextPassword }));
            }}
            onBlur={() => {
              if (!isEdit) setIsAddPasswordInvalid(draft.password.length === 0);
            }}
          />
          <button
            type="button"
            className="settings-browser-password-toggle"
            aria-label={showPassword ? t("隐藏密码") : t("显示密码")}
            title={showPassword ? t("隐藏密码") : t("显示密码")}
            aria-pressed={showPassword}
            onClick={() => setShowPassword(visible => !visible)}
          >
            {showPassword ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
          </button>
        </div>
      </div>
      <label>
        {t("备注")}
        <textarea
          ref={noteRef}
          rows={3}
          value={noteText}
          aria-invalid={noteTooLong || errorField === "note" ? true : undefined}
          aria-describedby={[
            showNoteCounter ? noteHintId : "",
            error && errorField === "note" ? errorId : "",
          ].filter(Boolean).join(" ") || undefined}
          onChange={event => {
            clearError();
            setDraft(current => ({ ...current, note: event.target.value }));
          }}
        />
        {showNoteCounter && (
          <div
            id={noteHintId}
            className="settings-browser-password-note-footer"
            data-invalid={noteTooLong ? "true" : undefined}
            role={noteTooLong ? "alert" : undefined}
          >
            <span>
              {noteTooLong
                ? t("备注不能超过 {max} 个字符。", { max: PASSWORD_NOTE_MAX_CHARACTER_COUNT })
                : t("备注最多支持 {max} 个字符。", { max: PASSWORD_NOTE_MAX_CHARACTER_COUNT })}
            </span>
            <span>{t("{count}/{max}", { count: noteText.length, max: PASSWORD_NOTE_MAX_CHARACTER_COUNT })}</span>
          </div>
        )}
      </label>
    </PersonalDataDialog>
  );
}

function ContactEditor({ active, initial, fallbackFocusRef, onStorageDenied, onClose, onSaved }: {
  active: boolean;
  initial: BrowserContact;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onStorageDenied: () => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { locale, t } = useI18n();
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [errorField, setErrorField] = useState<PersonalDataErrorField>(null);
  const [errorVersion, setErrorVersion] = useState(0);
  const errorId = useId();
  const countrySelectId = useId();
  const countryLabelId = useId();
  const firstFieldRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const countryOptions = useMemo(() => getContactCountryOptions(locale, initial.country), [initial.country, locale]);
  const addressFormat = useMemo(() => getContactAddressFormat(draft.country, t), [draft.country, t]);

  const clearError = () => {
    if (error) setError("");
    if (errorField) setErrorField(null);
  };

  const save = async () => {
    if (busy) return;
    const trimmedEmail = draft.email.trim();
    if (trimmedEmail && !isValidContactEmail(trimmedEmail, emailRef.current)) {
      setErrorField("email");
      setError(t("请输入有效的电子邮箱地址。"));
      setErrorVersion(version => version + 1);
      return;
    }

    setBusy(true);
    setError("");
    setErrorField(null);
    try {
      await desktop()!.browserPersonalData.saveContact(draft);
      onSaved();
    } catch (reason) {
      if (isStorageUnavailable(reason)) onStorageDenied();
      const formatted = formatPersonalDataError(reason, t, { scope: "save" });
      setErrorField(formatted.field);
      setError(formatted.message);
      setErrorVersion(version => version + 1);
    } finally {
      setBusy(false);
    }
  };

  const errorFieldRef = errorField === "email" ? emailRef : errorField === "fullName" ? firstFieldRef : undefined;

  return (
    <PersonalDataDialog
      active={active}
      title={initial.id ? t("编辑地址") : t("添加地址")}
      busy={busy}
      error={error}
      errorId={errorId}
      errorVersion={errorVersion}
      errorFieldRef={errorFieldRef}
      fallbackFocusRef={fallbackFocusRef}
      canSave={CONTACT_FIELDS.some(([field]) => draft[field].trim()) && (!initial.id || JSON.stringify(draft) !== JSON.stringify(initial))}
      onClose={onClose}
      onSave={() => void save()}
    >
      <div className="settings-browser-personal-field">
        <label id={countryLabelId} htmlFor={countrySelectId}>{t("国家或地区")}</label>
        <select
          id={countrySelectId}
          aria-labelledby={countryLabelId}
          value={draft.country}
          onChange={event => {
            clearError();
            const nextCountry = event.target.value;
            if (nextCountry === "SPACER") return;
            setDraft(current => ({ ...current, country: nextCountry }));
          }}
        >
          <option value=""></option>
          {countryOptions.map((option, index) => (
            <option
              key={option.countryCode || `spacer-${index}`}
              value={option.countryCode || "SPACER"}
              disabled={option.disabled}
            >
              {option.name || "------"}
            </option>
          ))}
        </select>
      </div>
      <div className="settings-browser-personal-address-fields" data-country-format={addressFormat.countryCode}>
        {addressFormat.fields.map(({ field, labelKey }) => {
          const isEmail = field === "email";
          const fieldInvalid = errorField === field;
          return (
            <label key={field}>
              {t(labelKey)}
              <input
                ref={field === "fullName" ? firstFieldRef : isEmail ? emailRef : undefined}
                type={isEmail ? "email" : field === "phone" ? "tel" : "text"}
                autoComplete="off"
                maxLength={field === "phone" ? CONTACT_PHONE_MAX_LENGTH : undefined}
                aria-invalid={fieldInvalid ? true : undefined}
                aria-describedby={fieldInvalid && error ? errorId : undefined}
                value={draft[field]}
                onChange={event => {
                  clearError();
                  setDraft(current => ({ ...current, [field]: event.target.value }));
                }}
              />
            </label>
          );
        })}
      </div>
    </PersonalDataDialog>
  );
}
