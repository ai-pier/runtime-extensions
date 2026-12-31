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
import type { AgyAppBridge, BridgeHealth, BridgeInputBindingHint } from './app-bridge.ts';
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
import type { InputBindingRecord } from './input-binding/index.ts';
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
  unavailableSendError?: () => PierError;
  onBridgeUnavailable?: () => void;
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
  commitUploadedAssets?: (
    nativeId: string,
    uploads: readonly SavedUpload[],
  ) => Promise<SavedUpload[]>;
  rollbackUploadedAssets?: (nativeId: string, uploads: readonly SavedUpload[]) => Promise<void>;
  stageInputBinding?: (
    nativeId: string,
    input: EnqueuePendingTurnInput & { requestId: string },
  ) => Promise<InputBindingRecord>;
  commitInputReceipt?: (
    nativeId: string,
    requestId: string,
    hint: BridgeInputBindingHint,
  ) => Promise<InputBindingRecord | undefined>;
  markBindingDeliveryUnknown?: (nativeId: string, requestId: string) => Promise<void>;
  abortInputBinding?: (nativeId: string, requestId: string) => Promise<void>;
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
    throw deps.unavailableSendError
      ? deps.unavailableSendError()
      : new PierError('session_read_only', deps.readOnlyReason, 409);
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
    if (deps.commitUploadedAssets) {
      try {
        saved = await deps.commitUploadedAssets(nativeId, saved);
      } catch (error) {
        await cleanupSavedUploads(saved);
        throw error;
      }
    }
  }
  const payloadText = formatPromptWithImagePaths(
    text,
    saved.map((item) => item.path),
  );
  const pendingTurnId = `pending-${randomUUID().slice(0, 8)}`;
  const startedAt = new Date((deps.now ?? Date.now)()).toISOString();
  if (context?.requestId && deps.stageInputBinding) {
    try {
      await deps.stageInputBinding(nativeId, {
        baseTurnCount,
        baseMessageCount,
        ...(baseAnchor && { baseAnchor }),
        turnId: pendingTurnId,
        requestId: context.requestId,
        text,
        uploadedImages: saved,
        startedAt,
      });
    } catch (error) {
      await deps.rollbackUploadedAssets?.(nativeId, saved);
      await cleanupSavedUploads(saved);
      throw error;
    }
  }
  if (!isSteer && snapshot) {
    deps.prepareSendBaseline(nativeId, snapshot, !tailBaseline?.hasEarlier);
    if (deps.hasListeners()) await deps.reconcileNow(nativeId);
  }
  let receipt: { conversationId: string } & BridgeInputBindingHint;
  try {
    receipt = await deps.bridge.send({
      conversationId: nativeId,
      text: payloadText,
      ...(model && { model }),
    });
  } catch (error) {
    if (error instanceof PierError && error.code === 'session_read_only') {
      deps.onBridgeUnavailable?.();
    }
    const isDeliveryUnknown = error instanceof PierError && error.code === 'delivery_unknown';
    if (isDeliveryUnknown) {
      // Delivery is uncertain after UDS write: keep staged assets and binding intact for recovery.
      if (context?.requestId) {
        await deps.markBindingDeliveryUnknown?.(nativeId, context.requestId);
      }
    } else {
      await deps.rollbackUploadedAssets?.(nativeId, saved);
      await cleanupSavedUploads(saved);
      if (context?.requestId) {
        await deps.abortInputBinding?.(nativeId, context.requestId);
      }
    }
    throw error;
  }
  deps.recordSubmittedModel?.(nativeId, model);
  const committed =
    context?.requestId && deps.commitInputReceipt
      ? await deps.commitInputReceipt(nativeId, context.requestId, receipt)
      : undefined;
  if (committed?.state !== 'bound') {
    deps.enqueuePendingTurn(nativeId, {
      baseTurnCount,
      baseMessageCount,
      ...(baseAnchor && { baseAnchor }),
      turnId: pendingTurnId,
      ...(context?.requestId && { requestId: context.requestId }),
      ...(receipt.nativeGroupId && { nativeGroupId: receipt.nativeGroupId }),
      text,
      uploadedImages: saved,
      startedAt,
    });
  }
  deps.notifySubmitted(nativeId);
  return {
    nativeId: receipt.conversationId,
    ...(context?.requestId && { clientMessageId: context.requestId }),
  };
}
