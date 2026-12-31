import { channel } from 'node:diagnostics_channel';
import {
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  extractWatermarkSeedFromSnapshot,
  type SessionWatermarkSeed,
} from './app-turn-lifecycle.ts';
import {
  buildPersistedRecordFromSnapshot,
  deriveSeedFromRecord,
  streamFullWatermarkRecord,
  WATERMARK_PARSER_VERSION,
  WATERMARK_STREAM_CHUNK_BYTES,
  type PersistedWatermarkRecord,
} from './app-turn-watermark-stream.ts';
import { readNativeErrorSteps } from './native-errors.ts';
import { buildSnapshotFromRows, type RawTranscriptRow } from './transcript.ts';
import { findProvedTurnBoundaries } from './transcript-turn-boundary.ts';
import {
  captureBoundarySamples,
  readExactSlice,
  safeCacheFileKey,
  verifyBoundarySamples,
} from './transcript-turn-index.ts';

export { WATERMARK_PARSER_VERSION };

const diagnostics = channel('ai-pier.agy.watermark');

export const BASELINE_CONCURRENCY = 4;
export const BASELINE_MAX_INFLIGHT_BYTES = 8 * 1024 * 1024;
const INITIAL_TAIL_WINDOW_BYTES = 64 * 1024;
const MAX_REVERSE_TAIL_WINDOW_BYTES = 2 * 1024 * 1024;
const TAIL_WINDOW_GROWTH_FACTOR = 4;

export type ColdStartWatermarkResult =
  | { kind: 'ok'; seed: SessionWatermarkSeed }
  | { kind: 'deferred'; code: string };

export interface ByteBudgetLease {
  resize(nextBytes: number): Promise<void>;
  release(): void;
}

export interface ByteBudgetController {
  acquire(bytes: number): Promise<ByteBudgetLease>;
  readonly inFlightBytes: number;
  readonly peakInFlightBytes: number;
}

export function createByteBudgetController(
  maxBytes = BASELINE_MAX_INFLIGHT_BYTES,
): ByteBudgetController {
  let inFlight = 0;
  let peak = 0;
  const waiters: Array<{ need: number; resolve: () => void }> = [];

  const wakeWaiters = () => {
    while (waiters.length > 0) {
      const head = waiters[0];
      if (inFlight === 0 || inFlight + head.need <= maxBytes) {
        waiters.shift();
        inFlight += head.need;
        if (inFlight > peak) peak = inFlight;
        head.resolve();
      } else {
        break;
      }
    }
  };

  const reserve = async (bytes: number): Promise<void> => {
    const clamped = Math.max(0, Math.min(bytes, maxBytes));
    if (clamped === 0) return;
    if (waiters.length === 0 && (inFlight === 0 || inFlight + clamped <= maxBytes)) {
      inFlight += clamped;
      if (inFlight > peak) peak = inFlight;
      return;
    }
    await new Promise<void>((resolve) => {
      waiters.push({ need: clamped, resolve });
    });
  };

  return {
    get inFlightBytes() {
      return inFlight;
    },
    get peakInFlightBytes() {
      return peak;
    },
    async acquire(initialBytes: number): Promise<ByteBudgetLease> {
      let held = Math.max(0, Math.min(initialBytes, maxBytes));
      await reserve(held);
      let released = false;
      return {
        async resize(nextBytes: number): Promise<void> {
          if (released) return;
          const target = Math.max(0, Math.min(nextBytes, maxBytes));
          if (target === held) return;
          if (target < held) {
            inFlight = Math.max(0, inFlight - (held - target));
            held = target;
            wakeWaiters();
            return;
          }
          await reserve(target - held);
          held = target;
        },
        release(): void {
          if (released) return;
          released = true;
          inFlight = Math.max(0, inFlight - held);
          held = 0;
          wakeWaiters();
        },
      };
    },
  };
}

let watermarkDiskHits = 0;
let watermarkStreamScans = 0;
let watermarkTailScans = 0;

export function getColdStartWatermarkStats(): {
  diskHits: number;
  streamScans: number;
  tailScans: number;
} {
  return {
    diskHits: watermarkDiskHits,
    streamScans: watermarkStreamScans,
    tailScans: watermarkTailScans,
  };
}

export function resetColdStartWatermarkStats(): void {
  watermarkDiskHits = 0;
  watermarkStreamScans = 0;
  watermarkTailScans = 0;
}

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'unknown';
}

function transcriptFilePath(profile: string, nativeId: string): string {
  return join(profile, 'brain', nativeId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function watermarkDiskPath(profile: string, nativeId: string): string {
  return join(profile, '.pier-cache', 'watermarks', `${safeCacheFileKey(nativeId)}.json`);
}

function isValidPersistedWatermark(
  value: unknown,
  profile: string,
  nativeId: string,
): value is PersistedWatermarkRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.version === WATERMARK_PARSER_VERSION &&
    obj.profile === profile &&
    obj.nativeId === nativeId &&
    typeof obj.dev === 'string' &&
    typeof obj.ino === 'string' &&
    typeof obj.size === 'number' &&
    typeof obj.mtimeNs === 'string' &&
    typeof obj.ctimeNs === 'string' &&
    typeof obj.errorsRevision === 'string' &&
    typeof obj.headSampleHex === 'string' &&
    typeof obj.tailSampleHex === 'string' &&
    typeof obj.isFullTranscript === 'boolean' &&
    typeof obj.prefixRangeCount === 'number' &&
    typeof obj.prefixHighestTurnNumber === 'number'
  );
}

async function loadPersistedWatermark(
  profile: string,
  nativeId: string,
): Promise<PersistedWatermarkRecord | undefined> {
  const path = watermarkDiskPath(profile, nativeId);
  try {
    const raw = await readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isValidPersistedWatermark(parsed, profile, nativeId) ? parsed : undefined;
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      diagnostics.publish({ stage: 'load-watermark', code });
    }
    return undefined;
  }
}

async function savePersistedWatermark(
  profile: string,
  nativeId: string,
  record: PersistedWatermarkRecord,
): Promise<void> {
  const path = watermarkDiskPath(profile, nativeId);
  const tmpPath = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmpPath, JSON.stringify(record), 'utf8');
    await rename(tmpPath, path);
  } catch (error) {
    diagnostics.publish({ stage: 'save-watermark', code: errorCode(error) });
    await unlink(tmpPath).catch((cleanupError: unknown) => {
      if (errorCode(cleanupError) !== 'ENOENT') {
        diagnostics.publish({ stage: 'save-watermark-cleanup', code: errorCode(cleanupError) });
      }
    });
  }
}

function parseJsonlWindow(
  buffer: Buffer,
  discardLeadingPartialLine: boolean,
): { rows: RawTranscriptRow[]; malformedLines: number; firstParseError?: unknown } {
  const rows: RawTranscriptRow[] = [];
  let malformedLines = 0;
  let firstParseError: unknown;
  let start = 0;
  if (discardLeadingPartialLine) {
    const firstNl = buffer.indexOf(0x0a, 0);
    if (firstNl === -1) return { rows, malformedLines };
    start = firstNl + 1;
  }
  while (start < buffer.length) {
    const nl = buffer.indexOf(0x0a, start);
    const end = nl === -1 ? buffer.length : nl;
    const trimmedEnd = end > start && buffer[end - 1] === 0x0d ? end - 1 : end;
    const line = buffer.subarray(start, trimmedEnd).toString('utf8').trim();
    if (line) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rows.push(parsed as RawTranscriptRow);
        } else {
          malformedLines += 1;
          firstParseError ??= new SyntaxError('Non-object JSONL record');
        }
      } catch (error) {
        malformedLines += 1;
        firstParseError ??= error;
      }
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return { rows, malformedLines, firstParseError };
}

export interface ReadColdStartWatermarkOptions {
  profile: string;
  nativeId: string;
  resolveInitiallyActive: (hasTrailingSettledFinalAnswer: boolean) => Promise<boolean>;
  mightNeedPendingColdTail: boolean;
  budget: ByteBudgetController;
  onError?: (stage: string, error: unknown) => void;
}

/**
 * Sample the authoritative cold-start historical turn watermark with strict memory bounds:
 * 1. Reuse persisted watermark when `(dev, ino, size, mtimeNs, ctimeNs, samples, errorsRevision)` match.
 * 2. Probe at most 2 MiB from EOF with byte-budget accounting, projecting only the trailing 2 turns.
 * 3. When >2 MiB or offset-0 proof is required, stream in fixed 256 KiB chunks without allocating the whole file.
 */
export async function readColdStartTurnWatermarkBounded(
  options: ReadColdStartWatermarkOptions,
): Promise<ColdStartWatermarkResult> {
  const { profile, nativeId, resolveInitiallyActive, mightNeedPendingColdTail, budget, onError } =
    options;
  const emptySeed: SessionWatermarkSeed = { watermarkTurnNumber: -1, watermarkRangeCount: 0 };
  const filePath = transcriptFilePath(profile, nativeId);
  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'ok', seed: emptySeed };
    }
    onError?.('turn-lifecycle-baseline', error);
    return { kind: 'deferred', code: code ?? 'unreadable' };
  }

  let lease: ByteBudgetLease | undefined;
  try {
    const info = await handle.stat({ bigint: true });
    const size = Number(info.size);
    if (!info.isFile() || size === 0) return { kind: 'ok', seed: emptySeed };

    const errors = await readNativeErrorSteps(profile, nativeId).catch((error: unknown) => {
      onError?.('turn-lifecycle-baseline-errors', error);
      return { revision: 'unavailable', steps: [] as const };
    });

    const persisted = await loadPersistedWatermark(profile, nativeId);
    if (
      persisted &&
      persisted.dev === info.dev.toString() &&
      persisted.ino === info.ino.toString() &&
      persisted.size === size &&
      persisted.mtimeNs === info.mtimeNs.toString() &&
      persisted.ctimeNs === info.ctimeNs.toString() &&
      persisted.errorsRevision === errors.revision
    ) {
      const intact = await verifyBoundarySamples(
        handle,
        size,
        Buffer.from(persisted.headSampleHex, 'hex'),
        Buffer.from(persisted.tailSampleHex, 'hex'),
      );
      if (intact) {
        const initiallyActive = await resolveInitiallyActive(
          persisted.trailingTurn?.hasSettledFinalAnswer === true,
        );
        const needsRevision =
          initiallyActive &&
          persisted.trailingTurn?.hasTerminalEvidence === true &&
          persisted.trailingTurn.revision === undefined;
        if (!needsRevision) {
          watermarkDiskHits += 1;
          return { kind: 'ok', seed: deriveSeedFromRecord(persisted, initiallyActive) };
        }
      }
    }

    let windowBytes = Math.min(INITIAL_TAIL_WINDOW_BYTES, size);
    lease = await budget.acquire(windowBytes);

    while (windowBytes <= MAX_REVERSE_TAIL_WINDOW_BYTES) {
      const offset = Math.max(0, size - windowBytes);
      const length = size - offset;
      await lease.resize(length);
      const buffer = await readExactSlice(handle, offset, length);
      const { rows, malformedLines, firstParseError } = parseJsonlWindow(buffer, offset > 0);

      if (offset === 0) {
        if (malformedLines > 0) {
          onError?.(
            'turn-lifecycle-baseline-parse',
            firstParseError ?? new Error('Corrupt cold-start transcript'),
          );
          return { kind: 'deferred', code: 'corrupt_transcript' };
        }
        watermarkTailScans += 1;
        const snapshot = buildSnapshotFromRows(
          nativeId,
          rows,
          `cold-start:${size}`,
          buffer.length,
          undefined,
          errors.steps,
        );
        const samples = await captureBoundarySamples(handle, size);
        const record = buildPersistedRecordFromSnapshot(
          profile,
          nativeId,
          info,
          errors.revision,
          samples,
          snapshot,
          true,
        );
        const initiallyActive = await resolveInitiallyActive(
          record.trailingTurn?.hasSettledFinalAnswer === true,
        );
        await savePersistedWatermark(profile, nativeId, record);
        return {
          kind: 'ok',
          seed: extractWatermarkSeedFromSnapshot(snapshot, true, initiallyActive),
        };
      }

      if (malformedLines > 0) break;

      const boundaries = findProvedTurnBoundaries(rows, false);
      if (boundaries.length > 0) {
        const sliceStartIdx = Math.max(0, boundaries.length - 2);
        const selectedBoundaries = boundaries.slice(sliceStartIdx);
        if (selectedBoundaries.some((b) => typeof rows[b.lineIndex].step_index !== 'number')) {
          break;
        }
        const firstBoundary = selectedBoundaries[0];
        const tailSnapshot = buildSnapshotFromRows(
          nativeId,
          rows.slice(firstBoundary.lineIndex),
          `cold-start-tail:${offset}:${size}`,
          buffer.length,
          undefined,
          errors.steps,
          firstBoundary.beforeState,
        );
        const samples = await captureBoundarySamples(handle, size);
        const record = buildPersistedRecordFromSnapshot(
          profile,
          nativeId,
          info,
          errors.revision,
          samples,
          tailSnapshot,
          false,
        );
        const initiallyActive = await resolveInitiallyActive(
          record.trailingTurn?.hasSettledFinalAnswer === true,
        );
        const lastIsTerminal = record.trailingTurn?.hasTerminalEvidence === true;
        if ((!initiallyActive && lastIsTerminal) || selectedBoundaries.length >= 2) {
          watermarkTailScans += 1;
          await savePersistedWatermark(profile, nativeId, record);
          return {
            kind: 'ok',
            seed: extractWatermarkSeedFromSnapshot(tailSnapshot, false, initiallyActive),
          };
        }
      }

      if (windowBytes >= size || windowBytes >= MAX_REVERSE_TAIL_WINDOW_BYTES) break;
      windowBytes = Math.min(
        size,
        MAX_REVERSE_TAIL_WINDOW_BYTES,
        windowBytes * TAIL_WINDOW_GROWTH_FACTOR,
      );
    }

    await lease.resize(WATERMARK_STREAM_CHUNK_BYTES);
    watermarkStreamScans += 1;
    const streamed = await streamFullWatermarkRecord(
      handle,
      profile,
      nativeId,
      info,
      errors.revision,
      errors.steps,
      mightNeedPendingColdTail,
      (bytes) => lease!.resize(bytes),
    );
    if (streamed.kind === 'corrupt') {
      onError?.(
        'turn-lifecycle-baseline-parse',
        streamed.error ?? new Error('Corrupt cold-start transcript'),
      );
      return { kind: 'deferred', code: 'corrupt_transcript' };
    }
    if (streamed.kind === 'budget_exceeded') {
      const budgetError = Object.assign(
        new Error(
          `Cold-start stream scan exceeded ${streamed.reason} budget (${streamed.bytes} bytes)`,
        ),
        { code: streamed.reason },
      );
      onError?.('turn-lifecycle-baseline-budget', budgetError);
      return { kind: 'deferred', code: streamed.reason };
    }
    const initiallyActive = await resolveInitiallyActive(
      streamed.record.trailingTurn?.hasSettledFinalAnswer === true,
    );
    await savePersistedWatermark(profile, nativeId, streamed.record);
    return {
      kind: 'ok',
      seed: deriveSeedFromRecord(streamed.record, initiallyActive),
    };
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'unreadable';
    onError?.('turn-lifecycle-baseline', error);
    return { kind: 'deferred', code };
  } finally {
    lease?.release();
    await handle.close();
  }
}
