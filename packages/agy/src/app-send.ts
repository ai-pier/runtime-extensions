import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import {
  PierError,
  nativeIdPattern,
  type NativeStreamUpdate,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
  type TurnDelivery,
} from '@ai-pier/core';
import type { AgyAppBridge, BridgeHealth } from './app-bridge.ts';
import { assertSupportedAppDelivery } from './app-detail.ts';
import { cleanupSavedUploads, saveUploadedImages, type SavedUpload } from './app-input.ts';
import { isValidAppModelSlug, resolveAppModelSlug } from './app-models.ts';
import {
  capturePendingTurnAnchor,
  emptySnapshot,
  type EnqueuePendingTurnInput,
  type PendingTurn,
  type PendingTurnAnchor,
} from './app-overlay.ts';
import type { AgyModelReadOptions } from './model-cache.ts';
import {
  formatPromptWithImagePaths,
  readTranscriptSnapshot,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import { readTranscriptTailWindow } from './transcript-tail-reader.ts';

export interface AppSteerContext {
  lastReplyModel?: string;
  baseTurnCount: number;
  baseMessageCount: number;
  baseAnchor?: PendingTurnAnchor;
}

export interface AppSendDeps {
  profile: string;
  readOnlyReason: string;
  bridge: AgyAppBridge;
  now?: () => number;
  hasListeners: () => boolean;
  requireSession: (nativeId: string) => Promise<StoredSession>;
  probeHealth: (force?: boolean) => Promise<BridgeHealth | undefined>;
  discoverModels: (
    fallbackSlug?: string,
    readOptions?: AgyModelReadOptions,
  ) => Promise<ReplyModels>;
  peekSteerContext?: (nativeId: string) => AppSteerContext | undefined;
  recordObservedSnapshot?: (
    nativeId: string,
    snapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges' | 'lastReplyModel'>,
  ) => void;
  recordSubmittedModel?: (nativeId: string, model: string | undefined) => void;
  enqueuePendingTurn: (nativeId: string, input: EnqueuePendingTurnInput) => PendingTurn | undefined;
  prepareSendBaseline: (
    nativeId: string,
    baseSnapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
    isFullTranscript?: boolean,
  ) => void;
  reconcileNow: (nativeId: string) => Promise<void>;
  notifySubmitted: (nativeId: string) => void;
}

export async function executeAppSend(
  deps: AppSendDeps,
  nativeId: string,
  text: string,
  images?: readonly ReplyImage[],
  settings?: ReplySettings,
  context?: {
    requestId?: string;
    delivery?: TurnDelivery;
    onStream?: (update: NativeStreamUpdate) => void;
  },
): Promise<Receipt> {
  const { isSteer } = assertSupportedAppDelivery(context?.delivery);
  await deps.requireSession(nativeId);
  // Steer fast path reuses the bridge's fresh health cache instead of forcing a UDS round-trip.
  const health = await deps.probeHealth(!isSteer);
  if (!health?.canSend) {
    throw new PierError('session_read_only', deps.readOnlyReason, 409);
  }
  const cachedSteer = isSteer ? deps.peekSteerContext?.(nativeId) : undefined;
  let tailBaseline: Awaited<ReturnType<typeof readTranscriptTailWindow>>;
  let snapshot: TranscriptSnapshot | undefined;
  let lastReplyModel: string | undefined;
  let baseTurnCount: number;
  let baseMessageCount: number;
  let baseAnchor: PendingTurnAnchor | undefined;
  if (cachedSteer) {
    lastReplyModel = cachedSteer.lastReplyModel;
    baseTurnCount = cachedSteer.baseTurnCount;
    baseMessageCount = cachedSteer.baseMessageCount;
    baseAnchor = cachedSteer.baseAnchor;
  } else {
    tailBaseline = await readTranscriptTailWindow(deps.profile, nativeId, { recentTurns: 2 });
    snapshot =
      tailBaseline?.snapshot ??
      (await readTranscriptSnapshot(deps.profile, nativeId)) ??
      emptySnapshot();
    deps.recordObservedSnapshot?.(nativeId, snapshot);
    lastReplyModel = snapshot.lastReplyModel;
    baseTurnCount = snapshot.ranges.length;
    baseMessageCount = snapshot.messages.length;
    baseAnchor = capturePendingTurnAnchor(snapshot);
  }
  const hasImages = Boolean(images?.length);
  let model: string | undefined;
  if (!isSteer && settings && (settings.model || settings.effort || settings.permissionMode)) {
    const catalog = await deps.discoverModels(lastReplyModel);
    model = resolveAppModelSlug(catalog, settings, hasImages);
  } else if (isValidAppModelSlug(lastReplyModel)) {
    // agentapi send-message falls back to the App's global default model whenever --model is omitted.
    // Explicitly forward the session's persisted lastReplyModel so restarts, callbacks, plain replies,
    // and live steers never reset the conversation back to the global default.
    model = lastReplyModel;
  }
  let saved: SavedUpload[] = [];
  if (hasImages) {
    if (!nativeIdPattern.test(nativeId) || basename(nativeId) !== nativeId) {
      throw new PierError('invalid_request', '目标会话标识无效。', 400);
    }
    saved = await saveUploadedImages(
      join(deps.profile, 'brain', nativeId, '.user_uploaded'),
      images!,
    );
  }
  const payloadText = formatPromptWithImagePaths(
    text,
    saved.map((item) => item.path),
  );
  if (!isSteer && snapshot) {
    deps.prepareSendBaseline(nativeId, snapshot, !tailBaseline?.hasEarlier);
    if (deps.hasListeners()) await deps.reconcileNow(nativeId);
  }
  let receipt: { conversationId: string };
  try {
    receipt = await deps.bridge.send({
      conversationId: nativeId,
      text: payloadText,
      ...(model && { model }),
    });
  } catch (error) {
    await cleanupSavedUploads(saved);
    throw error;
  }
  deps.recordSubmittedModel?.(nativeId, model);
  const now = new Date((deps.now ?? Date.now)()).toISOString();
  deps.enqueuePendingTurn(nativeId, {
    baseTurnCount,
    baseMessageCount,
    ...(baseAnchor && { baseAnchor }),
    turnId: `pending-${randomUUID().slice(0, 8)}`,
    ...(context?.requestId && { requestId: context.requestId }),
    text,
    uploadedImages: saved,
    startedAt: now,
  });
  deps.notifySubmitted(nativeId);
  return {
    nativeId: receipt.conversationId,
    ...(context?.requestId && { clientMessageId: context.requestId }),
  };
}
