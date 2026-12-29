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

if (typeof globalThis.ResizeObserver === "undefined") {
  class ResizeObserverPolyfill {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    writable: true,
    value: ResizeObserverPolyfill,
  });
  if (typeof window !== "undefined") {
    Object.defineProperty(window, "ResizeObserver", {
      configurable: true,
      writable: true,
      value: ResizeObserverPolyfill,
    });
  }
}

// Node 22 undici's `new Response(blob)` calls `blob.stream()`, which jsdom's
// Blob implementation does not define. Provide a standard ReadableStream
// wrapper so Response/Blob tests run identically across Node 22+ and jsdom.
if (
  typeof Blob !== "undefined"
  && typeof Blob.prototype.stream !== "function"
  && typeof ReadableStream !== "undefined"
) {
  Object.defineProperty(Blob.prototype, "stream", {
    configurable: true,
    writable: true,
    value(this: Blob) {
      const blob = this;
      return new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            const buffer = typeof blob.arrayBuffer === "function"
              ? await blob.arrayBuffer()
              : await new Promise<ArrayBuffer>((resolve, reject) => {
                  const reader = new FileReader();
                  reader.onload = () => resolve(reader.result as ArrayBuffer);
                  reader.onerror = () => reject(reader.error ?? new Error("Failed to read Blob"));
                  reader.readAsArrayBuffer(blob);
                });
            if (buffer.byteLength > 0) {
              controller.enqueue(new Uint8Array(buffer));
            }
            controller.close();
          } catch (error) {
            controller.error(error);
          }
        },
      });
    },
  });
}

// JSDOM has no module Worker. Component tests exercise the real tokenizer;
// the worker transport has separate tests and real Electron verification.
vi.mock("../../src/lib/code-highlighting-worker-client", () => ({
  highlightCodeInWorker: async (...args: Parameters<typeof import("../../src/lib/code-highlighting").highlightCode>) =>
    (await import("../../src/lib/code-highlighting")).highlightCode(...args),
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
    const { waitComposerDraftRecovery, useAppStore } = await import("../../src/stores");
    await waitComposerDraftRecovery();
    const preference = useAppStore.getState().reducedMotionPreference;
    const reducedMotion = preference !== "off";
    document.documentElement.setAttribute("data-reduced-motion", String(reducedMotion));
    useAppStore.setState({ reducedMotion });
    useAppStore.setState({ activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {} });
    const { resetComposerDraftStorageForTests } = await import("../../src/stores/composer-drafts");
    await resetComposerDraftStorageForTests();
  }
  const { resetEditorDraftStorageForTests } = await import("../../src/stores/editor-drafts");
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
  // IndexedDB completes on native macrotasks; component fake clocks must not
  // stall draft persistence before their own cleanup hook gets to run.
  vi.useRealTimers();
  if (typeof window !== "undefined" && (window as Window & { __zustandStore?: unknown }).__zustandStore) {
    const { waitComposerDraftRecovery, waitEditorDraftRecovery } = await import("../../src/stores");
    await Promise.all([waitComposerDraftRecovery(), waitEditorDraftRecovery()]);
    // Startup specs reset modules. Drain the same storage instances as their store.
    const [{ flushComposerDrafts }, { flushEditorDrafts }] = await Promise.all([
      import("../../src/stores/composer-drafts"), import("../../src/stores/editor-drafts"),
    ]);
    await Promise.all([flushComposerDrafts(), flushEditorDrafts()]);
  }
});

afterAll(async () => {
  // Expanded diffs load Monaco lazily. Finish the module graph while this
  // file's browser environment still exists, including imports after cleanup.
  await vi.dynamicImportSettled();
});
