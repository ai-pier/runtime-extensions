import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { LRUCache } from 'lru-cache';
import { PierError, type ReplyControls, type ReplyModel, type ReplyModels } from '@ai-pier/core';
import {
  claudeExecutableFingerprint,
  claudeMissingCliError,
  isMissingExecutableError,
} from './executable.ts';

const run = promisify(execFile);

export const DEFAULT_MODEL_CATALOG_FRESH_TTL_MS = 10 * 60_000;
export const DEFAULT_MODEL_CATALOG_STALE_TTL_MS = 60 * 60_000;
const DEFAULT_MAX_ENTRIES = 32;

export interface ReplyModelReadOptions {
  refresh?: boolean;
}

export interface ReplyModelReaderOptions {
  agent?: string;
  freshTtlMs?: number;
  staleTtlMs?: number;
  maxEntries?: number;
  now?: () => number;
  discover?: (cwd: string) => Promise<ReplyModels>;
}

export type ReplyModelReader = (
  cwd: string,
  options?: ReplyModelReadOptions,
) => Promise<ReplyModels>;

interface CachedCatalog {
  at: number;
  catalog: ReplyModels;
  generation: number;
}

export function createReplyModelReader(
  executable: string | (() => string),
  env: NodeJS.ProcessEnv,
  options: ReplyModelReaderOptions = {},
): ReplyModelReader {
  const agent = options.agent ?? 'claude';
  const freshTtlMs = options.freshTtlMs ?? DEFAULT_MODEL_CATALOG_FRESH_TTL_MS;
  const staleTtlMs = Math.max(freshTtlMs, options.staleTtlMs ?? DEFAULT_MODEL_CATALOG_STALE_TTL_MS);
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const resolveTarget = () => (typeof executable === 'function' ? executable() : executable);

  // Bounded LRU of resolved per-cwd catalogs; freshness and SWR windows are evaluated
  // against `now()` so background refreshes preserve stale snapshots deterministically.
  const catalogs = new LRUCache<string, CachedCatalog>({ max: maxEntries });
  const inFlight = new Map<string, Promise<ReplyModels>>();
  let cachedFlags: { key: string; controls: ReplyControls } | undefined;
  let flagsInFlight:
    | { key?: string; generation: number; promise: Promise<ReplyControls> }
    | undefined;
  let flagsGeneration = 0;
  let catalogExecutableKey: string | undefined;
  let binaryGeneration = 0;
  let writeSeq = 0;

  async function readFlags(
    target: string,
    refresh: boolean,
    providedKey?: string,
  ): Promise<ReplyControls> {
    const key = providedKey ?? (await claudeExecutableFingerprint(target, env));
    if (!refresh && key !== undefined && cachedFlags?.key === key) {
      return cachedFlags.controls;
    }
    if (!refresh && flagsInFlight && flagsInFlight.key === key) {
      return flagsInFlight.promise;
    }
    const gen = ++flagsGeneration;
    const task = run(target, ['--help'], { env, timeout: 5000 })
      .then(({ stdout }) => {
        const controls: ReplyControls = {
          model: /^\s+--model\s/m.test(stdout),
          effort: /^\s+--effort\s/m.test(stdout),
        };
        if (gen === flagsGeneration) {
          // Never persist empty/truncated --help results; only cache valid capabilities
          // keyed by the exact executable (path, realpath, mtimeMs, size).
          if (key !== undefined && (controls.model || controls.effort)) {
            cachedFlags = { key, controls };
          } else if (cachedFlags?.key === key) {
            cachedFlags = undefined;
          }
        }
        return controls;
      })
      .finally(() => {
        if (flagsInFlight?.promise === task) flagsInFlight = undefined;
      });
    flagsInFlight = { key, generation: gen, promise: task };
    return task;
  }

  async function discoverNative(
    cwd: string,
    refresh = false,
    executableKey?: string,
  ): Promise<ReplyModels> {
    const target = resolveTarget();
    const abortController = new AbortController();
    let native: ReturnType<typeof query> | undefined;
    const timeout = setTimeout(() => abortController.abort(), 10_000);
    try {
      const controls = await readFlags(target, refresh, executableKey);
      if (!controls.model && !controls.effort) return { controls, models: [] };
      // Keep the SDK control channel open for discovery without submitting a user prompt.
      const prompt = {
        async *[Symbol.asyncIterator]() {
          const signal = abortController.signal;
          if (!signal.aborted)
            await new Promise<void>((done) =>
              signal.addEventListener('abort', () => done(), { once: true }),
            );
        },
      };
      native = query({
        prompt,
        options: {
          cwd,
          env,
          pathToClaudeCodeExecutable: target,
          abortController,
          persistSession: false,
          strictMcpConfig: true,
          mcpServers: {},
          mcpServersDelivery: 'argv',
          tools: [],
          settings: { disableAllHooks: true },
          settingSources: ['user', 'project', 'local'],
        },
      });
      const reported = await native.supportedModels();
      const models = new Map<string, ReplyModel>();
      for (const row of reported) {
        if (!row.value || models.has(row.value)) continue;
        const efforts =
          controls.effort && row.supportsEffort
            ? (row.supportedEffortLevels ?? []).map((id) => ({ id, description: '' }))
            : [];
        const effortKinds =
          efforts.length > 0
            ? Object.fromEntries(efforts.map(({ id }) => [id, 'standard' as const]))
            : undefined;
        models.set(row.value, {
          id: row.value,
          name: row.displayName || row.value,
          description: row.description,
          ...(row.resolvedModel &&
            row.resolvedModel !== row.value && { aliases: [row.resolvedModel] }),
          ...(row.value === 'default' && { isDefault: true, defaultSource: 'native' as const }),
          efforts,
          ...(effortKinds && { effortKinds }),
        });
      }
      const nativeDefault = models.get('default');
      return {
        controls,
        models: [...models.values()],
        ...(nativeDefault && { current: { model: nativeDefault.id } }),
      };
    } catch (error) {
      if (error instanceof PierError) throw error;
      if (isMissingExecutableError(error)) throw claudeMissingCliError(agent);
      throw new PierError('model_catalog_unavailable', '暂时无法从原生客户端读取可用模型。', 502);
    } finally {
      clearTimeout(timeout);
      abortController.abort();
      native?.close();
    }
  }

  function fetchCatalog(
    cwd: string,
    background: boolean,
    refresh: boolean,
    executableKey?: string,
  ): Promise<ReplyModels> {
    let task = refresh ? undefined : inFlight.get(cwd);
    if (!task) {
      const binGen = binaryGeneration;
      const reqSeq = ++writeSeq;
      const runProbe = options.discover
        ? options.discover(cwd)
        : discoverNative(cwd, refresh, executableKey);
      task = runProbe
        .then((catalog) => {
          // Never persist empty catalogs, results from a prior binary generation, or a
          // slower background SWR finishing after a newer explicit refresh: true.
          const existing = catalogs.get(cwd);
          if (
            binGen === binaryGeneration &&
            catalog.models.length > 0 &&
            (!existing || reqSeq >= existing.generation)
          ) {
            catalogs.set(cwd, { at: now(), catalog, generation: reqSeq });
          }
          return catalog;
        })
        .finally(() => {
          if (inFlight.get(cwd) === task) inFlight.delete(cwd);
        });
      inFlight.set(cwd, task);
    }
    if (background) {
      // Detach background rejection handling while keeping `task` rejected for synchronous awaiters.
      void task.catch(() => {});
    }
    return task;
  }

  function findRecentSnapshot(currentTime: number): CachedCatalog | undefined {
    let latest: CachedCatalog | undefined;
    for (const entry of catalogs.values()) {
      const age = currentTime - entry.at;
      if (age < 0 || age >= staleTtlMs) continue;
      if (!latest || entry.at > latest.at) latest = entry;
    }
    return latest;
  }

  function readWithCache(
    cwd: string,
    readOptions?: ReplyModelReadOptions,
    executableKey?: string,
  ): Promise<ReplyModels> {
    if (readOptions?.refresh) {
      return fetchCatalog(cwd, false, true, executableKey);
    }
    const currentTime = now();
    const cached = catalogs.get(cwd);
    if (cached) {
      const age = currentTime - cached.at;
      if (age >= 0 && age < freshTtlMs) {
        return Promise.resolve(cached.catalog);
      }
      if (age < staleTtlMs) {
        fetchCatalog(cwd, true, false, executableKey);
        return Promise.resolve(cached.catalog);
      }
    } else {
      const recent = findRecentSnapshot(currentTime);
      if (recent) {
        fetchCatalog(cwd, true, false, executableKey);
        return Promise.resolve(recent.catalog);
      }
    }
    return fetchCatalog(cwd, false, false, executableKey);
  }

  if (options.discover) {
    return (cwd: string, readOptions?: ReplyModelReadOptions) => readWithCache(cwd, readOptions);
  }

  return async (cwd: string, readOptions?: ReplyModelReadOptions) => {
    const executableKey = await claudeExecutableFingerprint(resolveTarget(), env);
    if (executableKey !== catalogExecutableKey) {
      if (catalogExecutableKey !== undefined) {
        binaryGeneration += 1;
        catalogs.clear();
        inFlight.clear();
        cachedFlags = undefined;
      }
      catalogExecutableKey = executableKey;
    }
    return readWithCache(cwd, readOptions, executableKey);
  };
}
