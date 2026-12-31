import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  PierError,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import type { AgyAppBridge, BridgeHealth, BridgeInputBindingHint } from './app-bridge.ts';
import {
  assertDirectoryWithinProject,
  canonicalPath,
  cleanupSavedUploads,
  saveUploadedImages,
  type SavedUpload,
} from './app-input.ts';
import { resolveAppModelSlug } from './app-models.ts';
import type { EnqueuePendingTurnInput, PendingTurn } from './app-overlay.ts';
import type { InputBindingRecord } from './input-binding/index.ts';
import type { AgyModelReadOptions } from './model-cache.ts';
import { formatPromptWithImagePaths, type StoredSession } from './store.ts';

export interface AppCreateDeps {
  bridge: AgyAppBridge;
  sidecarUploadDir: string;
  now?: () => number;
  probeHealth: (force?: boolean) => Promise<BridgeHealth | undefined>;
  unavailableCreateError?: () => PierError;
  onBridgeUnavailable?: () => void;
  discoverModels: (
    fallbackSlug?: string,
    readOptions?: AgyModelReadOptions,
  ) => Promise<ReplyModels>;
  createdSessions: Map<string, StoredSession>;
  enqueuePendingTurn: (nativeId: string, input: EnqueuePendingTurnInput) => PendingTurn | undefined;
  commitUploadedAssets?: (
    nativeId: string,
    uploads: readonly SavedUpload[],
  ) => Promise<SavedUpload[]>;
  stageAndAcceptCreateBinding?: (
    nativeId: string,
    input: EnqueuePendingTurnInput & { requestId: string },
    hint: BridgeInputBindingHint,
  ) => Promise<InputBindingRecord | undefined>;
  prepareCreateBaseline: (nativeId: string) => void;
  notifySubmitted: (nativeId: string) => void;
  onError?: (stage: string, error: unknown) => void;
}

export function createAppCreationHandlers(deps: AppCreateDeps) {
  void deps.probeHealth().catch((error: unknown) => {
    deps.onError?.('health', error);
  });

  const assertCreatable = async () => {
    const health = await deps.probeHealth(true);
    if (!health) {
      throw deps.unavailableCreateError
        ? deps.unavailableCreateError()
        : new PierError(
            'create_unavailable',
            'Antigravity App Sidecar 桥接未运行，请先打开 Antigravity App 并启用 Pier Sidecar 后再试。',
            409,
          );
    }
    if (!health.canCreate) {
      throw new PierError(
        'create_unavailable',
        'Antigravity App Sidecar 尚未绑定 projectId，请在 ~/.gemini/config/config.json 中配置。',
        409,
      );
    }
    return health;
  };

  const createModels = async (_cwd: string, readOptions?: AgyModelReadOptions) => {
    await assertCreatable();
    return deps.discoverModels(undefined, readOptions);
  };

  const create = async (
    cwd: string,
    text: string,
    images?: readonly ReplyImage[],
    settings?: ReplySettings,
    creation?: { requestId?: string },
  ): Promise<Receipt> => {
    const health = await assertCreatable();
    const projectCwd = typeof health.projectCwd === 'string' ? health.projectCwd.trim() : '';
    const sessionCwd = projectCwd
      ? await assertDirectoryWithinProject(cwd, projectCwd)
      : await canonicalPath(cwd).catch((error: unknown) => {
          deps.onError?.('cwd-canonical', error);
          return resolve(cwd);
        });
    const hasImages = Boolean(images?.length);
    let model: string | undefined;
    if (settings && (settings.model || settings.effort || settings.permissionMode)) {
      const catalog = await deps.discoverModels();
      model = resolveAppModelSlug(catalog, settings, hasImages);
    }
    let saved = hasImages ? await saveUploadedImages(deps.sidecarUploadDir, images!) : [];
    const payloadText = formatPromptWithImagePaths(
      text,
      saved.map((item) => item.path),
    );
    let created: { conversationId: string } & BridgeInputBindingHint;
    try {
      created = await deps.bridge.create({
        text: payloadText,
        ...(model && { model }),
      });
    } catch (error) {
      if (error instanceof PierError && error.code === 'create_unavailable') {
        deps.onBridgeUnavailable?.();
      }
      const isDeliveryUnknown = error instanceof PierError && error.code === 'delivery_unknown';
      if (!isDeliveryUnknown) {
        await cleanupSavedUploads(saved);
      }
      throw error;
    }
    const { conversationId } = created;
    if (saved.length > 0 && deps.commitUploadedAssets) {
      saved = await deps.commitUploadedAssets(conversationId, saved);
    }
    const now = new Date((deps.now ?? Date.now)()).toISOString();
    const pendingTurnId = `pending-${randomUUID().slice(0, 8)}`;
    deps.createdSessions.set(conversationId, {
      nativeId: conversationId,
      title: '',
      cwd: sessionCwd,
      updatedAt: now,
    });
    deps.prepareCreateBaseline(conversationId);
    const pendingInput: EnqueuePendingTurnInput = {
      baseTurnCount: 0,
      baseMessageCount: 0,
      turnId: pendingTurnId,
      ...(creation?.requestId && { requestId: creation.requestId }),
      ...(created.nativeGroupId && { nativeGroupId: created.nativeGroupId }),
      text,
      uploadedImages: saved,
      startedAt: now,
    };
    const committed =
      creation?.requestId && deps.stageAndAcceptCreateBinding
        ? await deps.stageAndAcceptCreateBinding(
            conversationId,
            { ...pendingInput, requestId: creation.requestId },
            created,
          )
        : undefined;
    if (committed?.state !== 'bound') {
      deps.enqueuePendingTurn(conversationId, pendingInput);
    }
    deps.notifySubmitted(conversationId);
    return {
      nativeId: conversationId,
      ...(creation?.requestId && { clientMessageId: creation.requestId }),
    };
  };

  return { createModels, create };
}
