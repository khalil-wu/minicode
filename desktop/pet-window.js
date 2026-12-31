"use strict";
const sprite = document.getElementById("pet");
const activity = document.getElementById("activity");
const error = document.getElementById("error");
const miniBar = document.getElementById("mini-bar");
const miniOpen = document.getElementById("mini-open");
const miniMenu = document.getElementById("mini-menu");
const miniCount = document.getElementById("mini-count");
let state;
let spriteKey = "";
let timer;
let frame = 0;
let currentAnimation = "";
let drag;
let hover = false;
let pointerInteractive = false;
let composingTask = null;
let spriteFailed = false;
let lastPointer = null;
let initializedMiniState = false;
let wasMiniOpen = false;
let lastSelectedPetId = null;
let wavingPending = false;
const pendingTasks = new Set();
const actionErrors = new Map();
const followupDrafts = new Map();
const followupErrors = new Map();
// Codex 49173 avatarOverlay.* / petOverlay.* source messages for the Mini overlay.
const PET_COPY = {
  zh: {
    "avatarOverlay.statusRunning": "正在运行",
    "avatarOverlay.statusWaiting": "需要输入",
    "avatarOverlay.statusReview": "就绪",
    "avatarOverlay.statusFailed": "已拦截",
    "avatarOverlay.statusInfo": "信息",
    "avatarOverlay.openNotification": "打开通知",
    "avatarOverlay.dismissNotification": "关闭“{title}”",
    "avatarOverlay.notificationList": "动态通知",
    "avatarOverlay.notificationFollowUpInput": "继续跟进 {title}",
    "avatarOverlay.notificationFollowUpPlaceholder": "继续跟进",
    "avatarOverlay.notificationFollowUpError": "无法发送回复",
    "petOverlay.hideMini": "隐藏迷你界面",
    "petOverlay.closeMini": "关闭 Mini",
    "petOverlay.settings": "设置",
  },
  en: {
    "avatarOverlay.statusRunning": "Running",
    "avatarOverlay.statusWaiting": "Needs input",
    "avatarOverlay.statusReview": "Ready",
    "avatarOverlay.statusFailed": "Blocked",
    "avatarOverlay.statusInfo": "Info",
    "avatarOverlay.openNotification": "Open notification",
    "avatarOverlay.dismissNotification": "Dismiss {title}",
    "avatarOverlay.notificationList": "Activity notifications",
    "avatarOverlay.notificationFollowUpInput": "Follow up on {title}",
    "avatarOverlay.notificationFollowUpPlaceholder": "Follow up",
    "avatarOverlay.notificationFollowUpError": "Unable to send reply",
    "petOverlay.hideMini": "Hide Mini",
    "petOverlay.closeMini": "Close Mini",
    "petOverlay.settings": "Settings",
  },
};
const STATUS_COPY_KEYS = {
  running: "avatarOverlay.statusRunning",
  waiting: "avatarOverlay.statusWaiting",
  failed: "avatarOverlay.statusFailed",
  review: "avatarOverlay.statusReview",
};
function copyFor(locale) {
  return /^zh/i.test(String(locale || "")) ? PET_COPY.zh : PET_COPY.en;
}
function formatCopy(key, values = {}) {
  const table = state && state.copy && typeof state.copy[key] === "string" ? state.copy : copyFor(state && state.locale);
  const template = table[key] ?? PET_COPY.en[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (_, name) => values[name] === undefined ? "" : String(values[name]));
}
const showError = reason => { spriteFailed = false; error.textContent = String(reason); error.hidden = false; };
const showSpriteError = reason => { showError(reason); spriteFailed = true; sprite.hidden = true; };
const act = (action, payload) => { void window.miniPet.act(action, payload).catch(showError); };
function pointerInteraction(enabled) {
  if (pointerInteractive === enabled) return;
  pointerInteractive = enabled; act("pointer-interaction", { enabled });
}
async function submitTaskAction(task, action) {
  pendingTasks.add(task.id); for (const item of task.actions) actionErrors.delete(item.id); renderActivity();
  try { await window.miniPet.act("task-action", { taskId: task.id, actionId: action.id }); }
  catch (reason) { actionErrors.set(action.id, String(reason)); }
  finally { pendingTasks.delete(task.id); renderActivity(); }
}
function renderActivity() {
  // Replacing a composing textarea aborts the platform IME. Apply the latest
  // task state after compositionend while retaining the user's candidate text.
  if (composingTask !== null) return;
  const focused = document.activeElement;
  const editing = focused?.matches(".notice-followup textarea") ? { taskId: focused.dataset.taskId, start: focused.selectionStart, end: focused.selectionEnd } : null;
  const chinese = /^zh/i.test(state.locale);
  activity.hidden = state.activity.tasks.length === 0;
  activity.style.maxHeight = `${state.layout.noticeHeight}px`;
  activity.replaceChildren(...state.activity.tasks.map(task => {
    const card = document.createElement("div"); card.className = "notice"; card.setAttribute("role", "group"); card.setAttribute("aria-label", task.title);
    const open = document.createElement("button"); open.type = "button"; open.className = "notice-open"; open.setAttribute("aria-label", formatCopy("avatarOverlay.openNotification"));
    const copy = document.createElement("span"); copy.className = "notice-copy";
    const title = document.createElement("span"); title.className = "notice-title"; title.textContent = task.title;
    const status = document.createElement("span"); status.className = "notice-status"; status.textContent = formatCopy(STATUS_COPY_KEYS[task.status] || "avatarOverlay.statusInfo"); copy.append(title, status); open.append(copy);
    open.addEventListener("click", () => act("open-task", { id: task.id }));
    const dismiss = document.createElement("button"); dismiss.type = "button"; dismiss.className = "notice-dismiss"; dismiss.textContent = "×";
    dismiss.setAttribute("aria-label", formatCopy("avatarOverlay.dismissNotification", { title: task.title }));
    dismiss.addEventListener("click", () => act("dismiss-task", { taskId: task.id, turnKey: task.turnKey }));
    const heading = document.createElement("div"); heading.className = "notice-heading"; heading.append(open, dismiss); card.append(heading);
    card.addEventListener("contextmenu", event => { event.preventDefault(); event.stopPropagation(); act("task-context-menu", { taskId: task.id }); });
    if (task.detail) { const detail = document.createElement("p"); detail.className = "notice-detail"; detail.textContent = task.detail; card.append(detail); }
    if (task.actions?.length) {
      const actions = document.createElement("div"); actions.className = "notice-actions";
      for (const action of task.actions) {
        const button = document.createElement("button"); button.type = "button"; button.textContent = action.label; button.disabled = pendingTasks.has(task.id);
        button.addEventListener("click", () => { void submitTaskAction(task, action); }); actions.append(button);
      }
      card.append(actions);
      const failure = task.actions.map(action => actionErrors.get(action.id)).find(Boolean);
      if (failure) { const message = document.createElement("p"); message.className = "notice-error"; message.setAttribute("role", "alert"); message.textContent = failure; card.append(message); }
    }
    if (task.followUpAllowed) {
      const form = document.createElement("form"); form.className = "notice-followup";
      const input = document.createElement("textarea"); input.rows = 1; input.dataset.taskId = task.id;
      input.placeholder = formatCopy("avatarOverlay.notificationFollowUpPlaceholder");
      input.setAttribute("aria-label", formatCopy("avatarOverlay.notificationFollowUpInput", { title: task.title }));
      input.value = followupDrafts.get(task.id) || "";
      input.addEventListener("input", () => followupDrafts.set(task.id, input.value));
      input.addEventListener("compositionstart", () => { composingTask = task.id; });
      input.addEventListener("compositionend", () => { followupDrafts.set(task.id, input.value); composingTask = null; renderActivity(); });
      input.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && composingTask !== task.id) { event.preventDefault(); form.requestSubmit(); }
      });
      input.addEventListener("pointerdown", () => { void window.miniPet.act("focus-followup", { taskId: task.id }).then(() => input.focus()).catch(showError); });
      const send = document.createElement("button"); send.type = "submit"; send.textContent = chinese ? "发送" : "Send"; send.disabled = pendingTasks.has(task.id);
      form.append(input, send);
      form.addEventListener("submit", async event => {
        event.preventDefault();
        const prompt = followupDrafts.get(task.id) || "";
        if (!prompt.trim() || pendingTasks.has(task.id)) return;
        pendingTasks.add(task.id); followupErrors.delete(task.id); renderActivity();
        try {
          await window.miniPet.act("task-followup", { taskId: task.id, prompt });
          if (followupDrafts.get(task.id) === prompt) followupDrafts.delete(task.id);
        } catch (reason) { followupErrors.set(task.id, String(reason)); }
        finally { pendingTasks.delete(task.id); renderActivity(); }
      });
      card.append(form);
      if (followupErrors.has(task.id)) { const message = document.createElement("p"); message.className = "notice-error"; message.setAttribute("role", "alert"); message.textContent = formatCopy("avatarOverlay.notificationFollowUpError"); message.title = followupErrors.get(task.id); card.append(message); }
    }
    return card;
  }));
  if (editing) {
    const input = [...activity.querySelectorAll("textarea")].find(input => input.dataset.taskId === editing.taskId);
    if (input) { input.focus({ preventScroll: true }); input.setSelectionRange(editing.start, editing.end); }
  }
  requestAnimationFrame(() => act("element-size-changed", { height: activity.scrollHeight }));
}
function computeEyeLookFrame(rect, point, spriteVersionNumber) {
  // SKL-07: Codex v2 16-direction eye tracking across Row 9 (sectors 0..7) & Row 10 (sectors 8..15).
  if (spriteVersionNumber !== 2 || !rect || !point) return null;
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) return null;
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const dx = point.x - (rect.left + rect.width / 2);
  const dy = point.y - (rect.top + rect.height / 2);
  if (Math.hypot(dx, dy) <= 1) return null;
  const sector = Math.round((((180 / Math.PI) * Math.atan2(dx, -dy) + 360) % 360) / 22.5) % 16;
  return { row: 9 + Math.floor(sector / 8), column: sector % 8 };
}

function draw(row, column) {
  const selected = state.pets.find(pet => pet.id === state.selectedPetId);
  const rows = selected.spriteVersionNumber === 2 ? 11 : 9;
  sprite.style.backgroundSize = `800% ${rows * 100}%`;
  sprite.style.backgroundPosition = `${column / 7 * 100}% ${row / (rows - 1) * 100}%`;
}
function animate() {
  clearTimeout(timer);
  if (!state || state.selectedPetId === null || !state.petVisible || !state.miniOpen) return;
  const selected = state.pets.find(pet => pet.id === state.selectedPetId);
  if (!selected) return;
  const baseAnimation = drag
    ? drag.direction
    : hover
      ? "jumping"
      : state.activity.waiting
        ? "waiting"
        : state.activity.running
          ? "running"
          : state.activity.failed
            ? "failed"
            : state.activity.review
              ? "review"
              : wavingPending && state.animations?.states?.waving
                ? "waving"
                : "idle";
  if (baseAnimation !== "waving" && baseAnimation !== "idle") {
    wavingPending = false;
  }
  const reduced = state.reducedMotion;
  // SKL-07: In idle state on v2 sprites, apply 16-direction eye tracking when cursor is active.
  if (baseAnimation === "idle") {
    const pointer = state.cursorPosition || lastPointer;
    const lookFrame = computeEyeLookFrame(sprite.getBoundingClientRect?.(), pointer, selected.spriteVersionNumber);
    if (lookFrame) {
      currentAnimation = "look";
      frame = 0;
      draw(lookFrame.row, lookFrame.column);
      return;
    }
  }
  if (currentAnimation !== baseAnimation) { currentAnimation = baseAnimation; frame = 0; }
  const idle = state.animations.idleDurations.map((duration, column) => ({ row: 0, column, duration: duration * state.animations.idleHoldMultiplier }));
  const row = state.animations.states[baseAnimation];
  const frames = row ? Array.from({ length: row[1] }, (_, column) => ({ row: row[0], column, duration: row[column === row[1] - 1 ? 3 : 2] })) : idle;
  if (baseAnimation === "waving") {
    if (reduced) {
      wavingPending = false;
      frame = 0;
      draw(frames[0].row, frames[0].column);
      return;
    }
    const current = frames[frame] || frames[0];
    draw(current.row, current.column);
    timer = setTimeout(() => {
      if (frame + 1 < frames.length) {
        frame += 1;
      } else {
        wavingPending = false;
        frame = 0;
      }
      animate();
    }, current.duration);
    return;
  }
  const loop = ["idle", "running", "waiting", "review", "running-left", "running-right"].includes(baseAnimation);
  const sequence = loop ? frames : [...frames, ...frames, ...frames, ...idle];
  if (reduced) { frame = 0; draw(sequence[0].row, sequence[0].column); return; }
  const current = sequence[frame];
  draw(current.row, current.column);
  timer = setTimeout(() => { frame = frame + 1 < sequence.length ? frame + 1 : loop ? 0 : frames.length * 3; animate(); }, current.duration);
}
async function apply(next) {
  const prevMiniOpen = initializedMiniState ? wasMiniOpen : Boolean(next.miniOpen);
  const prevPetId = initializedMiniState ? lastSelectedPetId : next.selectedPetId;
  initializedMiniState = true;
  wasMiniOpen = Boolean(next.miniOpen);
  lastSelectedPetId = next.selectedPetId;
  if (
    next.wakeWave === true
    || (!prevMiniOpen && Boolean(next.miniOpen))
    || (prevPetId !== null && next.selectedPetId !== null && prevPetId !== next.selectedPetId)
  ) {
    wavingPending = true;
  }
  state = next;
  if (!state.miniOpen) { drag = null; hover = false; lastPointer = null; wavingPending = false; sprite.dataset.dragging = "false"; miniBar.dataset.dragging = "false"; pointerInteraction(false); }
  const actionIds = new Set(state.activity.tasks.flatMap(task => (task.actions ?? []).map(action => action.id)));
  for (const id of actionErrors.keys()) if (!actionIds.has(id)) actionErrors.delete(id);
  document.documentElement.lang = next.locale;
  if (document.documentElement.dataset) {
    document.documentElement.dataset.petVisibility = next.petVisibility || "always-visible";
  }
  sprite.style.width = `${state.size}px`;
  sprite.style.height = `${state.size * 208 / 192}px`;
  renderActivity();
  // SKL-08: Keep the Mini capsule control bar (open button, notification count badge,
  // and `···` menu) visible alongside the selected pet whenever Mini is open and visible.
  activity.setAttribute("aria-label", formatCopy("avatarOverlay.notificationList"));
  miniBar.hidden = !state.petVisible || !state.miniOpen;
  miniCount.hidden = state.activity.tasks.length === 0;
  miniCount.textContent = String(state.activity.tasks.length);
  miniOpen.setAttribute("aria-label", /^zh/i.test(state.locale) ? "打开 MiniCode" : "Open MiniCode");
  miniMenu.setAttribute("aria-label", /^zh/i.test(state.locale) ? "Mini 菜单" : "Mini menu");
  if (state.selectedPetId === null) {
    spriteKey = ""; sprite.hidden = true;
    if (spriteFailed) { error.hidden = true; spriteFailed = false; }
    animate(); return;
  }
  const selected = state.pets.find(pet => pet.id === state.selectedPetId);
  if (!selected) { showSpriteError(`Selected pet is unavailable: ${state.selectedPetId}`); return; }
  sprite.setAttribute("aria-label", selected.displayName);
  sprite.hidden = !state.petVisible;
  const key = `${selected.id}:${selected.updatedAt}`;
  if (key !== spriteKey) {
    spriteKey = key;
    let image;
    try { image = await window.miniPet.getSprite(selected.id); }
    catch (reason) { if (key === spriteKey) showSpriteError(reason); return; }
    if (key !== spriteKey) return;
    sprite.style.backgroundImage = `url("${image}")`;
    if (spriteFailed) { error.hidden = true; spriteFailed = false; }
  }
  animate();
}
sprite.addEventListener("pointerenter", () => { hover = true; animate(); });
sprite.addEventListener("pointerleave", () => { hover = false; animate(); });
function startDrag(event) {
  if (event.button !== 0) return;
  const element = event.currentTarget;
  drag = { element, id: event.pointerId, x: event.screenX, y: event.screenY, startX: event.screenX, startY: event.screenY, moved: false, direction: "running-right" }; element.dataset.dragging = "true"; element.setPointerCapture(event.pointerId);
  act("drag-start", { x: event.screenX, y: event.screenY }); animate();
}
function moveDrag(event) {
  if (drag?.id !== event.pointerId) return;
  if (!drag.moved && Math.abs(event.screenX - drag.startX) < 4 && Math.abs(event.screenY - drag.startY) < 4) return;
  drag.moved = true;
  if (event.screenX !== drag.x) drag.direction = event.screenX < drag.x ? "running-left" : "running-right";
  drag.x = event.screenX;
  drag.y = event.screenY;
  act("drag-move", { x: event.screenX, y: event.screenY }); animate();
}
function endDrag(event) {
  if (drag?.id !== event.pointerId) return;
  const { moved, element } = drag;
  act("drag-end", { x: moved ? event.type === "pointerup" ? event.screenX : drag.x : drag.startX,
    y: moved ? event.type === "pointerup" ? event.screenY : drag.y : drag.startY }); drag = null; element.dataset.dragging = "false";
  if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
  animate();
  if (!moved && event.type === "pointerup") act("open-main");
}
for (const element of [sprite, miniBar]) {
  element.addEventListener("pointerdown", startDrag);
  element.addEventListener("pointermove", moveDrag);
  element.addEventListener("pointerup", endDrag);
  element.addEventListener("pointercancel", endDrag);
  element.addEventListener("lostpointercapture", endDrag);
}
miniOpen.addEventListener("click", event => { if (event.detail === 0) act("open-main"); });
miniMenu.addEventListener("pointerdown", event => event.stopPropagation());
miniMenu.addEventListener("click", () => act("context-menu"));
miniBar.addEventListener("contextmenu", event => { event.preventDefault(); act("context-menu"); });
sprite.addEventListener("contextmenu", event => { event.preventDefault(); act("context-menu"); });
document.addEventListener("mousemove", event => {
  pointerInteraction(Boolean(drag || event.target?.closest?.("#pet, #mini-bar, .notice, #error:not([hidden])")));
  if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
    lastPointer = { x: event.clientX, y: event.clientY };
    if (!drag && !hover) animate();
  }
});
document.addEventListener("mouseleave", () => {
  lastPointer = null;
  if (!drag) {
    pointerInteraction(false);
    animate();
  }
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && state?.petVisibility === "on-demand" && state?.miniOpen) {
    event.preventDefault();
    act("dismiss-on-demand");
  }
});
window.miniPet.onFocusFollowup?.(taskId => {
  const input = [...activity.querySelectorAll("textarea")].find(item => item.dataset.taskId === taskId);
  if (input) input.focus();
});
window.miniPet.onState(next => { void apply(next).catch(showError); });
window.miniPet.onError(showError);
void window.miniPet.getState().then(apply).catch(showError);
