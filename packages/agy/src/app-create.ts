import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  PierError,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import type { AgyAppBridge, BridgeHealth } from './app-bridge.ts';
import {
  assertDirectoryWithinProject,
  canonicalPath,
  cleanupSavedUploads,
  saveUploadedImages,
} from './app-input.ts';
import { resolveAppModelSlug } from './app-models.ts';
import { emptySnapshot, type EnqueuePendingTurnInput, type PendingTurn } from './app-overlay.ts';
import type { AgyModelReadOptions } from './model-cache.ts';
import {
  formatPromptWithImagePaths,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';

export interface AppCreateDeps {
  bridge: AgyAppBridge;
  sidecarUploadDir: string;
  now?: () => number;
  probeHealth: (force?: boolean) => Promise<BridgeHealth | undefined>;
  discoverModels: (
    fallbackSlug?: string,
    readOptions?: AgyModelReadOptions,
  ) => Promise<ReplyModels>;
  createdSessions: Map<string, StoredSession>;
  enqueuePendingTurn: (nativeId: string, input: EnqueuePendingTurnInput) => PendingTurn | undefined;
  emitPendingStarted: (
    nativeId: string,
    turnId: string | undefined,
    baseSnapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
  ) => void;
  onProbeError?: (error: unknown) => void;
}

export function createAppCreationHandlers(deps: AppCreateDeps) {
  void deps.probeHealth().catch((error: unknown) => {
    deps.onProbeError?.(error);
  });

  const assertCreatable = async () => {
    const health = await deps.probeHealth(true);
    if (!health) {
      throw new PierError(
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
      : await canonicalPath(cwd).catch(() => resolve(cwd));
    const hasImages = Boolean(images?.length);
    let model: string | undefined;
    if (settings && (settings.model || settings.effort || settings.permissionMode)) {
      const catalog = await deps.discoverModels();
      model = resolveAppModelSlug(catalog, settings, hasImages);
    }
    const saved = hasImages ? await saveUploadedImages(deps.sidecarUploadDir, images!) : [];
    const payloadText = formatPromptWithImagePaths(
      text,
      saved.map((item) => item.path),
    );
    let conversationId: string;
    try {
      ({ conversationId } = await deps.bridge.create({
        text: payloadText,
        ...(model && { model }),
      }));
    } catch (error) {
      await cleanupSavedUploads(saved);
      throw error;
    }
    const now = new Date((deps.now ?? Date.now)()).toISOString();
    deps.createdSessions.set(conversationId, {
      nativeId: conversationId,
      title: '',
      cwd: sessionCwd,
      updatedAt: now,
    });
    const pending = deps.enqueuePendingTurn(conversationId, {
      baseTurnCount: 0,
      baseMessageCount: 0,
      turnId: `pending-${randomUUID().slice(0, 8)}`,
      ...(creation?.requestId && { requestId: creation.requestId }),
      text,
      uploadedImages: saved,
      startedAt: now,
    });
    deps.emitPendingStarted(conversationId, pending?.turnId, emptySnapshot());
    return {
      nativeId: conversationId,
      ...(creation?.requestId && { clientMessageId: creation.requestId }),
    };
  };

  return { createModels, create };
}
