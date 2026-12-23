import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, ChevronDown, RefreshCw, X } from "../lib/icons";
import { desktop, type DesktopPet, type DesktopPetState, type DesktopPetVisibility } from "../desktop/runtime";
import { formatShortcutForDisplay, shortcutFromEvent, toElectronAccelerator } from "../lib/keyboard-shortcuts";
import { computePetLookDirection, PetSprite, type PetAnimation } from "../pets/PetSprite";
import { useI18n } from "../i18n";
import { SelectMenu } from "../components/SelectMenu";
import { companionShortcut } from "../pets/companionShortcut";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { PET_SETTINGS } from "./settingsSearch";
import "./SourcePetsTab.css";

function petSearchEntry(entry: keyof typeof PET_SETTINGS) {
  const id = PET_SETTINGS[entry].settingId;
  return { id, "data-settings-search-entry": id };
}

const LEGACY_BUILTIN_COMPANION_TRANSLATIONS: Record<string, { name: string; legacyDescriptions: readonly string[]; officialDescription: string }> = {
  codex: {
    name: "Codex",
    legacyDescriptions: ["经典的 Mini 智能伙伴。", "The original Mini companion."],
    officialDescription: "The original Codex companion.",
  },
  dewey: {
    name: "Dewey",
    legacyDescriptions: ["专注工作时常伴左右的沉稳伙伴。"],
    officialDescription: "A calm companion for focused workspace days",
  },
  fireball: {
    name: "Fireball",
    legacyDescriptions: ["热力满满，助你快速迭代推进。"],
    officialDescription: "Hot path energy for fast iteration.",
  },
  hoots: {
    name: "Hoots",
    legacyDescriptions: ["目光敏锐的猫头鹰，眨眼间打磨细节。"],
    officialDescription: "A sharp-eyed owl for polished work in a blink.",
  },
  rocky: {
    name: "Rocky",
    legacyDescriptions: ["改动再大也稳如磐石的可靠伙伴。"],
    officialDescription: "A steady rock when the diff gets large.",
  },
  seedy: {
    name: "Seedy",
    legacyDescriptions: ["为新想法破土而出的翠绿嫩芽。"],
    officialDescription: "Small green shoots for new ideas.",
  },
  stacky: {
    name: "Stacky",
    legacyDescriptions: ["沉稳堆叠，陪你投入深度工作。"],
    officialDescription: "A balanced stack for deep work.",
  },
  bsod: {
    name: "BSOD",
    legacyDescriptions: ["一只来自蓝屏角落的小巧精灵。"],
    officialDescription: "A tiny blue-screen gremlin.",
  },
  "null-signal": {
    name: "Null Signal",
    legacyDescriptions: ["来自虚空深处的静谧信号。"],
    officialDescription: "Quiet signal from the void.",
  },
};

function resolveOfficialCompanion(pet: DesktopPet): DesktopPet {
  const entry = LEGACY_BUILTIN_COMPANION_TRANSLATIONS[pet.id];
  if (!entry) return pet;
  const displayName = pet.id === "codex" && pet.displayName === "Mini" ? entry.name : pet.displayName;
  const description = entry.legacyDescriptions.includes(pet.description)
    ? entry.officialDescription
    : pet.description;
  return displayName === pet.displayName && description === pet.description
    ? pet
    : { ...pet, displayName, description };
}

export function SourcePetsTab({ active = true, onCreatePet, isCreatingPet = false, toolbarHost, subtitleHost }: {
  active?: boolean; onCreatePet: () => void | Promise<void>; isCreatingPet?: boolean; toolbarHost?: HTMLElement | null; subtitleHost?: HTMLElement | null;
}) {
  const { t, locale, formatMessage, formatRichMessage } = useI18n();
  const isEn = locale === "en-US";
  const api = desktop()?.pets;
  const [state, setState] = useState<DesktopPetState>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [visibilityError, setVisibilityError] = useState("");
  const [recordingOverlayShortcut, setRecordingOverlayShortcut] = useState(false);
  const [shortcutBusy, setShortcutBusy] = useState(false);
  const [shortcutError, setShortcutError] = useState("");
  const [upgradingPetId, setUpgradingPetId] = useState<string | null>(null);
  const [upgradeNotice, setUpgradeNotice] = useState("");
  const [pendingSpriteUpgrade, setPendingSpriteUpgrade] = useState<{
    pet: DesktopPet;
    upgradeDirectoryPath?: string;
    expectedDimensions?: { width: number; height: number };
    actualDimensions?: { width: number; height: number };
  } | null>(null);
  const spriteFileInputRef = useRef<HTMLInputElement | null>(null);
  const [customizing, setCustomizing] = useState(false);
  const [sizeDraft, setSizeDraft] = useState<number | null>(null);
  const [sizeError, setSizeError] = useState(false);
  const [previewLookDirection, setPreviewLookDirection] = useState<number | undefined>(undefined);
  const [previewWaving, setPreviewWaving] = useState(false);
  const [cardLookDirections, setCardLookDirections] = useState<Record<string, number | undefined>>({});
  const previewSpriteHostRef = useRef<HTMLSpanElement | null>(null);
  const waveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastWavedPetIdRef = useRef<string | null>(null);
  const sizeWriteRevision = useRef(0);
  const sizeWrites = useRef(Promise.resolve());
  const sizePending = useRef(false);
  const subscriptionVersion = useRef(0);
  const broadcastVersion = useRef(0);
  const selectedRaw = state?.pets.find(pet => pet.id === state.selectedPetId);
  const selected = selectedRaw ? resolveOfficialCompanion(selectedRaw) : undefined;
  const displayedSize = sizeDraft ?? state?.size ?? 112;
  const triggerPreviewWave = () => {
    if (waveTimerRef.current !== null) clearTimeout(waveTimerRef.current);
    setPreviewWaving(true);
    setPreviewLookDirection(undefined);
    waveTimerRef.current = setTimeout(() => {
      waveTimerRef.current = null;
      setPreviewWaving(false);
    }, 1800);
  };
  useEffect(() => () => {
    if (waveTimerRef.current !== null) clearTimeout(waveTimerRef.current);
  }, []);
  useEffect(() => {
    if (!selected) {
      setCustomizing(false);
      setPreviewLookDirection(undefined);
      setPreviewWaving(false);
      lastWavedPetIdRef.current = null;
      return;
    }
    if (active && lastWavedPetIdRef.current !== selected.id) {
      lastWavedPetIdRef.current = selected.id;
      if (!state?.reducedMotion) triggerPreviewWave();
    }
  }, [active, selected?.id, state?.reducedMotion]);
  const handlePreviewPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!selected || state?.reducedMotion || previewWaving || selected.spriteVersionNumber !== 2) return;
    const host = previewSpriteHostRef.current;
    if (!host) return;
    const direction = computePetLookDirection(host.getBoundingClientRect(), { x: event.clientX, y: event.clientY }, selected.spriteVersionNumber);
    setPreviewLookDirection(direction);
  };
  const handlePreviewPointerLeave = () => {
    setPreviewLookDirection(undefined);
  };
  const handleCardPointerMove = (pet: DesktopPet, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (state?.reducedMotion || pet.spriteVersionNumber !== 2) return;
    const sprite = event.currentTarget.querySelector<HTMLElement>(".mc-pet-sprite");
    if (!sprite) return;
    const direction = computePetLookDirection(sprite.getBoundingClientRect(), { x: event.clientX, y: event.clientY }, pet.spriteVersionNumber);
    setCardLookDirections((current) => (current[pet.id] === direction ? current : { ...current, [pet.id]: direction }));
  };
  const handleCardPointerLeave = (petId: string) => {
    setCardLookDirections((current) => (current[petId] === undefined ? current : { ...current, [petId]: undefined }));
  };
  useEffect(() => {
    subscriptionVersion.current += 1;
    setBusy(false);
    setShortcutBusy(false); setRecordingOverlayShortcut(false); setShortcutError("");
    setVisibilityError("");
    sizeWriteRevision.current += 1;
    sizePending.current = false;
    setSizeDraft(null); setSizeError(false);
    // Mark the next snapshot pending before reactivation. Otherwise a search
    // focuses Create for one frame before the button gets disabled.
    setLoading(true);
    // A search can open the size dialog during layout on a cached page.
    // Dismiss it when leaving, before the next visit's navigation runs.
    if (!active || !api) {
      setCustomizing(false);
      return;
    }
    let current = true;
    let receivedState = false;
    setError("");
    const unsubscribe = api.onStateChanged(next => {
      if (!current) return;
      receivedState = true;
      broadcastVersion.current += 1;
      setState(next);
      if (!sizePending.current) { setSizeDraft(null); setSizeError(false); }
    });
    void api.getState().then(next => { if (current && !receivedState) setState(next); }).catch(reason => { if (current) setError(String(reason)); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; subscriptionVersion.current += 1; unsubscribe(); };
  }, [active, api]);
  const run = async (operation: () => Promise<DesktopPetState | void>) => {
    if (!active || !api) return;
    const subscription = subscriptionVersion.current;
    const broadcast = broadcastVersion.current;
    setBusy(true); setError("");
    try {
      const next = await operation();
      if (next !== undefined && subscription === subscriptionVersion.current && broadcast === broadcastVersion.current) setState(next);
    }
    catch (reason) { if (subscription === subscriptionVersion.current) setError(String(reason)); }
    finally { if (subscription === subscriptionVersion.current) setBusy(false); }
  };
  const updateSize = (requestedSize: number) => {
    if (!active || !api) return;
    const size = Math.min(224, Math.max(80, Math.round(requestedSize)));
    const subscription = subscriptionVersion.current;
    const revision = ++sizeWriteRevision.current;
    sizePending.current = true;
    setSizeDraft(size); setSizeError(false);
    // Keep accepting input while serializing the actual persisted writes.
    // An earlier request cannot finish after a later size has been saved.
    sizeWrites.current = sizeWrites.current.then(async () => {
      const broadcast = broadcastVersion.current;
      try {
        const next = await api.update({ size });
        if (subscription === subscriptionVersion.current) {
          if (broadcast === broadcastVersion.current) setState(next);
          if (revision === sizeWriteRevision.current) {
            setSizeDraft(null); setSizeError(false);
          }
        }
      } catch {
        if (subscription === subscriptionVersion.current && revision === sizeWriteRevision.current) {
          setSizeDraft(null);
          setSizeError(true);
        }
      } finally {
        if (subscription === subscriptionVersion.current && revision === sizeWriteRevision.current) sizePending.current = false;
      }
    });
  };
  const create = async () => {
    setCreating(true); setError("");
    try { await onCreatePet(); }
    catch (reason) { setError(String(reason)); }
    finally { setCreating(false); }
  };
  const updateVisibility = async (petVisibility: DesktopPetVisibility) => {
    if (!active || !api || busy || state?.petVisibility === petVisibility) return;
    setVisibilityError("");
    const subscription = subscriptionVersion.current;
    const broadcast = broadcastVersion.current;
    setBusy(true);
    try {
      const next = await api.update({ petVisibility });
      if (subscription === subscriptionVersion.current && broadcast === broadcastVersion.current) setState(next);
    } catch {
      if (subscription === subscriptionVersion.current && broadcast === broadcastVersion.current) {
        setVisibilityError(formatMessage({ id: "settings.pets.visibility.saveError" }));
      }
    } finally {
      if (subscription === subscriptionVersion.current) setBusy(false);
    }
  };
  const saveOverlayShortcut = async (shortcut: string | null) => {
    if (!active || !api?.setOpenAvatarOverlayShortcut || shortcutBusy) return;
    setShortcutBusy(true);
    setShortcutError("");
    const subscription = subscriptionVersion.current;
    const broadcast = broadcastVersion.current;
    try {
      const next = await api.setOpenAvatarOverlayShortcut(shortcut);
      if (subscription === subscriptionVersion.current && broadcast === broadcastVersion.current) setState(next);
      if (subscription === subscriptionVersion.current) setRecordingOverlayShortcut(false);
    } catch (reason) {
      if (subscription === subscriptionVersion.current) {
        setShortcutError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (subscription === subscriptionVersion.current) setShortcutBusy(false);
    }
  };
  const handleOverlayShortcutKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!recordingOverlayShortcut) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      setRecordingOverlayShortcut(false);
      return;
    }
    const binding = shortcutFromEvent(event.nativeEvent);
    if (!binding) return;
    const accelerator = toElectronAccelerator(binding);
    if (!accelerator) {
      setShortcutError(isEn ? "Shortcut must be a single key combination." : "唤出快捷键必须为单次组合键。");
      return;
    }
    void saveOverlayShortcut(accelerator);
  };
  const upgradeCustomPet = async (pet: DesktopPet, spritesheetDataUrl?: string) => {
    if (!active || !api?.updateCustomPet || upgradingPetId) return;
    setUpgradingPetId(pet.id);
    setError("");
    setUpgradeNotice("");
    const subscription = subscriptionVersion.current;
    const broadcast = broadcastVersion.current;
    try {
      const result = await api.updateCustomPet(
        spritesheetDataUrl ? { id: pet.id, spritesheetDataUrl } : { id: pet.id },
      );
      if (subscription !== subscriptionVersion.current) return;
      if (result?.state && broadcast === broadcastVersion.current) setState(result.state);
      else if (result?.upgraded || result?.alreadyLatest) {
        const refreshed = await api.getState();
        if (subscription === subscriptionVersion.current && broadcast === broadcastVersion.current) setState(refreshed);
      }
      if (result?.upgraded === true) {
        setPendingSpriteUpgrade(null);
        setUpgradeNotice(
          isEn ? `Updated ${pet.displayName} to sprite v2.` : `已将 ${pet.displayName} 升级至 v2 精灵图。`,
        );
      } else if (result?.alreadyLatest) {
        setPendingSpriteUpgrade(null);
        setUpgradeNotice(
          isEn ? `${pet.displayName} is already on the latest format.` : `${pet.displayName} 已是最新版本。`,
        );
      } else if (result?.requiresSpritesheetRegeneration || !result?.upgraded) {
        const expected = result?.expectedDimensions ?? { width: 1536, height: 2288 };
        const actual = result?.actualDimensions;
        const dimDetail = actual
          ? `${actual.width}×${actual.height} → ${expected.width}×${expected.height}`
          : `${expected.width}×${expected.height}`;
        setPendingSpriteUpgrade({
          pet,
          upgradeDirectoryPath: result?.upgradeDirectoryPath || pet.upgradeDirectoryPath,
          expectedDimensions: expected,
          actualDimensions: actual,
        });
        setUpgradeNotice(
          isEn
            ? `${pet.displayName} requires a v2 spritesheet (${dimDetail}) before upgrading. Upload a 1536×2288 PNG/WebP or open its folder.`
            : `${pet.displayName} 需要升级为 v2 精灵图（${dimDetail}）后才能完成升级。请上传 1536×2288 PNG/WebP 精灵图或打开宠物目录替换。`,
        );
      }
    } catch (reason) {
      if (subscription === subscriptionVersion.current) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (subscription === subscriptionVersion.current) setUpgradingPetId(null);
    }
  };
  const handleSpritesheetFileSelected = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !pendingSpriteUpgrade) return;
    if (!/^image\/(png|webp)$/i.test(file.type)) {
      setError(isEn ? "Please select a PNG or WebP spritesheet (1536×2288)." : "请选择 PNG 或 WebP 格式的 v2 精灵图（1536×2288）。");
      return;
    }
    const targetPet = pendingSpriteUpgrade.pet;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        void upgradeCustomPet(targetPet, reader.result);
      }
    };
    reader.onerror = () => {
      setError(isEn ? "Failed to read spritesheet file." : "读取精灵图文件失败。");
    };
    reader.readAsDataURL(file);
  };
  const card = (rawPet: DesktopPet) => {
    const pet = resolveOfficialCompanion(rawPet);
    const canUpgradeCustom = Boolean(
      api?.updateCustomPet
      && pet.id.startsWith("custom:")
      && (pet.spriteVersionNumber < 2 || Boolean(pet.upgradeDirectoryPath)),
    );
    const selectButton = (
      <button
        type="button"
        className="settings-pet-card"
        key={canUpgradeCustom ? undefined : pet.id}
        aria-label={`${pet.displayName} ${pet.description}`}
        aria-pressed={state!.selectedPetId === pet.id}
        disabled={busy || upgradingPetId === pet.id}
        onPointerMove={(event) => handleCardPointerMove(pet, event)}
        onPointerLeave={() => handleCardPointerLeave(pet.id)}
        onClick={() => void run(() => api!.update({ selectedPetId: pet.id }))}
      >
        <span className="settings-pet-card-artwork"><PetSprite pet={pet} size={96} active={active} reducedMotion={state!.reducedMotion} lookDirection={state!.reducedMotion ? undefined : cardLookDirections[pet.id]} /></span>
        <span className="settings-pet-card-name">{pet.displayName}</span>
        <span className="settings-pet-card-description">{pet.description}</span>
      </button>
    );
    if (!canUpgradeCustom) return selectButton;
    return (
      <div className="settings-pet-card-shell" key={pet.id}>
        {selectButton}
        <button
          type="button"
          className="settings-action-button settings-pet-card-upgrade"
          data-testid={`pet-upgrade-${pet.id}`}
          aria-label={isEn ? `Update ${pet.displayName}` : `更新 ${pet.displayName}`}
          disabled={busy || Boolean(upgradingPetId)}
          onClick={() => void upgradeCustomPet(pet)}
        >
          {upgradingPetId === pet.id ? (isEn ? "Updating…" : "更新中…") : (isEn ? "Update" : "更新")}
        </button>
      </div>
    );
  };
  if (!api) return <p className="settings-page-note">{t("Mini 仅可在桌面端使用。")}</p>;
  const showMiniButton = <button type="button" className="settings-action-button settings-pets-pill-button" disabled={busy || loading || !state} onClick={() => void run(() => api.toggleMini())}>{formatMessage({ id: state?.miniOpen ? "settings.mini.hide" : "settings.mini.show" })}</button>;
  const previewAnimationState: PetAnimation = previewWaving ? "waving" : "idle";
  const currentVisibility: DesktopPetVisibility = state?.petVisibility === "on-demand" ? "on-demand" : "always-visible";
  const shortcut = companionShortcut(state);
  const displayedOverlayShortcut = shortcut ?? (state?.openAvatarOverlayShortcut
    ? formatShortcutForDisplay(state.openAvatarOverlayShortcut.replaceAll("CommandOrControl", "Mod"))
    : formatMessage({ id: "settings.keyboardShortcuts.externalBrowserLinkShortcut.unassigned" }));
  const canEditOverlayShortcut = typeof api.setOpenAvatarOverlayShortcut === "function";
  const activeShortcutError = shortcutError || state?.openAvatarOverlayShortcutError || "";

  const shortcutPill = (
    <span className="settings-pets-inline-shortcut" data-testid="pet-overlay-shortcut-editor">
      <button
        type="button"
        className="settings-pets-shortcut-pill"
        data-testid="pet-overlay-shortcut-record"
        {...petSearchEntry("shortcut")}
        data-shortcut-recording={recordingOverlayShortcut ? "true" : undefined}
        disabled={!state || shortcutBusy}
        aria-label={isEn ? `Companion shortcut ${displayedOverlayShortcut}` : `智能伙伴快捷键 ${displayedOverlayShortcut}`}
        onClick={() => {
          setShortcutError("");
          setRecordingOverlayShortcut((v) => !v);
        }}
        onKeyDown={handleOverlayShortcutKeyDown}
        onBlur={() => setRecordingOverlayShortcut(false)}
      >
        {recordingOverlayShortcut
          ? (isEn ? "Press shortcut…" : "按下快捷键…")
          : displayedOverlayShortcut}
      </button>
      {state?.openAvatarOverlayShortcut && (
        <>
          <span className={shortcut ? "sr-only" : "settings-pets-error"} data-active={shortcut ? "true" : "false"}>
            {shortcut ? (isEn ? "Active" : "已生效") : (isEn ? "Inactive" : "未激活")}
          </span>
          <button
            type="button"
            className="settings-pets-shortcut-clear"
            data-testid="pet-overlay-shortcut-clear"
            aria-label={isEn ? "Clear shortcut" : "清除快捷键"}
            disabled={!state || shortcutBusy}
            onClick={() => void saveOverlayShortcut(null)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </>
      )}
    </span>
  );

  const subtitleContent = (
    <div className="settings-pets-subtitle-wrap">
      <p className="settings-pets-subtitle">
        {canEditOverlayShortcut ? formatRichMessage({
          id: shortcut ? "settings.mini.descriptionWithShortcutEditor" : "settings.mini.descriptionWithUnassignedShortcutEditor",
        }, { shortcut: () => shortcutPill }) : formatMessage({ id: "settings.mini.descriptionWithoutShortcut" })}
      </p>
      {activeShortcutError && (
        <p className="settings-pets-error" data-testid="pet-overlay-shortcut-error" role="alert">
          {activeShortcutError}
        </p>
      )}
    </div>
  );

  return <>
    {subtitleHost && active ? createPortal(subtitleContent, subtitleHost) : null}
    {toolbarHost ? (
      <>
        {!subtitleHost && subtitleContent}
        {active && createPortal(showMiniButton, toolbarHost)}
      </>
    ) : (
      <div className="settings-pets-intro">
        {subtitleContent}
        {showMiniButton}
      </div>
    )}
    {state?.petVisibility != null && <div className="settings-card" data-testid="pet-visibility-control" {...petSearchEntry("visibility")} tabIndex={-1}>
      <div className="settings-row">
        <div className="settings-row-copy">
          <div className="settings-row-title">{formatMessage({ id: "settings.pets.visibility" })}</div>
          <div className="settings-row-description" id="pets-visibility-description">{formatMessage({ id: "settings.pets.visibility.description" })}</div>
          {visibilityError && <span className="settings-pets-error" data-testid="pet-visibility-error" role="alert">{visibilityError}</span>}
        </div>
        <SelectMenu className="settings-select settings-select-regular" align="end" itemRole="menuitemradio" triggerChevron="regular"
          ariaLabel={formatMessage({ id: "settings.pets.visibility" })} ariaDescribedBy="pets-visibility-description"
          value={currentVisibility} disabled={busy} onValueChange={value => {
            if (value === "on-demand" || value === "always-visible") void updateVisibility(value);
          }} optionDescriptions={{
            "always-visible": formatMessage({ id: "settings.pets.visibility.alwaysVisible.description" }),
            "on-demand": shortcut
              ? formatMessage({ id: "settings.pets.visibility.onDemand.descriptionWithShortcut" }, { shortcut })
              : formatMessage({ id: "settings.pets.visibility.onDemand.descriptionWithoutShortcut" }),
          }}>
          <option value="always-visible">{formatMessage({ id: "settings.pets.visibility.alwaysVisible" })}</option>
          <option value="on-demand">{formatMessage({ id: "settings.pets.visibility.onDemand" })}</option>
        </SelectMenu>
      </div>
    </div>}
    {state && selected && <div className="settings-card settings-pet-preview" onPointerMove={handlePreviewPointerMove} onPointerLeave={handlePreviewPointerLeave}>
      <div className="settings-pet-preview-scene" aria-hidden="true" style={{ height: (customizing ? 224 : displayedSize) * 208 / 192 + 40 }} onClick={() => { if (!state.reducedMotion) triggerPreviewWave(); }}>
        <div className="settings-pet-preview-stage" style={{ height: displayedSize * 208 / 192 + 40 }}>
          <span ref={previewSpriteHostRef} className="settings-pet-preview-sprite-host">
            <PetSprite pet={selected} state={previewAnimationState} size={displayedSize} active={active} reducedMotion={state.reducedMotion} lookDirection={state.reducedMotion || previewWaving ? undefined : previewLookDirection} />
          </span>
          <PetMiniBar />
        </div>
      </div>
      <button type="button" className="settings-action-button settings-pets-pill-button settings-pet-customize" {...petSearchEntry("size")} onClick={() => setCustomizing(true)}>{formatMessage({ id: "settings.pets.preview.customize" })}</button>
    </div>}
    <section className="settings-group settings-pets-group" {...petSearchEntry("collection")} tabIndex={-1}>
      <div className="settings-pets-heading"><h3 className="settings-group-title">{formatMessage({ id: "settings.mini.pets.title" })}</h3>
        <div className="settings-pets-actions"><button type="button" className="settings-icon-button" aria-label={formatMessage({ id: "settings.pets.refresh" })} title={formatMessage({ id: "settings.pets.refresh" })} disabled={busy || loading} onClick={() => void run(() => api.refresh())}><RefreshCw size={16} className={loading ? "animate-spin" : undefined} /></button>
          <button type="button" className="settings-action-button settings-pets-pill-button" {...petSearchEntry("create")} aria-label={formatMessage({ id: "settings.mini.pets.create.accessibleLabel" })} disabled={creating || isCreatingPet || busy || loading} onClick={() => void create()}>{creating || isCreatingPet ? t("正在创建…") : formatMessage({ id: "settings.mini.pets.create.title" })}</button>
        </div>
      </div>
      {loading && !state && <p className="settings-page-note" role="status">{formatMessage({ id: "settings.pets.loadingCustom" })}</p>}
      {upgradeNotice && <p className="settings-page-note" data-testid="pet-upgrade-notice" role="status">{upgradeNotice}</p>}
      {pendingSpriteUpgrade && (
        <div className="settings-card" data-testid="pet-upgrade-regeneration-guide" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "10px 12px" }}>
          <input
            ref={spriteFileInputRef}
            type="file"
            accept="image/png,image/webp"
            data-testid="pet-upgrade-spritesheet-input"
            style={{ display: "none" }}
            onChange={handleSpritesheetFileSelected}
          />
          <button
            type="button"
            className="settings-action-button"
            data-testid="pet-upgrade-upload-btn"
            disabled={busy || Boolean(upgradingPetId)}
            onClick={() => spriteFileInputRef.current?.click()}
          >
            {isEn ? "Upload v2 spritesheet (1536×2288)" : "上传 v2 精灵图 (1536×2288)"}
          </button>
          <button
            type="button"
            className="settings-action-button"
            data-testid="pet-upgrade-open-dir-btn"
            disabled={busy}
            onClick={() => {
              const targetDir = pendingSpriteUpgrade.upgradeDirectoryPath;
              if (targetDir && desktop()?.revealPath) {
                void desktop()!.revealPath!(targetDir);
              } else {
                void run(() => api.openFolder());
              }
            }}
          >
            {isEn ? "Open pet folder" : "打开宠物目录"}
          </button>
        </div>
      )}
      {error && <p className="settings-pets-error" role="alert">{t("无法更新宠物状态：{v0}", { v0: error })}</p>}
      {state && <><div className="settings-pets-grid">
        <button type="button" className="settings-pet-card" aria-label={`${formatMessage({ id: "settings.mini.pets.none.title" })} ${formatMessage({ id: "settings.mini.pets.barOnly.description" })}`} aria-pressed={state.selectedPetId === null} disabled={busy}
          onClick={() => void run(() => api.update({ selectedPetId: null }))}>
          <span className="settings-pet-card-artwork"><PetMiniBar compact /></span><span className="settings-pet-card-name">{formatMessage({ id: "settings.mini.pets.none.title" })}</span><span className="settings-pet-card-description">{formatMessage({ id: "settings.mini.pets.barOnly.description" })}</span>
        </button>
        {state.pets.filter(pet => pet.assetRef).map(card)}
        {state.pets.filter(pet => !pet.assetRef).map(card)}
      </div><div className="settings-pets-folder"><span className="settings-page-note settings-path-description">{state.petDirectory}</span>
        <button type="button" className="settings-action-button settings-pets-open-folder" disabled={busy} onClick={() => void run(() => api.openFolder())}>{formatMessage({ id: "settings.pets.custom.openFolder" })}<ArrowUpRight size={14} /></button></div>
        {state.issues.map(issue => <p className="settings-pets-issue" key={issue} role="alert">{issue}</p>)}
      </>}
    </section>
    {active && customizing && state && selected && (
      <PetCustomizeDialog
        size={displayedSize}
        error={sizeError}
        onClose={() => { setCustomizing(false); if (!sizePending.current && sizeError) { setSizeDraft(null); setSizeError(false); } }}
        onSize={updateSize}
      />
    )}
  </>;
}

function PetMiniBar({ compact = false }: { compact?: boolean }) {
  return (
    <span className={`settings-pet-mini-bar${compact ? " is-compact" : ""}`} aria-hidden="true">
      <span className="settings-pet-mini-bar-item">
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8.5 3H4.2A1.7 1.7 0 0 0 2.5 4.7v7.1a1.7 1.7 0 0 0 1.7 1.7h7.1a1.7 1.7 0 0 0 1.7-1.7V7.5" />
          <path d="M11.6 2.3a1.25 1.25 0 0 1 1.8 1.8L8.2 9.3l-2.3.5.5-2.3 5.2-5.2Z" />
        </svg>
      </span>
      <span className="settings-pet-mini-bar-divider" />
      <span className="settings-pet-mini-bar-item">
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round">
          <path d="M3.5 6.8v2.4" />
          <path d="M6.5 4.2v7.6" />
          <path d="M9.5 5.6v4.8" />
          <path d="M12.5 7v2" />
        </svg>
      </span>
      <span className="settings-pet-mini-bar-divider" />
      <span className="settings-pet-mini-bar-item">
        <ChevronDown size={15} />
      </span>
    </span>
  );
}

function PetCustomizeDialog({
  size,
  error,
  onClose,
  onSize,
}: {
  size: number;
  error: boolean;
  onClose(): void;
  onSize(size: number): void;
}) {
  const { t, formatMessage } = useI18n();
  const focus = useFocusTrap(true);
  useEscapeKey(onClose, true, focus);
  return createPortal(<div className="settings-pet-customize-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={focus} className="settings-pet-customize-dialog" role="dialog" aria-modal="true" aria-labelledby="pet-customize-title" tabIndex={-1}>
      <header><h3 id="pet-customize-title">{formatMessage({ id: "settings.pets.preview.customize.title" })}</h3><button type="button" className="mc-icon-btn" aria-label={t("关闭")} onClick={onClose}><X size={18} /></button></header>
      <div className="settings-pet-size-row">
        <div className="settings-pet-size-copy"><label htmlFor="minicode-pet-size">{formatMessage({ id: "settings.pets.size" })}</label><span role={error ? "alert" : undefined} className={error ? "settings-pet-size-error" : undefined}>{formatMessage({ id: error ? "settings.pets.size.saveError" : "settings.pets.size.description" })}</span></div>
        <div className="settings-pet-size-control"><input id="minicode-pet-size" className="settings-pet-size" type="range" min={80} max={224} step={1} value={size} aria-label={formatMessage({ id: "settings.pets.size" })}
          style={{ background: `linear-gradient(to right, var(--accent-primary) ${(size - 80) / 144 * 100}%, var(--border-subtle) ${(size - 80) / 144 * 100}%)` }}
          onChange={event => onSize(Number(event.currentTarget.value))} />
          <button type="button" className="settings-action-button" disabled={size === 112} onClick={() => onSize(112)}>{formatMessage({ id: "settings.pets.size.reset" })}</button>
        </div>
      </div>
    </section>
  </div>, document.body);
}

export default SourcePetsTab;
