import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import chokidar from 'chokidar';
import { PierError, type NativeChange } from '@ai-pier/core';
import { type PiCatalog, type PiIssueReporter } from './catalog.ts';
import { readPiSnapshot, type PiFingerprint, type PiSnapshot } from './jsonl.ts';

interface Observation {
  nativeId: string;
  fingerprint: PiFingerprint;
  entryCount: number;
  prefixHash: string;
  headerHash: string;
  /** Bigint stat revision; equal revisions cannot change parsed content. */
  statSig: string;
}

// Nanosecond fields keep distinct appends apart even when size is unchanged.
async function statRevision(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file, { bigint: true });
    if (!info.isFile()) return undefined;
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function observation(nativeId: string, snapshot: PiSnapshot): Omit<Observation, 'statSig'> {
  return {
    nativeId,
    fingerprint: snapshot.fingerprint,
    entryCount: snapshot.entries.length,
    prefixHash: digest(snapshot.entries),
    headerHash: digest(snapshot.header),
  };
}
function rewritten(previous: Observation, snapshot: PiSnapshot): boolean {
  const before = previous.fingerprint;
  const after = snapshot.fingerprint;
  return (
    before.device !== after.device ||
    before.inode !== after.inode ||
    after.size < before.size ||
    after.completedBytes < before.completedBytes ||
    digest(snapshot.header) !== previous.headerHash ||
    digest(snapshot.entries.slice(0, previous.entryCount)) !== previous.prefixHash
  );
}
function issue(error: unknown): PierError {
  return error instanceof PierError
    ? error
    : new PierError(
        'pi_observation_failed',
        error instanceof Error ? error.message : String(error),
        503,
      );
}

/** File monitoring owns no writer and retains only bounded fingerprints, never transcripts. */
export async function observePiFiles(
  catalog: PiCatalog,
  listener: (hint: NativeChange) => void,
  reportIssue?: PiIssueReporter,
): Promise<() => Promise<void>> {
  const known = new Map<string, Observation>();
  let closed = false;
  let work: Promise<void> = Promise.resolve();
  let dirty = false;
  let pending = false;
  const watcher = chokidar.watch(catalog.sessionDir, {
    ignoreInitial: true,
    depth: 1,
    followSymlinks: false,
    atomic: false,
  });
  let started = false;
  const ready = new Promise<void>((done, fail) => {
    watcher.once('ready', done);
    watcher.once('error', fail);
  });
  const report = (error: unknown) => {
    const failure = issue(error);
    if (reportIssue) reportIssue(failure);
    else
      queueMicrotask(() => {
        throw failure;
      });
  };
  const refresh = async (publishChanges = false) => {
    let complete = true;
    const records = await catalog.list(
      reportIssue
        ? (error) => {
            complete = false;
            reportIssue(error);
          }
        : undefined,
    );
    const present = new Set<string>();
    for (const record of records) {
      present.add(record.file);
      const previous = known.get(record.file);
      const statSig = await statRevision(record.file);
      // A single invalidation fans out across every catalog file. Files whose
      // stat revision is unchanged need neither a bounded read nor a rehash.
      if (previous && statSig !== undefined && previous.statSig === statSig) continue;
      const snapshot = await readPiSnapshot(record.file);
      known.set(record.file, {
        ...observation(record.nativeId, snapshot),
        statSig: statSig ?? '',
      });
      if (publishChanges) {
        const changed =
          !previous ||
          previous.fingerprint.hash !== snapshot.fingerprint.hash ||
          previous.fingerprint.inode !== snapshot.fingerprint.inode ||
          previous.fingerprint.device !== snapshot.fingerprint.device ||
          snapshot.fingerprint.size < previous.fingerprint.size;
        if (changed)
          listener({
            nativeId: record.nativeId,
            scope: 'messages',
            ...(previous && rewritten(previous, snapshot) && { historyRewritten: true }),
          });
      }
    }
    // An incomplete catalog cannot establish a deletion.
    if (publishChanges && complete)
      for (const [file, previous] of known) {
        if (present.has(file)) continue;
        known.delete(file);
        listener({ nativeId: previous.nativeId, scope: 'session', historyRewritten: true });
      }
  };
  watcher.on('error', (error: unknown) => {
    if (started) report(error);
  });
  // Normalized "change" events are throttled by chokidar and can drop a rapid
  // truncate following an append. Raw events are invalidations, not identities:
  // only bounded native catalog/header reads determine the changed sessions.
  const schedule = () => {
    if (closed || !started || pending || !dirty) return;
    pending = true;
    work = work
      .then(async () => {
        while (dirty && !closed) {
          dirty = false;
          try {
            await refresh(true);
          } catch (error) {
            // Report this failed source observation. Only another received
            // filesystem invalidation can schedule a subsequent observation.
            report(error);
          }
        }
      })
      .finally(() => {
        pending = false;
        if (dirty && !closed) schedule();
      });
  };
  watcher.on('raw', () => {
    if (closed) return;
    dirty = true;
    schedule();
  });
  try {
    // Baseline must complete before the subscription is reported ready.
    await Promise.all([refresh(), ready]);
    started = true;
    schedule();
  } catch (error) {
    closed = true;
    await watcher.close();
    throw issue(error);
  }
  return async () => {
    closed = true;
    await work;
    await watcher.close();
  };
}
