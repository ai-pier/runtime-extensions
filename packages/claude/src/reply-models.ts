import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { LRUCache } from 'lru-cache';
import { PierError, type ReplyControls, type ReplyModel, type ReplyModels } from '@ai-pier/core';
import { claudeMissingCliError, isMissingExecutableError } from './executable.ts';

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
  let flags: Promise<ReplyControls> | undefined;
  let flagsExecutable: string | undefined;

  function readFlags(target: string) {
    if (flags && flagsExecutable === target) return flags;
    flagsExecutable = target;
    flags = run(target, ['--help'], { env, timeout: 5000 })
      .then(({ stdout }) => ({
        model: /^\s+--model\s/m.test(stdout),
        effort: /^\s+--effort\s/m.test(stdout),
      }))
      .catch((error: unknown) => {
        flags = undefined;
        flagsExecutable = undefined;
        throw error;
      });
    return flags;
  }

  async function discoverNative(cwd: string): Promise<ReplyModels> {
    const target = resolveTarget();
    const abortController = new AbortController();
    let native: ReturnType<typeof query> | undefined;
    const timeout = setTimeout(() => abortController.abort(), 10_000);
    try {
      const controls = await readFlags(target);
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

  const probe = options.discover ?? discoverNative;

  function fetchCatalog(cwd: string, background: boolean): Promise<ReplyModels> {
    let task = inFlight.get(cwd);
    if (!task) {
      task = probe(cwd)
        .then((catalog) => {
          catalogs.set(cwd, { at: now(), catalog });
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

  return (cwd: string, readOptions?: ReplyModelReadOptions) => {
    if (readOptions?.refresh) {
      return fetchCatalog(cwd, false);
    }
    const currentTime = now();
    const cached = catalogs.get(cwd);
    if (cached) {
      const age = currentTime - cached.at;
      if (age >= 0 && age < freshTtlMs) {
        return Promise.resolve(cached.catalog);
      }
      if (age < staleTtlMs) {
        fetchCatalog(cwd, true);
        return Promise.resolve(cached.catalog);
      }
    } else {
      const recent = findRecentSnapshot(currentTime);
      if (recent) {
        fetchCatalog(cwd, true);
        return Promise.resolve(recent.catalog);
      }
    }
    return fetchCatalog(cwd, false);
  };
}
