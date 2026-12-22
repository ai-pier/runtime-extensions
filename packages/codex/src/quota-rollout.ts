import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import { LRUCache } from 'lru-cache';
import { meaningful, rolloutRateLimitsSchema, type RateLimitSnapshot } from './quota-schema.ts';
import { rolloutRateLimitsToSnapshot } from './quota-projection.ts';
import { scanRolloutLines, scanRolloutLinesReverse } from './rollout-scan.ts';

const MAX_DATE_BUCKETS = 2;
const MAX_CANDIDATE_FILES = 5;
const HEAD_SCAN_MAX_BYTES = 64 * 1024;
const TAIL_SCAN_MAX_BYTES = 512 * 1024;
const MAX_CACHED_FILES = 24;

const tokenCountFrameSchema = z.object({
  type: z.literal('event_msg'),
  timestamp: z.iso.datetime({ offset: true }),
  payload: z.object({
    type: z.literal('token_count'),
    rate_limits: rolloutRateLimitsSchema,
  }),
});

const sessionMetaFrameSchema = z.object({
  type: z.literal('session_meta'),
  payload: z.object({
    model_provider: z.string().min(1),
  }),
});

export interface RolloutRateLimitObservation {
  observedAt: string;
  observedMs: number;
  snapshot: RateLimitSnapshot;
}

/**
 * Stat-only signature for `<CODEX_HOME>/auth.json` (never reads credentials).
 * Returns `'absent'` when missing, `null` when invalid/symlink (fail closed),
 * or an opaque stat fingerprint when present as a regular file.
 */
export async function captureAuthFileSignature(home: string): Promise<string | null> {
  try {
    const st = await lstat(join(home, 'auth.json'), { bigint: true });
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    return null;
  }
}

async function listTopNumericDirs(parent: string, pattern: RegExp): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && pattern.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a))
    .slice(0, MAX_DATE_BUCKETS);
}

interface CandidateRolloutFile {
  path: string;
  size: number;
  mtimeNs: bigint;
  revision: string;
}

async function listRecentRolloutFiles(home: string): Promise<CandidateRolloutFile[]> {
  let realHome: string;
  let realSessions: string;
  try {
    realHome = await realpath(home);
    const sessionsDir = join(realHome, 'sessions');
    const st = await lstat(sessionsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    realSessions = await realpath(sessionsDir);
    if (relative(realHome, realSessions) !== 'sessions') return [];
  } catch {
    return [];
  }

  const dayDirs: string[] = [];
  for (const year of await listTopNumericDirs(realSessions, /^\d{4}$/)) {
    const yearDir = join(realSessions, year);
    for (const month of await listTopNumericDirs(yearDir, /^\d{2}$/)) {
      const monthDir = join(yearDir, month);
      for (const day of await listTopNumericDirs(monthDir, /^\d{2}$/)) {
        dayDirs.push(join(monthDir, day));
        if (dayDirs.length >= MAX_DATE_BUCKETS * 2) break;
      }
      if (dayDirs.length >= MAX_DATE_BUCKETS * 2) break;
    }
    if (dayDirs.length >= MAX_DATE_BUCKETS * 2) break;
  }

  const candidates: CandidateRolloutFile[] = [];
  for (const dir of dayDirs) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.jsonl')) continue;
      const fullPath = join(dir, entry.name);
      try {
        const st = await lstat(fullPath, { bigint: true });
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0n) continue;
        const resolved = await realpath(fullPath);
        const rel = relative(realSessions, resolved);
        if (!rel || rel.startsWith('..') || rel.startsWith(sep)) continue;
        candidates.push({
          path: resolved,
          size: Number(st.size),
          mtimeNs: st.mtimeNs,
          revision: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`,
        });
      } catch {
        continue;
      }
    }
  }

  candidates.sort((a, b) => (a.mtimeNs === b.mtimeNs ? 0 : a.mtimeNs < b.mtimeNs ? 1 : -1));
  return candidates.slice(0, MAX_CANDIDATE_FILES);
}

async function readRolloutRateLimits(
  file: CandidateRolloutFile,
): Promise<RolloutRateLimitObservation | undefined> {
  const handle = await open(file.path, 'r');
  try {
    let headProvider: string | undefined;
    let linesChecked = 0;
    await scanRolloutLines(handle, 0, Math.min(file.size, HEAD_SCAN_MAX_BYTES), (line) => {
      linesChecked++;
      if (line.length === 0) return linesChecked < 8;
      if (line.includes('"session_meta"')) {
        try {
          const parsed = sessionMetaFrameSchema.safeParse(JSON.parse(line.toString('utf8')));
          if (parsed.success) headProvider = parsed.data.payload.model_provider;
        } catch {
          return false;
        }
        return false;
      }
      return linesChecked < 8;
    });
    if (headProvider !== 'openai') return undefined;

    let scannedBytes = 0;
    let candidate: RolloutRateLimitObservation | undefined;
    let invalidatedByProvider = false;
    await scanRolloutLinesReverse(handle, file.size, (line) => {
      scannedBytes += line.length + 1;
      if (line.includes('"session_meta"')) {
        try {
          const parsed = sessionMetaFrameSchema.safeParse(JSON.parse(line.toString('utf8')));
          if (parsed.success && parsed.data.payload.model_provider !== 'openai') {
            if (candidate) {
              // This non-openai session_meta precedes the candidate token_count in file order.
              invalidatedByProvider = true;
              return false;
            }
          } else if (
            parsed.success &&
            parsed.data.payload.model_provider === 'openai' &&
            candidate
          ) {
            return false;
          }
        } catch {
          // Ignore malformed non-target lines.
        }
      }
      if (!candidate && line.includes('"token_count"') && line.includes('"rate_limits"')) {
        try {
          const frame = tokenCountFrameSchema.safeParse(JSON.parse(line.toString('utf8')));
          if (frame.success) {
            const snapshot = rolloutRateLimitsToSnapshot(frame.data.payload.rate_limits);
            const observedMs = Date.parse(frame.data.timestamp);
            if (meaningful(snapshot) && Number.isFinite(observedMs)) {
              candidate = {
                observedAt: new Date(observedMs).toISOString(),
                observedMs,
                snapshot,
              };
            }
          }
        } catch {
          // Ignore malformed lines.
        }
      }
      if (scannedBytes >= TAIL_SCAN_MAX_BYTES) return false;
      return true;
    });

    return invalidatedByProvider ? undefined : candidate;
  } finally {
    await handle.close();
  }
}

export interface CodexRolloutQuotaReader {
  readLatestSince(
    minObservedMs: number,
    verifiedAtMs: number,
  ): Promise<RolloutRateLimitObservation | undefined>;
  clear(): void;
}

export function createCodexRolloutQuotaReader(home: string): CodexRolloutQuotaReader {
  const cache = new LRUCache<
    string,
    { revision: string; observation?: RolloutRateLimitObservation }
  >({
    max: MAX_CACHED_FILES,
  });

  return {
    async readLatestSince(
      minObservedMs: number,
      verifiedAtMs: number,
    ): Promise<RolloutRateLimitObservation | undefined> {
      const files = await listRecentRolloutFiles(home);
      let latest: RolloutRateLimitObservation | undefined;
      for (const file of files) {
        let entry = cache.get(file.path);
        if (!entry || entry.revision !== file.revision) {
          let observation: RolloutRateLimitObservation | undefined;
          try {
            observation = await readRolloutRateLimits(file);
          } catch {
            observation = undefined;
          }
          entry = { revision: file.revision, observation };
          cache.set(file.path, entry);
        }
        const obs = entry.observation;
        if (!obs) continue;
        if (obs.observedMs <= minObservedMs || obs.observedMs < verifiedAtMs) continue;
        if (!latest || obs.observedMs > latest.observedMs) latest = obs;
      }
      return latest;
    },
    clear() {
      cache.clear();
    },
  };
}
