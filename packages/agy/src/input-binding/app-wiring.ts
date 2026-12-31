import { join, resolve } from 'node:path';
import type { BridgeInputBindingHint } from '../app-bridge.ts';
import type { SavedUpload } from '../app-input.ts';
import type { EnqueuePendingTurnInput } from '../app-overlay.ts';
import { invalidateTranscriptCacheForFile } from '../transcript-reader.ts';
import { invalidateTailCacheForFile } from '../transcript-tail-reader.ts';
import {
  abortInputBinding,
  commitInputBindingReceipt,
  markInputBindingDeliveryUnknown,
  stageInputBinding,
  type InputBindingRecord,
} from './binding-store.ts';
import { commitUploadedImageAssets, rollbackUploadedImageAssets } from './image-assets.ts';
import type { StagedBindingCandidate } from './overlay-reconcile.ts';

export interface AppOverlayBindingHooks {
  registerStagedBinding(nativeId: string, candidate: StagedBindingCandidate): void;
  removeStagedBinding(nativeId: string, requestId: string): void;
  getOverlay(nativeId: string): {
    submittedRequests: Map<string, string>;
    settledInputs: Set<string>;
    pendingTurns: { requestId?: string }[];
  };
}

export interface AppInputBindingControllerDeps {
  profile: string;
  sidecarUploadDir: string;
  now?: () => number;
  overlay: AppOverlayBindingHooks;
}

export function createAppInputBindingController(deps: AppInputBindingControllerDeps) {
  const { profile, sidecarUploadDir, now, overlay } = deps;

  function transcriptPath(nativeId: string): string {
    return join(
      resolve(profile),
      'brain',
      nativeId,
      '.system_generated',
      'logs',
      'transcript_full.jsonl',
    );
  }

  async function commitUploadedAssets(
    nativeId: string,
    uploads: readonly SavedUpload[],
  ): Promise<SavedUpload[]> {
    const committed = await commitUploadedImageAssets({
      profile,
      nativeId,
      uploads,
      extraAllowedRoots: [sidecarUploadDir],
      now,
    });
    if (committed.length > 0) {
      const path = transcriptPath(nativeId);
      invalidateTranscriptCacheForFile(path);
      invalidateTailCacheForFile(path);
    }
    return committed;
  }

  async function rollbackUploadedAssets(
    nativeId: string,
    uploads: readonly SavedUpload[],
  ): Promise<void> {
    await rollbackUploadedImageAssets(profile, nativeId, uploads);
  }

  async function stageSendBinding(
    nativeId: string,
    input: EnqueuePendingTurnInput & { requestId: string },
  ): Promise<InputBindingRecord> {
    const record = await stageInputBinding({
      profile,
      nativeId,
      requestId: input.requestId,
      pendingTurnId: input.turnId,
      baseTurnCount: input.baseTurnCount,
      baseMessageCount: input.baseMessageCount,
      baseAnchor: input.baseAnchor,
      text: input.text,
      uploadedImages: input.uploadedImages,
      startedAt: input.startedAt,
      now,
    });
    if (record.state === 'staged' || record.state === 'delivery_unknown') {
      overlay.registerStagedBinding(nativeId, {
        requestId: record.requestId,
        state: record.state,
        baseTurnCount: record.baseTurnCount,
        baseMessageCount: record.baseMessageCount,
        baseAnchor: record.baseAnchor,
        text: input.text,
        uploadedImages: [...input.uploadedImages],
        ...(record.nativeGroupId && { nativeGroupId: record.nativeGroupId }),
      });
    }
    return record;
  }

  async function commitSendReceipt(
    nativeId: string,
    requestId: string,
    hint: BridgeInputBindingHint,
  ): Promise<InputBindingRecord | undefined> {
    const committed = await commitInputBindingReceipt({
      profile,
      nativeId,
      requestId,
      ...(hint.nativeGroupId && { nativeGroupId: hint.nativeGroupId }),
      ...(hint.nativeTurnId && { nativeTurnId: hint.nativeTurnId }),
      ...(hint.nativeInputId && { nativeInputId: hint.nativeInputId }),
      now,
    });
    overlay.removeStagedBinding(nativeId, requestId);
    if (committed?.state === 'bound' && committed.nativeGroupId) {
      const state = overlay.getOverlay(nativeId);
      state.submittedRequests.set(committed.nativeGroupId, committed.requestId);
      state.settledInputs.add(committed.nativeGroupId);
      state.pendingTurns = state.pendingTurns.filter(
        (item) => item.requestId !== committed.requestId,
      );
    }
    return committed;
  }

  async function markDeliveryUnknown(nativeId: string, requestId: string): Promise<void> {
    const updated = await markInputBindingDeliveryUnknown(profile, nativeId, requestId, now);
    if (updated?.state === 'delivery_unknown') {
      overlay.registerStagedBinding(nativeId, {
        requestId: updated.requestId,
        state: 'delivery_unknown',
        baseTurnCount: updated.baseTurnCount,
        baseMessageCount: updated.baseMessageCount,
        baseAnchor: updated.baseAnchor,
        text: updated.pendingText ?? '',
        uploadedImages: updated.attachments.map((att) => ({
          path: att.path,
          name: att.name,
          mediaType: att.mediaType,
          assetId: att.assetId,
          ordinal: att.ordinal,
          ...(att.uploadId && { uploadId: att.uploadId }),
          ...(att.size !== undefined && { size: att.size }),
          ...(att.sha256 && { sha256: att.sha256 }),
        })),
        ...(updated.nativeGroupId && { nativeGroupId: updated.nativeGroupId }),
      });
    }
  }

  async function abortSendBinding(nativeId: string, requestId: string): Promise<void> {
    overlay.removeStagedBinding(nativeId, requestId);
    await abortInputBinding(profile, nativeId, requestId);
  }

  async function stageAndAcceptCreateBinding(
    nativeId: string,
    input: EnqueuePendingTurnInput & { requestId: string },
    hint: BridgeInputBindingHint,
  ): Promise<InputBindingRecord | undefined> {
    await stageSendBinding(nativeId, input);
    return commitSendReceipt(nativeId, input.requestId, hint);
  }

  return {
    commitUploadedAssets,
    rollbackUploadedAssets,
    stageSendBinding,
    commitSendReceipt,
    markDeliveryUnknown,
    abortSendBinding,
    stageAndAcceptCreateBinding,
  };
}
