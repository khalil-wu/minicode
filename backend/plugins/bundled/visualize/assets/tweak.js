/**
 * MiniCode Visualize Tweak Runtime Bridge
 * Mirrors Codex `visualize/assets/tweak.js` contract:
 * - Allows authored HTML fragments to register up to 12 design controls per component
 *   (`addSlider`, `addColorPicker`, `addToggle`, `addSelect`) without hardcoding panel UI.
 * - Forwards control descriptors and live updates to the host bridge via `postMessage`
 *   when hosted, while staying completely inert (`supported === false`) in standalone mode.
 */
(function (root) {
  "use strict";

  const MAX_CONTROLS_PER_GROUP = 12;
  const MAX_SELECT_OPTIONS = 12;
  const SAFE_REFERENCE_RE = /^[A-Za-z0-9_.\-/:@$#]{1,120}$/;

  let groupSeq = 0;
  const registry = new Map();

  function postToHost(type, payload) {
    try {
      if (root.parent && root.parent !== root && typeof root.parent.postMessage === "function") {
        root.parent.postMessage({ source: "minicode-visualize-tweak", type, payload }, "*");
        return true;
      }
    } catch {
      // Ignore cross-origin host failures in standalone preview.
    }
    return false;
  }

  function sanitizeReference(ref) {
    if (typeof ref !== "string") return undefined;
    const trimmed = ref.trim();
    return SAFE_REFERENCE_RE.test(trimmed) ? trimmed : undefined;
  }

  function clampNumber(value, min, max) {
    let num = Number(value);
    if (!Number.isFinite(num)) num = Number.isFinite(min) ? min : 0;
    if (Number.isFinite(min)) num = Math.max(min, num);
    if (Number.isFinite(max)) num = Math.min(max, num);
    return num;
  }

  class Tweak {
    constructor(options = {}) {
      this._id = `tweak-group-${++groupSeq}`;
      this._container = options.container || null;
      this._onChange = typeof options.onChange === "function" ? options.onChange : () => {};
      this._label =
        (typeof options.label === "string" && options.label.trim()) ||
        (this._container && typeof this._container.getAttribute === "function"
          ? this._container.getAttribute("aria-label") || this._container.id || this._id
          : this._id);
      this._controls = [];
      this._disposed = false;
      this.supported = Boolean(root.parent && root.parent !== root);
      registry.set(this._id, this);
      this._sync();
    }

    _assertCapacity() {
      if (this._disposed) throw new Error("Tweak group has been disposed.");
      if (this._controls.length >= MAX_CONTROLS_PER_GROUP) {
        throw new Error(`Tweak supports at most ${MAX_CONTROLS_PER_GROUP} controls per component.`);
      }
    }

    _register(control) {
      this._assertCapacity();
      this._controls.push(control);
      this._sync();
      return control.id;
    }

    addSlider(target, property, opts = {}) {
      if (!target || typeof target !== "object") throw new TypeError("addSlider requires a target object");
      const min = Number.isFinite(Number(opts.min)) ? Number(opts.min) : 0;
      const max = Number.isFinite(Number(opts.max)) ? Number(opts.max) : 100;
      const step = Number.isFinite(Number(opts.step)) && Number(opts.step) > 0 ? Number(opts.step) : 1;
      const initial = clampNumber(target[property], min, max);
      target[property] = initial;
      return this._register({
        id: `${this._id}:c${this._controls.length + 1}`,
        kind: "slider",
        target,
        property: String(property),
        label: String(opts.label || property),
        min,
        max,
        step,
        unit: typeof opts.unit === "string" ? opts.unit.slice(0, 16) : undefined,
        reference: sanitizeReference(opts.reference),
        initialValue: initial,
      });
    }

    addColorPicker(target, property, opts = {}) {
      if (!target || typeof target !== "object") throw new TypeError("addColorPicker requires a target object");
      const initial = typeof target[property] === "string" ? target[property] : "#0169cc";
      target[property] = initial;
      return this._register({
        id: `${this._id}:c${this._controls.length + 1}`,
        kind: "color",
        target,
        property: String(property),
        label: String(opts.label || property),
        reference: sanitizeReference(opts.reference),
        initialValue: initial,
      });
    }

    addToggle(target, property, opts = {}) {
      if (!target || typeof target !== "object") throw new TypeError("addToggle requires a target object");
      const initial = Boolean(target[property]);
      target[property] = initial;
      return this._register({
        id: `${this._id}:c${this._controls.length + 1}`,
        kind: "toggle",
        target,
        property: String(property),
        label: String(opts.label || property),
        reference: sanitizeReference(opts.reference),
        initialValue: initial,
      });
    }

    addSelect(target, property, opts = {}) {
      if (!target || typeof target !== "object") throw new TypeError("addSelect requires a target object");
      const rawOptions = Array.isArray(opts.options) ? opts.options.slice(0, MAX_SELECT_OPTIONS) : [];
      const options = rawOptions.map((item) =>
        typeof item === "string"
          ? { label: item, value: item }
          : { label: String(item?.label ?? item?.value ?? ""), value: String(item?.value ?? item?.label ?? "") },
      );
      const initial = String(target[property] ?? options[0]?.value ?? "");
      target[property] = initial;
      return this._register({
        id: `${this._id}:c${this._controls.length + 1}`,
        kind: "select",
        target,
        property: String(property),
        label: String(opts.label || property),
        options,
        reference: sanitizeReference(opts.reference),
        initialValue: initial,
      });
    }

    applyValue(controlId, nextValue) {
      const ctrl = this._controls.find((item) => item.id === controlId);
      if (!ctrl) return false;
      if (ctrl.kind === "slider") {
        ctrl.target[ctrl.property] = clampNumber(nextValue, ctrl.min, ctrl.max);
      } else if (ctrl.kind === "toggle") {
        ctrl.target[ctrl.property] = Boolean(nextValue);
      } else if (ctrl.kind === "color") {
        if (typeof nextValue === "string" && /^#[0-9a-fA-F]{3,8}$/.test(nextValue.trim())) {
          ctrl.target[ctrl.property] = nextValue.trim();
        }
      } else if (ctrl.kind === "select") {
        const str = String(nextValue);
        if (ctrl.options.some((opt) => opt.value === str)) {
          ctrl.target[ctrl.property] = str;
        }
      }
      this._onChange({ controlId, property: ctrl.property, value: ctrl.target[ctrl.property] });
      return true;
    }

    reset() {
      for (const ctrl of this._controls) {
        ctrl.target[ctrl.property] = ctrl.initialValue;
      }
      this._onChange({ reset: true });
      this._sync();
    }

    serialize() {
      const variantEl =
        this._container && typeof this._container.closest === "function"
          ? this._container.closest("[data-variant]")
          : null;
      return {
        id: this._id,
        label: this._label,
        variant: variantEl ? variantEl.getAttribute("data-variant") : null,
        visible: this._container ? !this._container.hidden : true,
        controls: this._controls.map((ctrl) => ({
          id: ctrl.id,
          kind: ctrl.kind,
          label: ctrl.label,
          value: ctrl.target[ctrl.property],
          initialValue: ctrl.initialValue,
          ...(ctrl.kind === "slider" ? { min: ctrl.min, max: ctrl.max, step: ctrl.step, unit: ctrl.unit } : {}),
          ...(ctrl.kind === "select" ? { options: ctrl.options } : {}),
          ...(ctrl.reference ? { reference: ctrl.reference } : {}),
        })),
      };
    }

    _sync() {
      if (!this.supported || this._disposed) return;
      postToHost("tweak:register", this.serialize());
    }

    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      registry.delete(this._id);
      if (this.supported) postToHost("tweak:dispose", { id: this._id });
    }
  }

  if (typeof root.addEventListener === "function") {
    root.addEventListener("message", (event) => {
      const data = event?.data;
      if (!data || data.source !== "minicode-visualize-host") return;
      if (data.type === "tweak:set" && data.payload) {
        const group = registry.get(data.payload.groupId);
        if (group) group.applyValue(data.payload.controlId, data.payload.value);
      } else if (data.type === "tweak:reset") {
        if (data.payload?.groupId) {
          registry.get(data.payload.groupId)?.reset();
        } else {
          for (const group of registry.values()) group.reset();
        }
      }
    });
  }

  root.Tweak = Tweak;
})(typeof globalThis !== "undefined" ? globalThis : window);
