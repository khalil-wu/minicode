import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, MoreHorizontal, RefreshCw, X } from "../lib/icons";
import { desktop, type DesktopPet, type DesktopPetState } from "../desktop/runtime";
import { computePetLookDirection, PetSprite, type PetAnimation } from "../pets/PetSprite";
import { SourcePetIcon } from "../pets/SourcePetIcon";
import { useI18n } from "../i18n";
import { useFocusTrap } from "../hooks/useFocusTrap";
import "./SourcePetsTab.css";

export function SourcePetsTab({ active = true, onCreatePet, isCreatingPet = false, toolbarHost }: {
  active?: boolean; onCreatePet: () => void | Promise<void>; isCreatingPet?: boolean; toolbarHost?: HTMLElement | null;
}) {
  const { t } = useI18n();
  const api = desktop()?.pets;
  const [state, setState] = useState<DesktopPetState>();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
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
  const selected = state?.pets.find(pet => pet.id === state.selectedPetId);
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
    sizeWriteRevision.current += 1;
    sizePending.current = false;
    setSizeDraft(null); setSizeError(false);
    if (!active || !api) return;
    let current = true;
    let receivedState = false;
    setLoading(true); setError("");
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
  const card = (pet: DesktopPet) => <button type="button" className="settings-pet-card" key={pet.id}
    aria-label={`${pet.displayName} ${pet.description}`} aria-pressed={state!.selectedPetId === pet.id} disabled={busy}
    onPointerMove={(event) => handleCardPointerMove(pet, event)}
    onPointerLeave={() => handleCardPointerLeave(pet.id)}
    onClick={() => void run(() => api!.update({ selectedPetId: pet.id }))}>
    <span className="settings-pet-card-artwork"><PetSprite pet={pet} size={96} active={active} reducedMotion={state!.reducedMotion} lookDirection={state!.reducedMotion ? undefined : cardLookDirections[pet.id]} /></span>
    <span className="settings-pet-card-name">{pet.displayName}</span><span className="settings-pet-card-description">{pet.description}</span>
  </button>;
  if (!api) return <p className="settings-page-note">{t("Mini 仅可在桌面端使用。")}</p>;
  const showMiniButton = <button type="button" className="settings-action-button" disabled={busy || loading || !state} onClick={() => void run(() => api.toggleMini())}>{t(state?.miniOpen ? "隐藏 Mini" : "显示 Mini")}</button>;
  const previewAnimationState: PetAnimation = previewWaving ? "waving" : "idle";
  return <>
    {toolbarHost ? (active && createPortal(showMiniButton, toolbarHost)) : <div className="settings-pets-intro"><p className="settings-page-note">{t("Mini 管理聊天并显示需要关注的事项")}</p>{showMiniButton}</div>}
    {state && selected && <div className="settings-card settings-pet-preview" onPointerMove={handlePreviewPointerMove} onPointerLeave={handlePreviewPointerLeave}>
      <div className="settings-pet-preview-scene" aria-hidden="true" style={{ height: Math.ceil(displayedSize * 208 / 192) + 56 }} onClick={() => { if (!state.reducedMotion) triggerPreviewWave(); }}>
        <span ref={previewSpriteHostRef} style={{ display: "inline-flex" }}>
          <PetSprite pet={selected} state={previewAnimationState} size={displayedSize} active={active} reducedMotion={state.reducedMotion} lookDirection={state.reducedMotion || previewWaving ? undefined : previewLookDirection} />
        </span>
        <PetMiniBar />
      </div>
      <button type="button" className="settings-action-button settings-pet-customize" onClick={() => setCustomizing(true)}>{t("自定义")}</button>
    </div>}
    <section className="settings-group settings-pets-group">
      <div className="settings-pets-heading"><h3 className="settings-group-title">{t("我的虚拟宠物")}</h3>
        <div className="settings-pets-actions"><button type="button" className="settings-icon-button" aria-label={t("刷新宠物")} title={t("刷新")} disabled={busy || loading} onClick={() => void run(() => api.refresh())}><RefreshCw size={16} className={loading ? "animate-spin" : undefined} /></button>
          <button type="button" className="settings-action-button" aria-label={t("创建宠物")} disabled={creating || isCreatingPet || busy || loading} onClick={() => void create()}>{t(creating || isCreatingPet ? "正在创建…" : "创建")}</button>
        </div>
      </div>
      {loading && !state && <p className="settings-page-note" role="status">{t("正在加载宠物…")}</p>}
      {error && <p className="settings-pets-error" role="alert">{t("无法更新宠物状态：{v0}", { v0: error })}</p>}
      {state && <><div className="settings-pets-grid">
        <button type="button" className="settings-pet-card" aria-label={`${t("无")} ${t("轻量级 Mini 小伙伴")}`} aria-pressed={state.selectedPetId === null} disabled={busy}
          onClick={() => void run(() => api.update({ selectedPetId: null }))}>
          <span className="settings-pet-card-artwork"><PetMiniBar compact /></span><span className="settings-pet-card-name">{t("无")}</span><span className="settings-pet-card-description">{t("轻量级 Mini 小伙伴")}</span>
        </button>
        {state.pets.filter(pet => pet.assetRef).map(card)}
        {state.pets.filter(pet => !pet.assetRef).map(card)}
      </div><div className="settings-pets-folder"><span className="settings-page-note settings-path-description">{state.petDirectory}</span>
        <button type="button" className="settings-action-button settings-pets-open-folder" disabled={busy} onClick={() => void run(() => api.openFolder())}>{t("打开文件夹")}<ArrowUpRight size={14} /></button></div>
        {state.issues.map(issue => <p className="settings-pets-issue" key={issue} role="alert">{issue}</p>)}
      </>}
    </section>
    {active && customizing && state && selected && <PetCustomizeDialog size={displayedSize} error={sizeError} onClose={() => { setCustomizing(false); if (!sizePending.current && sizeError) { setSizeDraft(null); setSizeError(false); } }} onSize={updateSize} />}
  </>;
}

function PetMiniBar({ compact = false }: { compact?: boolean }) {
  return <span className={`settings-pet-mini-bar${compact ? " is-compact" : ""}`} aria-hidden="true"><SourcePetIcon active={false} /><span>Mini</span><MoreHorizontal size={16} /></span>;
}

function PetCustomizeDialog({ size, error, onClose, onSize }: { size: number; error: boolean; onClose(): void; onSize(size: number): void }) {
  const { t } = useI18n();
  const focus = useFocusTrap(true);
  return createPortal(<div className="settings-pet-customize-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={focus} className="settings-pet-customize-dialog" role="dialog" aria-modal="true" aria-labelledby="pet-customize-title" tabIndex={-1}
      onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
      <header><h3 id="pet-customize-title">{t("自定义虚拟宠物")}</h3><button type="button" className="mc-icon-btn" aria-label={t("关闭")} onClick={onClose}><X size={18} /></button></header>
      <div className="settings-pet-size-row">
        <div className="settings-pet-size-copy"><label htmlFor="minicode-pet-size">{t("虚拟宠物大小")}</label><span role={error ? "alert" : undefined} className={error ? "settings-pet-size-error" : undefined}>{t(error ? "无法保存虚拟宠物大小，请重试。" : "调整虚拟宠物大小")}</span></div>
        <div className="settings-pet-size-control"><input id="minicode-pet-size" className="settings-pet-size" type="range" min={80} max={224} step={1} value={size} aria-label={t("虚拟宠物大小")}
          style={{ background: `linear-gradient(to right, var(--accent-primary) ${(size - 80) / 144 * 100}%, var(--border-subtle) ${(size - 80) / 144 * 100}%)` }}
          onChange={event => onSize(Number(event.currentTarget.value))} />
          <button type="button" className="settings-action-button" disabled={size === 112} onClick={() => onSize(112)}>{t("重置")}</button>
        </div>
      </div>
    </section>
  </div>, document.body);
}

export default SourcePetsTab;
