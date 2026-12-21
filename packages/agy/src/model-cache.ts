import type { ReplyModels } from '@ai-pier/core';

export const DEFAULT_AGY_MODEL_FRESH_TTL_MS = 10 * 60_000;
export const DEFAULT_AGY_MODEL_STALE_TTL_MS = 60 * 60_000;

export interface AgyModelReadOptions {
  refresh?: boolean;
}

export interface AgyModelCacheOptions {
  load: () => Promise<ReplyModels>;
  freshTtlMs?: number;
  staleTtlMs?: number;
  now?: () => number;
  onRefreshError?: (error: unknown) => void;
}

export interface AgyModelCache {
  read(options?: AgyModelReadOptions): Promise<ReplyModels>;
  seed(catalog: ReplyModels): void;
  peek(): ReplyModels | undefined;
  clear(): void;
}

function stripSessionCurrent(catalog: ReplyModels): ReplyModels {
  return {
    controls: catalog.controls,
    models: catalog.models,
  };
}

export function createAgyModelCache(options: AgyModelCacheOptions): AgyModelCache {
  const freshTtlMs = options.freshTtlMs ?? DEFAULT_AGY_MODEL_FRESH_TTL_MS;
  const staleTtlMs = Math.max(freshTtlMs, options.staleTtlMs ?? DEFAULT_AGY_MODEL_STALE_TTL_MS);
  const now = options.now ?? Date.now;

  let cached: { at: number; catalog: ReplyModels } | undefined;
  let inFlight: Promise<ReplyModels> | undefined;

  function fetchCatalog(background: boolean): Promise<ReplyModels> {
    if (!inFlight) {
      const task = options
        .load()
        .then((catalog) => {
          const base = stripSessionCurrent(catalog);
          if (base.models.length > 0) {
            cached = { at: now(), catalog: base };
          }
          return base;
        })
        .finally(() => {
          if (inFlight === task) inFlight = undefined;
        });
      inFlight = task;
    }
    const current = inFlight;
    if (background) {
      // Suppress unhandled rejections on detached refreshes while preserving rejection for awaiters.
      void current.catch((error: unknown) => {
        options.onRefreshError?.(error);
      });
    }
    return current;
  }

  return {
    read(readOptions?: AgyModelReadOptions) {
      if (readOptions?.refresh) {
        return fetchCatalog(false);
      }
      if (cached) {
        const age = now() - cached.at;
        if (age >= 0 && age < freshTtlMs) {
          return Promise.resolve(cached.catalog);
        }
        if (age < staleTtlMs) {
          fetchCatalog(true);
          return Promise.resolve(cached.catalog);
        }
      }
      return fetchCatalog(false);
    },
    seed(catalog: ReplyModels) {
      const base = stripSessionCurrent(catalog);
      if (base.models.length > 0) {
        cached = { at: now(), catalog: base };
      }
    },
    peek() {
      return cached?.catalog;
    },
    clear() {
      cached = undefined;
      inFlight = undefined;
    },
  };
}
