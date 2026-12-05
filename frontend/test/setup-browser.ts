import { afterAll, afterEach, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  const target = (typeof Storage !== "undefined" ? Object.create(Storage.prototype) : {}) as Storage;
  Object.defineProperties(target, {
    length: {
      configurable: true,
      get() {
        return store.size;
      },
    },
    clear: {
      configurable: true,
      writable: true,
      value() {
        store.clear();
      },
    },
    getItem: {
      configurable: true,
      writable: true,
      value(key: string) {
        return store.has(String(key)) ? store.get(String(key))! : null;
      },
    },
    key: {
      configurable: true,
      writable: true,
      value(index: number) {
        return Array.from(store.keys())[index] ?? null;
      },
    },
    removeItem: {
      configurable: true,
      writable: true,
      value(key: string) {
        store.delete(String(key));
      },
    },
    setItem: {
      configurable: true,
      writable: true,
      value(key: string, value: string) {
        store.set(String(key), String(value));
      },
    },
  });
  return target;
}

function isWorkingStorage(candidate: unknown): candidate is Storage {
  const storage = candidate as Partial<Storage> | undefined;
  return Boolean(
    storage
    && typeof storage.getItem === "function"
    && typeof storage.setItem === "function"
    && typeof storage.clear === "function",
  );
}

function ensureFunctionalStorage(name: "localStorage" | "sessionStorage"): void {
  const winStorage = typeof window !== "undefined" ? (window as unknown as Record<string, unknown>)[name] : undefined;
  if (isWorkingStorage(winStorage)) {
    if (!isWorkingStorage((globalThis as Record<string, unknown>)[name])) {
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: winStorage });
    }
    return;
  }
  const globalStorage = (globalThis as Record<string, unknown>)[name];
  if (isWorkingStorage(globalStorage)) {
    if (typeof window !== "undefined") {
      Object.defineProperty(window, name, { configurable: true, writable: true, value: globalStorage });
    }
    return;
  }
  const fallback = createMemoryStorage();
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: fallback });
  if (typeof window !== "undefined") {
    Object.defineProperty(window, name, { configurable: true, writable: true, value: fallback });
  }
}

if (typeof window !== "undefined") {
  ensureFunctionalStorage("localStorage");
  ensureFunctionalStorage("sessionStorage");
}

// JSDOM has no module Worker. Component tests exercise the real tokenizer;
// the worker transport has separate tests and real Electron verification.
vi.mock("../src.v2/lib/code-highlighting-worker-client", () => ({
  highlightCodeInWorker: async (...args: Parameters<typeof import("../src.v2/lib/code-highlighting").highlightCode>) =>
    (await import("../src.v2/lib/code-highlighting")).highlightCode(...args),
}));

// JSDOM has no layout observer. Geometry/lifetime specs install their own
// callbacks; other UI specs still need the browser API at shared primitives.
// This shared setup also runs for Node-only store and projection specs.
if (typeof Element !== "undefined") Element.prototype.scrollIntoView = vi.fn();
// JSDOM has no view transitions; the update itself still runs synchronously.
if (typeof document !== "undefined") document.startViewTransition = ((update: () => void) => { update(); }) as unknown as Document["startViewTransition"];
beforeEach(async () => {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("prefers-reduced-motion"), media: query, addEventListener() {}, removeEventListener() {} })));
  // Only a real renderer store installs this handle. Partial store mocks and
  // pure Node specs must not import a second store merely to run setup.
  if (typeof window !== "undefined" && (window as Window & { __zustandStore?: unknown }).__zustandStore) {
    const { waitComposerDraftRecovery, useAppStore } = await import("../src.v2/stores");
    await waitComposerDraftRecovery();
    const preference = useAppStore.getState().reducedMotionPreference;
    const reducedMotion = preference !== "off";
    document.documentElement.setAttribute("data-reduced-motion", String(reducedMotion));
    useAppStore.setState({ reducedMotion });
    useAppStore.setState({ activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {} });
    const { resetComposerDraftStorageForTests } = await import("../src.v2/stores/composer-drafts");
    await resetComposerDraftStorageForTests();
  }
  const { resetEditorDraftStorageForTests } = await import("../src.v2/stores/editor-drafts");
  await resetEditorDraftStorageForTests();
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  // JSDOM does not observe viewport intersections. Visibility and animation
  // scenarios install their own observer or use the real Electron renderer.
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(async () => {
  if (typeof window !== "undefined" && (window as Window & { __zustandStore?: unknown }).__zustandStore) {
    const { waitComposerDraftRecovery, waitEditorDraftRecovery } = await import("../src.v2/stores");
    await Promise.all([waitComposerDraftRecovery(), waitEditorDraftRecovery()]);
    // Startup specs reset modules. Drain the same storage instances as their store.
    const [{ flushComposerDrafts }, { flushEditorDrafts }] = await Promise.all([
      import("../src.v2/stores/composer-drafts"), import("../src.v2/stores/editor-drafts"),
    ]);
    await Promise.all([flushComposerDrafts(), flushEditorDrafts()]);
  }
});

afterAll(async () => {
  // Expanded diffs load Monaco lazily. Finish the module graph while this
  // file's browser environment still exists, including imports after cleanup.
  await vi.dynamicImportSettled();
});
