import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { sanitizeCodexChildEnv } from './transport.ts';

const DEFAULT_BUNDLED_TIMEOUT_MS = 8_000;
const MAX_BUNDLED_STDOUT_BYTES = 32 * 1024 * 1024;
const STOP_KILL_MS = 500;
const catalogDiagnostics = channel('ai-pier.codex.model-catalog');

export type CodexBundledModel = Record<string, unknown> & { slug: string };

interface BundledCacheEntry {
  mtimeMs: number;
  size: number;
  models: readonly CodexBundledModel[];
}

interface BundledLoadOutcome {
  models: readonly CodexBundledModel[];
  cacheable: boolean;
}

const bundledCache = new Map<string, BundledCacheEntry>();
const bundledInFlight = new Map<string, Promise<readonly CodexBundledModel[]>>();

export function clearBundledCodexModelCache(): void {
  bundledCache.clear();
  bundledInFlight.clear();
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isBundledModel(value: unknown): value is CodexBundledModel {
  return isPlainRecord(value) && typeof value.slug === 'string' && value.slug.trim().length > 0;
}

async function resolveExecutableStat(
  executable: string,
  env: NodeJS.ProcessEnv,
): Promise<{ path: string; mtimeMs: number; size: number } | undefined> {
  const candidates =
    isAbsolute(executable) || executable.includes('/')
      ? [executable]
      : (env.PATH ?? '')
          .split(delimiter)
          .filter(Boolean)
          .map((dir) => join(dir, executable));
  for (const candidate of candidates) {
    try {
      const resolvedPath = await realpath(candidate);
      const info = await stat(resolvedPath);
      if (info.isFile()) return { path: resolvedPath, mtimeMs: info.mtimeMs, size: info.size };
    } catch {
      continue;
    }
  }
  return undefined;
}

async function runBundledModelsCommand(
  executable: string,
  home: string,
  timeoutMs: number,
  baseEnv: NodeJS.ProcessEnv,
): Promise<BundledLoadOutcome> {
  return new Promise<BundledLoadOutcome>((resolve) => {
    const child = spawn(executable, ['debug', 'models', '--bundled'], {
      env: sanitizeCodexChildEnv(baseEnv, home),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let overflowed = false;
    let timedOut = false;

    const finish = (outcome: BundledLoadOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const killChild = () => {
      child.kill('SIGTERM');
      const hardKill = setTimeout(() => child.kill('SIGKILL'), STOP_KILL_MS);
      hardKill.unref?.();
      child.once('close', () => clearTimeout(hardKill));
    };

    const timer = setTimeout(() => {
      timedOut = true;
      catalogDiagnostics.publish({ stage: 'bundled-load', outcome: 'timeout' });
      killChild();
      finish({ models: [], cacheable: false });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      if (overflowed) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BUNDLED_STDOUT_BYTES) {
        overflowed = true;
        catalogDiagnostics.publish({ stage: 'bundled-load', outcome: 'stdout_limit_exceeded' });
        killChild();
        finish({ models: [], cacheable: true });
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.resume();

    child.once('error', (error: NodeJS.ErrnoException) => {
      catalogDiagnostics.publish({
        stage: 'bundled-load',
        outcome: 'spawn_error',
        code: error.code ?? error.name,
      });
      finish({ models: [], cacheable: false });
    });

    child.once('close', (code) => {
      if (timedOut || overflowed) return;
      if (code !== 0) {
        catalogDiagnostics.publish({
          stage: 'bundled-load',
          outcome: 'unsupported',
          exitCode: code,
        });
        finish({ models: [], cacheable: true });
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        catalogDiagnostics.publish({ stage: 'bundled-load', outcome: 'empty_output' });
        finish({ models: [], cacheable: true });
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isPlainRecord(parsed) || !Array.isArray(parsed.models)) {
          catalogDiagnostics.publish({ stage: 'bundled-load', outcome: 'invalid_schema' });
          finish({ models: [], cacheable: true });
          return;
        }
        finish({ models: parsed.models.filter(isBundledModel), cacheable: true });
      } catch {
        catalogDiagnostics.publish({ stage: 'bundled-load', outcome: 'parse_error' });
        finish({ models: [], cacheable: true });
      }
    });
  });
}

export async function loadBundledCodexModels(
  executable: string,
  home: string,
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<readonly CodexBundledModel[]> {
  const env = options?.env ?? process.env;
  const timeoutMs =
    options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_BUNDLED_TIMEOUT_MS;
  const resolved = await resolveExecutableStat(executable, env);
  if (!resolved) {
    return (await runBundledModelsCommand(executable, home, timeoutMs, env)).models;
  }

  const cached = bundledCache.get(resolved.path);
  if (cached && cached.mtimeMs === resolved.mtimeMs && cached.size === resolved.size) {
    return cached.models;
  }

  const inFlightKey = `${resolved.path}\0${resolved.mtimeMs}\0${resolved.size}`;
  const pending = bundledInFlight.get(inFlightKey);
  if (pending) return pending;

  const task = runBundledModelsCommand(resolved.path, home, timeoutMs, env)
    .then((outcome) => {
      if (outcome.cacheable) {
        bundledCache.set(resolved.path, {
          mtimeMs: resolved.mtimeMs,
          size: resolved.size,
          models: outcome.models,
        });
      }
      return outcome.models;
    })
    .finally(() => {
      if (bundledInFlight.get(inFlightKey) === task) bundledInFlight.delete(inFlightKey);
    });
  bundledInFlight.set(inFlightKey, task);
  return task;
}
