import {
  errorMessageFromResponseText,
  fetchWithTimeout,
  type FetchTimeoutOptions,
} from "../protocol/api";

type RetryOptions = {
  attempts?: number;
  delaysMs?: number[];
  cacheKey?: string;
} & FetchTimeoutOptions;

interface RetryableError extends Error {
  retryable?: boolean;
}

interface SharedInFlightLoad {
  promise: Promise<unknown>;
  controller: AbortController;
  waiters: number;
}

const DEFAULT_STARTUP_RETRY_DELAYS_MS = [250, 700, 1400];
const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504]);
const inFlightLoads = new Map<string, SharedInFlightLoad>();

const delay = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const createAbortError = (signal?: AbortSignal): unknown =>
  signal?.reason ?? new DOMException("Aborted", "AbortError");

export const formatSettingsLoadError = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  if (/failed to fetch|networkerror|load failed/i.test(message)) {
    return "暂时无法连接 MiniCode 后端，请等待桌面后端启动完成后重试。";
  }
  return message || "请求失败。";
};

const isRetryableLoadError = (error: unknown, callerSignal?: AbortSignal): boolean => {
  if (callerSignal?.aborted) return false;
  if (error instanceof Error && (error as RetryableError).retryable === true) return true;
  if (error instanceof Error && error.name === "AbortError") {
    // AbortError while caller signal is NOT aborted indicates fetchWithTimeout
    // internal startup timeout rather than explicit caller cancellation.
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /failed to fetch|networkerror|load failed|timed? ?out|请求超时/i.test(message);
};

const awaitWithCallerSignal = <T,>(
  shared: SharedInFlightLoad,
  callerSignal?: AbortSignal | null,
): Promise<T> => {
  if (!callerSignal) {
    shared.waiters += 1;
    return shared.promise.finally(() => {
      shared.waiters = Math.max(0, shared.waiters - 1);
    }) as Promise<T>;
  }
  if (callerSignal.aborted) {
    return Promise.reject(createAbortError(callerSignal));
  }
  shared.waiters += 1;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const releaseWaiter = () => {
      shared.waiters = Math.max(0, shared.waiters - 1);
      if (shared.waiters === 0) {
        shared.controller.abort();
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      releaseWaiter();
      reject(createAbortError(callerSignal));
    };
    callerSignal.addEventListener("abort", onAbort, { once: true });
    shared.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener("abort", onAbort);
        shared.waiters = Math.max(0, shared.waiters - 1);
        resolve(value as T);
      },
      (error) => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener("abort", onAbort);
        shared.waiters = Math.max(0, shared.waiters - 1);
        reject(error);
      },
    );
  });
};

export const fetchJsonWithStartupRetry = async <T,>(
  url: string,
  init: RequestInit,
  options: RetryOptions = {},
): Promise<T> => {
  if (options.cacheKey) {
    if (init.signal?.aborted) {
      throw createAbortError(init.signal);
    }
    const existing = inFlightLoads.get(options.cacheKey);
    if (existing) {
      return await awaitWithCallerSignal<T>(existing, init.signal);
    }

    const controller = new AbortController();
    const { signal: callerSignal, ...sharedInit } = init;
    const loadPromise = fetchJsonWithStartupRetryInner<T>(
      url,
      { ...sharedInit, signal: controller.signal },
      options,
    );
    const shared: SharedInFlightLoad = {
      promise: loadPromise,
      controller,
      waiters: 0,
    };
    inFlightLoads.set(options.cacheKey, shared);
    const clear = () => {
      if (inFlightLoads.get(options.cacheKey!) === shared) {
        inFlightLoads.delete(options.cacheKey!);
      }
    };
    void loadPromise.then(clear, clear);
    return await awaitWithCallerSignal<T>(shared, callerSignal);
  }

  return await fetchJsonWithStartupRetryInner<T>(url, init, options);
};

const fetchJsonWithStartupRetryInner = async <T,>(
  url: string,
  init: RequestInit,
  options: RetryOptions,
): Promise<T> => {
  const delaysMs = options.delaysMs ?? DEFAULT_STARTUP_RETRY_DELAYS_MS;
  const attempts = Math.max(1, options.attempts ?? delaysMs.length + 1);
  let lastError: unknown = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const res = await fetchWithTimeout(url, init, options);
      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        const error: RetryableError = new Error(errorMessageFromResponseText(bodyText, res.statusText));
        if (RETRYABLE_HTTP_STATUSES.has(res.status)) {
          error.retryable = true;
        }
        throw error;
      }
      return await res.json() as T;
    } catch (error) {
      lastError = error;
      const canRetry = attempt < attempts - 1 && isRetryableLoadError(error, init.signal ?? undefined);
      if (!canRetry) break;
      await delay(delaysMs[Math.min(attempt, delaysMs.length - 1)] ?? 500, init.signal ?? undefined);
    }
  }

  throw lastError;
};
