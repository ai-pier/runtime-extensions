import { channel } from 'node:diagnostics_channel';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { LRUCache } from 'lru-cache';
import { PierError } from '@ai-pier/core';
import type { SavedUpload } from '../app-input.ts';
import type { PendingTurnAnchor } from '../app-overlay.ts';
import { safeCacheFileKey } from '../transcript-turn-index.ts';
import {
  AGY_APP_INPUT_BINDING_CAPABILITY,
  attachmentsFromUploads,
  BINDING_STATE_RANK,
  BINDING_STORE_VERSION,
  hashBindingText,
  normalizeBindingText,
  persistedBindingStoreSchema,
  sameBindingFingerprint,
  type BoundAttachmentRef,
  type InputBindingCapability,
  type InputBindingProofKind,
  type InputBindingRecord,
  type InputBindingState,
  type PersistedInputBindingFile,
} from './binding-schema.ts';

export {
  AGY_APP_INPUT_BINDING_CAPABILITY,
  hashBindingText,
  normalizeBindingText,
  type BoundAttachmentRef,
  type InputBindingCapability,
  type InputBindingProofKind,
  type InputBindingRecord,
  type InputBindingState,
  type PersistedInputBindingFile,
};

const diagnostics = channel('ai-pier.agy.input-binding');

const BINDING_CACHE_MAX = 256;
const BINDING_CACHE_TTL_MS = 15 * 60_000;
const MAX_BINDINGS_PER_SESSION = 512;

interface CachedSessionBindings {
  diskRevision: string;
  file: PersistedInputBindingFile;
}

const bindingCache = new LRUCache<string, CachedSessionBindings>({
  max: BINDING_CACHE_MAX,
  ttl: BINDING_CACHE_TTL_MS,
  updateAgeOnGet: true,
});

const writeQueues = new Map<string, Promise<void>>();

function cacheKeyOf(profile: string, nativeId: string): string {
  return `${resolve(profile)}\0${nativeId}`;
}

export function inputBindingDiskPath(profile: string, nativeId: string): string {
  return join(
    resolve(profile),
    '.pier-cache',
    'input-bindings',
    `${safeCacheFileKey(nativeId)}.json`,
  );
}

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'unknown';
}

function emptyBindingFile(profile: string, nativeId: string): PersistedInputBindingFile {
  return {
    version: BINDING_STORE_VERSION,
    profileKey: resolve(profile),
    nativeId,
    nextOrdinal: 1,
    bindings: [],
  };
}

function enqueueSessionMutation<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const result = prev.then(task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  writeQueues.set(key, tail);
  void tail.finally(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key);
  });
  return result;
}

async function readDiskRevision(diskPath: string): Promise<string> {
  try {
    const st = await stat(diskPath, { bigint: true });
    if (!st.isFile()) return 'absent';
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      diagnostics.publish({ stage: 'binding-stat', code });
    }
    return 'absent';
  }
}

async function readStoreFile(profile: string, nativeId: string): Promise<CachedSessionBindings> {
  const key = cacheKeyOf(profile, nativeId);
  const diskPath = inputBindingDiskPath(profile, nativeId);
  const diskRevision = await readDiskRevision(diskPath);
  const cached = bindingCache.get(key);
  if (cached && cached.diskRevision === diskRevision) return cached;
  let file = emptyBindingFile(profile, nativeId);
  if (diskRevision !== 'absent') {
    try {
      const raw = await readFile(diskPath, 'utf8');
      const parsed = persistedBindingStoreSchema.safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.nativeId === nativeId) {
        file = parsed.data;
      } else {
        diagnostics.publish({ stage: 'binding-parse', code: 'invalid_schema' });
      }
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        diagnostics.publish({ stage: 'binding-load', code });
      }
    }
  }
  const entry: CachedSessionBindings = { diskRevision, file };
  bindingCache.set(key, entry);
  return entry;
}

function pruneBindings(bindings: InputBindingRecord[]): InputBindingRecord[] {
  const active = bindings.filter((item) => item.state !== 'aborted');
  if (active.length <= MAX_BINDINGS_PER_SESSION) return active;
  const unsettled = active.filter(
    (item) =>
      item.state === 'staged' || item.state === 'accepted' || item.state === 'delivery_unknown',
  );
  const settled = active
    .filter(
      (item) =>
        item.state !== 'staged' && item.state !== 'accepted' && item.state !== 'delivery_unknown',
    )
    .sort((a, b) => a.updatedAtMs - b.updatedAtMs);
  const keepSettled = Math.max(0, MAX_BINDINGS_PER_SESSION - unsettled.length);
  return [...settled.slice(settled.length - keepSettled), ...unsettled].sort(
    (a, b) => a.ordinal - b.ordinal,
  );
}

async function writeStoreFile(
  profile: string,
  nativeId: string,
  file: PersistedInputBindingFile,
): Promise<CachedSessionBindings> {
  const normalized: PersistedInputBindingFile = {
    ...file,
    bindings: pruneBindings(file.bindings),
  };
  const diskPath = inputBindingDiskPath(profile, nativeId);
  const tmpPath = `${diskPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await mkdir(dirname(diskPath), { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmpPath, JSON.stringify(normalized), { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, diskPath);
  } catch (error) {
    await unlink(tmpPath).catch((cleanupError: unknown) => {
      if (errorCode(cleanupError) !== 'ENOENT') {
        diagnostics.publish({ stage: 'binding-save-cleanup', code: errorCode(cleanupError) });
      }
    });
    throw error;
  }
  const diskRevision = await readDiskRevision(diskPath);
  const entry: CachedSessionBindings = { diskRevision, file: normalized };
  bindingCache.set(cacheKeyOf(profile, nativeId), entry);
  return entry;
}

export interface StageInputBindingParams {
  profile: string;
  nativeId: string;
  requestId: string;
  pendingTurnId: string;
  baseTurnCount: number;
  baseMessageCount?: number;
  baseAnchor?: PendingTurnAnchor;
  text: string;
  uploadedImages: readonly SavedUpload[];
  startedAt: string;
  now?: () => number;
}

/**
 * Persist a staged input binding intent BEFORE invoking the native bridge.
 * Duplicate `requestId` with matching fingerprint is idempotent; conflicting
 * fingerprint is rejected with 409.
 */
export async function stageInputBinding(
  params: StageInputBindingParams,
): Promise<InputBindingRecord> {
  const key = cacheKeyOf(params.profile, params.nativeId);
  return enqueueSessionMutation(key, async () => {
    const current = await readStoreFile(params.profile, params.nativeId);
    const textSha256 = hashBindingText(params.text);
    const attachments = attachmentsFromUploads(params.uploadedImages);
    const existing = current.file.bindings.find((item) => item.requestId === params.requestId);
    if (existing && existing.state !== 'aborted') {
      if (!sameBindingFingerprint(existing, textSha256, attachments)) {
        throw new PierError(
          'request_id_conflict',
          '重复的请求标识与原始消息内容不一致，已拒绝发送。',
          409,
        );
      }
      return existing;
    }

    const nowMs = (params.now ?? Date.now)();
    const record: InputBindingRecord = {
      version: BINDING_STORE_VERSION,
      profileKey: resolve(params.profile),
      nativeId: params.nativeId,
      requestId: params.requestId,
      ordinal: current.file.nextOrdinal,
      pendingTurnId: params.pendingTurnId,
      state: 'staged',
      proofKind: 'none',
      revision: 1,
      ...(params.baseAnchor && { baseAnchor: params.baseAnchor }),
      baseTurnCount: params.baseTurnCount,
      ...(params.baseMessageCount !== undefined && { baseMessageCount: params.baseMessageCount }),
      textSha256,
      pendingText: params.text,
      attachments,
      startedAt: params.startedAt,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    await writeStoreFile(params.profile, params.nativeId, {
      ...current.file,
      nextOrdinal: current.file.nextOrdinal + 1,
      bindings: [
        ...current.file.bindings.filter((item) => item.requestId !== params.requestId),
        record,
      ],
    });
    return record;
  });
}

export interface CommitReceiptParams {
  profile: string;
  nativeId: string;
  requestId: string;
  nativeGroupId?: string;
  nativeTurnId?: string;
  nativeInputId?: string;
  now?: () => number;
}

export async function commitInputBindingReceipt(
  params: CommitReceiptParams,
): Promise<InputBindingRecord | undefined> {
  const key = cacheKeyOf(params.profile, params.nativeId);
  return enqueueSessionMutation(key, async () => {
    const current = await readStoreFile(params.profile, params.nativeId);
    const idx = current.file.bindings.findIndex((item) => item.requestId === params.requestId);
    if (idx < 0) return undefined;
    const prev = current.file.bindings[idx];
    if (BINDING_STATE_RANK[prev.state] >= BINDING_STATE_RANK.bound) return prev;
    const nowMs = (params.now ?? Date.now)();
    const hasBridgeGroup = Boolean(params.nativeGroupId);
    const alreadyClaimed =
      hasBridgeGroup &&
      current.file.bindings.some(
        (item) =>
          item.requestId !== params.requestId &&
          item.state === 'bound' &&
          item.nativeGroupId === params.nativeGroupId,
      );
    const next: InputBindingRecord = {
      ...prev,
      state: hasBridgeGroup && !alreadyClaimed ? 'bound' : 'accepted',
      proofKind: hasBridgeGroup && !alreadyClaimed ? 'bridge-group-id' : prev.proofKind,
      revision: prev.revision + 1,
      ...(hasBridgeGroup &&
        !alreadyClaimed && {
          nativeGroupId: params.nativeGroupId,
          ...(params.nativeTurnId && { nativeTurnId: params.nativeTurnId }),
          ...(params.nativeInputId && { nativeInputId: params.nativeInputId }),
          pendingText: undefined,
        }),
      updatedAtMs: nowMs,
    };
    const nextBindings = [...current.file.bindings];
    nextBindings[idx] = next;
    await writeStoreFile(params.profile, params.nativeId, {
      ...current.file,
      bindings: nextBindings,
    });
    return next;
  });
}

export async function markInputBindingDeliveryUnknown(
  profile: string,
  nativeId: string,
  requestId: string,
  now: () => number = Date.now,
): Promise<InputBindingRecord | undefined> {
  const key = cacheKeyOf(profile, nativeId);
  return enqueueSessionMutation(key, async () => {
    const current = await readStoreFile(profile, nativeId);
    const idx = current.file.bindings.findIndex((item) => item.requestId === requestId);
    if (idx < 0) return undefined;
    const prev = current.file.bindings[idx];
    if (BINDING_STATE_RANK[prev.state] >= BINDING_STATE_RANK.bound) return prev;
    const next: InputBindingRecord = {
      ...prev,
      state: 'delivery_unknown',
      revision: prev.revision + 1,
      updatedAtMs: now(),
    };
    const nextBindings = [...current.file.bindings];
    nextBindings[idx] = next;
    await writeStoreFile(profile, nativeId, { ...current.file, bindings: nextBindings });
    return next;
  });
}

export async function abortInputBinding(
  profile: string,
  nativeId: string,
  requestId: string,
): Promise<void> {
  const key = cacheKeyOf(profile, nativeId);
  await enqueueSessionMutation(key, async () => {
    const current = await readStoreFile(profile, nativeId);
    const prev = current.file.bindings.find((item) => item.requestId === requestId);
    if (!prev || prev.state === 'bound' || prev.state === 'delivery_unknown') return;
    const nextBindings = current.file.bindings.filter((item) => item.requestId !== requestId);
    await writeStoreFile(profile, nativeId, { ...current.file, bindings: nextBindings });
  });
}

export interface BindingResolutionUpdate {
  requestId: string;
  state: 'bound' | 'ambiguous';
  proofKind: InputBindingProofKind;
  nativeGroupId?: string;
  nativeTurnId?: string;
  nativeInputId?: string;
  ambiguityReason?: string;
}

export async function commitInputBindingResolutions(
  profile: string,
  nativeId: string,
  updates: readonly BindingResolutionUpdate[],
  now: () => number = Date.now,
): Promise<void> {
  if (!updates.length) return;
  const key = cacheKeyOf(profile, nativeId);
  await enqueueSessionMutation(key, async () => {
    const current = await readStoreFile(profile, nativeId);
    const nextBindings = [...current.file.bindings];
    const claimedGroups = new Map<string, string>();
    for (const item of nextBindings) {
      if (item.state === 'bound' && item.nativeGroupId) {
        claimedGroups.set(item.nativeGroupId, item.requestId);
      }
    }
    let mutated = false;
    const nowMs = now();
    for (const update of updates) {
      const idx = nextBindings.findIndex((item) => item.requestId === update.requestId);
      if (idx < 0) continue;
      const prev = nextBindings[idx];
      if (prev.state === 'bound' && update.state !== 'bound') continue;
      if (
        prev.state === 'bound' &&
        update.state === 'bound' &&
        prev.nativeGroupId === update.nativeGroupId
      ) {
        continue;
      }
      if (update.state === 'bound' && update.nativeGroupId) {
        const existingOwner = claimedGroups.get(update.nativeGroupId);
        if (existingOwner && existingOwner !== update.requestId) continue;
        claimedGroups.set(update.nativeGroupId, update.requestId);
      }
      nextBindings[idx] = {
        ...prev,
        state: update.state,
        proofKind: update.proofKind,
        revision: prev.revision + 1,
        ...(update.nativeGroupId && { nativeGroupId: update.nativeGroupId }),
        ...(update.nativeTurnId && { nativeTurnId: update.nativeTurnId }),
        ...(update.nativeInputId && { nativeInputId: update.nativeInputId }),
        ...(update.ambiguityReason && { ambiguityReason: update.ambiguityReason }),
        ...(update.state === 'bound' || update.state === 'ambiguous'
          ? { pendingText: undefined }
          : {}),
        updatedAtMs: nowMs,
      };
      mutated = true;
    }
    if (mutated) {
      await writeStoreFile(profile, nativeId, { ...current.file, bindings: nextBindings });
    }
  });
}

export async function loadSessionInputBindings(
  profile: string,
  nativeId: string,
): Promise<readonly InputBindingRecord[]> {
  const entry = await readStoreFile(profile, nativeId);
  return entry.file.bindings;
}

export function peekSessionInputBindings(
  profile: string,
  nativeId: string,
): readonly InputBindingRecord[] | undefined {
  return bindingCache.peek(cacheKeyOf(profile, nativeId))?.file.bindings;
}

export function clearInputBindingCache(): void {
  bindingCache.clear();
}
