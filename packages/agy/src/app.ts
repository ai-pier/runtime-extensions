import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { existsSync } from 'node:fs';
import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  PierError,
  nativeIdPattern,
  validateReplySettings,
  type Access,
  type Activity,
  type Adapter,
  type DetailReadOptions,
  type HistoryObservationRequest,
  type HistoryRequest,
  type Message,
  type NativeChange,
  type NativeDetail,
  type NativeHistoryPage,
  type NativeObservation,
  type NativeSession,
  type NativeToolBody,
  type Receipt,
  type ReplyImage,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
  type ToolBodyRef,
} from '@ai-pier/core';
import {
  createAgyAppBridgeClient,
  defaultBridgeSocketPath,
  type AgyAppBridge,
} from './app-bridge.ts';
import { heldAgyAppWriters } from './locks.ts';
import { currentSelection, parseModelsFromCli, resolveAcpSelection } from './protocol.ts';
import {
  alignActiveTurnRanges,
  applyToolBodyMode,
  assignTurnInputSourceMessageId,
  buildHistoryPage,
  formatPromptWithImagePaths,
  listStoredSessions,
  lookupStoredSession,
  observeSnapshot,
  paginateSnapshot,
  readStoredImage,
  readTranscriptSnapshot,
  resolveStoredToolBody,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import { observeAgyFiles } from './watch.ts';

const execFileAsync = promisify(execFile);
const diagnostics = channel('ai-pier.agy-app.observation');
const readOnlyReason = '该会话由 Antigravity App 原生管理，启用 Pier Sidecar 后可支持续聊。';
const readOnlyAccess: Access = { mode: 'read-only', reason: readOnlyReason };
const pendingTurnTtlMs = 15_000;
const maxUploadImageBytes = 24 * 1024 * 1024;

const uploadExtensions: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const agentApiTierModels: readonly ReplyModel[] = [
  {
    id: 'pro',
    name: 'Pro (Tier)',
    description: 'Antigravity App Pro 档位（由 App 选择默认 Pro 模型）',
    efforts: [],
    acceptsImages: true,
  },
  {
    id: 'flash',
    name: 'Flash (Tier)',
    description: 'Antigravity App Flash 档位（均衡速度与能力）',
    efforts: [],
    acceptsImages: true,
  },
  {
    id: 'flash_lite',
    name: 'Flash Lite (Tier)',
    description: 'Antigravity App Flash Lite 档位（最快响应）',
    efforts: [],
    acceptsImages: true,
  },
];

export interface AgyAppOptions {
  profile?: string;
  env?: NodeJS.ProcessEnv;
  executable?: string;
  bridge?: AgyAppBridge;
  bridgeSocket?: string;
  sidecarId?: string;
  allowCreate?: boolean;
  listModels?: () => Promise<ReplyModels>;
  checkWriters?: (profile: string, nativeIds: readonly string[]) => Promise<Set<string>>;
  watchFiles?: boolean;
}

interface SavedUpload {
  path: string;
  name: string;
  mediaType: string;
}

interface PendingTurn {
  baseTurnCount: number;
  turnId: string;
  requestId?: string;
  text: string;
  uploadedImages: SavedUpload[];
  startedAt: string;
  expiresAt: number;
}

interface SessionOverlay {
  submittedRequests: Map<number, string>;
  pendingTurn?: PendingTurn;
}

function emptySnapshot(): TranscriptSnapshot {
  return {
    revision: 'empty',
    bytes: 0,
    messages: [],
    ranges: [],
    toolBodies: new Map(),
    images: new Map(),
  };
}

async function canonicalPath(dir: string): Promise<string> {
  try {
    return await realpath(dir);
  } catch {
    return resolve(dir);
  }
}

async function saveUploadedImages(
  targetDir: string,
  images: readonly ReplyImage[],
): Promise<SavedUpload[]> {
  if (!images.length) return [];
  const decoded: Array<{ bytes: Buffer; mediaType: string; ext: string }> = [];
  for (const image of images) {
    const ext = uploadExtensions[image.mediaType];
    if (!ext) {
      throw new PierError('invalid_request', '不支持的图片格式。', 400);
    }
    const raw = typeof image.data === 'string' ? image.data.trim() : '';
    if (!raw || raw.length > Math.ceil(maxUploadImageBytes / 3) * 4 + 4) {
      throw new PierError('image_too_large', '上传的图片超过大小限制。', 413);
    }
    const bytes = Buffer.from(raw, 'base64');
    if (!bytes.length) {
      throw new PierError('invalid_request', '图片内容为空或格式无效。', 400);
    }
    if (bytes.length > maxUploadImageBytes) {
      throw new PierError('image_too_large', '上传的图片超过大小限制。', 413);
    }
    decoded.push({ bytes, mediaType: image.mediaType, ext });
  }

  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const saved: SavedUpload[] = [];
  try {
    const stamp = Date.now();
    for (let index = 0; index < decoded.length; index++) {
      const item = decoded[index];
      const name = `pier-${stamp}-${index}-${randomUUID().slice(0, 8)}${item.ext}`;
      const path = join(targetDir, name);
      await writeFile(path, item.bytes, { mode: 0o600 });
      saved.push({ path, name, mediaType: item.mediaType });
    }
    return saved;
  } catch (error) {
    await cleanupSavedUploads(saved);
    throw error;
  }
}

async function cleanupSavedUploads(saved: readonly SavedUpload[]) {
  if (!saved.length) return;
  await Promise.allSettled(saved.map((item) => unlink(item.path)));
}

function mergeAppModels(cliCatalog: ReplyModels | undefined, fallbackSlug?: string): ReplyModels {
  const models: ReplyModel[] = [];
  const seen = new Set<string>();
  for (const model of cliCatalog?.models ?? []) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    models.push({ ...model, acceptsImages: true });
  }
  for (const tier of agentApiTierModels) {
    if (seen.has(tier.id)) continue;
    seen.add(tier.id);
    models.push({ ...tier });
  }
  const current = currentSelection(models, fallbackSlug) ?? cliCatalog?.current;
  return {
    controls: {
      model: true,
      effort: models.some((m) => m.efforts.length > 0),
    },
    ...(current && { current }),
    models,
  };
}

export function resolveAppModelSlug(
  catalog: ReplyModels,
  settings?: ReplySettings,
  hasImages = false,
): string | undefined {
  if (!settings) return undefined;
  if (settings.permissionMode) {
    throw new PierError(
      'permission_mode_unavailable',
      'Antigravity App 暂不支持通过桥接切换权限模式。',
      409,
    );
  }
  if (!settings.model && !settings.effort) return undefined;
  validateReplySettings(catalog, settings, hasImages);
  const selected = resolveAcpSelection(catalog, settings);
  const baseId = selected.model ?? catalog.current?.model;
  if (!baseId) return undefined;
  const entry = catalog.models.find((m) => m.id === baseId);
  if (!entry) return baseId;
  const effort =
    selected.effort ?? (settings.model ? entry.defaultEffort : catalog.current?.effort);
  if (effort) {
    const variant = `${entry.id}-${effort}`;
    if (entry.aliases?.includes(variant)) return variant;
  }
  return entry.id;
}

export function createAgyAppAdapter(options: AgyAppOptions = {}): Adapter {
  const env = options.env ?? process.env;
  const executable = options.executable ?? 'agy';
  const profile = resolve(
    options.profile ?? env.PIER_AGY_APP_HOME ?? join(homedir(), '.gemini', 'antigravity'),
  );
  const socketPath = resolve(
    options.bridgeSocket ??
      env.PIER_AGY_APP_BRIDGE_SOCKET ??
      defaultBridgeSocketPath(profile, options.sidecarId),
  );
  const sidecarUploadDir = join(dirname(socketPath), 'uploads');
  const bridge = options.bridge ?? createAgyAppBridgeClient(socketPath);
  const enableCreate =
    options.allowCreate ??
    (options.bridge !== undefined ||
      options.bridgeSocket !== undefined ||
      env.PIER_AGY_APP_BRIDGE_SOCKET !== undefined ||
      env.PIER_AGY_APP_ALLOW_CREATE === '1' ||
      existsSync(socketPath));
  const checkWriters = options.checkWriters ?? heldAgyAppWriters;
  const listeners = new Set<(hint: NativeChange) => void>();
  const overlays = new Map<string, SessionOverlay>();
  const createdSessions = new Map<string, StoredSession>();
  const summarySignatures = new Map<string, string>();
  let summaryInitialized = false;
  let reconcilingSummary = false;
  let summaryPending = false;
  let cachedModels: { at: number; catalog: ReplyModels } | undefined;

  function summarySignature(session: StoredSession): string {
    return [
      session.nativeStatus ?? '',
      session.notFullyIdle ? '1' : '0',
      session.updatedAt,
      session.title,
    ].join('\0');
  }

  function recordSummarySnapshot(sessions: readonly StoredSession[]): string[] {
    const changed: string[] = [];
    const seen = new Set<string>();
    for (const session of sessions) {
      seen.add(session.nativeId);
      const next = summarySignature(session);
      const prev = summarySignatures.get(session.nativeId);
      if (summaryInitialized && prev !== next) {
        changed.push(session.nativeId);
      }
      summarySignatures.set(session.nativeId, next);
    }
    for (const id of [...summarySignatures.keys()]) {
      if (!seen.has(id)) {
        summarySignatures.delete(id);
        if (summaryInitialized) changed.push(id);
      }
    }
    summaryInitialized = true;
    return changed;
  }

  async function reconcileSummaryChanges(): Promise<void> {
    if (reconcilingSummary) {
      summaryPending = true;
      return;
    }
    reconcilingSummary = true;
    try {
      do {
        summaryPending = false;
        const stored = await listStoredSessions(profile);
        if (!stored) continue;
        for (const nativeId of recordSummarySnapshot(stored)) {
          publish({ nativeId, scope: 'session' });
        }
      } while (summaryPending);
    } finally {
      reconcilingSummary = false;
    }
  }

  const publish = (hint: NativeChange) => {
    for (const listener of [...listeners]) {
      try {
        listener(hint);
      } catch {
        // Ignore observer listener errors.
      }
    }
  };

  function getOverlay(nativeId: string): SessionOverlay {
    let overlay = overlays.get(nativeId);
    if (!overlay) {
      overlay = { submittedRequests: new Map() };
      overlays.set(nativeId, overlay);
    }
    return overlay;
  }

  function activePendingTurn(nativeId: string): PendingTurn | undefined {
    const overlay = overlays.get(nativeId);
    const pending = overlay?.pendingTurn;
    if (!pending) return undefined;
    if (Date.now() >= pending.expiresAt) {
      overlay.pendingTurn = undefined;
      return undefined;
    }
    return pending;
  }

  function activityFor(session: StoredSession, writers: ReadonlySet<string>): Activity {
    const pending = activePendingTurn(session.nativeId);
    if (pending) {
      return { state: 'running', since: pending.startedAt };
    }
    if (writers.has(session.nativeId)) {
      const running =
        session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING' || session.notFullyIdle === true;
      return { state: running ? 'running' : 'idle' };
    }
    return { state: 'idle' };
  }

  async function requireSession(nativeId: string): Promise<StoredSession> {
    const stored = await lookupStoredSession(profile, nativeId);
    if (stored) {
      createdSessions.delete(nativeId);
      return stored;
    }
    const created = createdSessions.get(nativeId);
    if (created) return created;
    throw new PierError('session_not_found', '原生来源中没有找到这段会话', 404);
  }

  function applyOverlay(nativeId: string, snapshot: TranscriptSnapshot): TranscriptSnapshot {
    const overlay = overlays.get(nativeId);
    if (!overlay || (!overlay.submittedRequests.size && !overlay.pendingTurn)) {
      return snapshot;
    }
    const messages = [...snapshot.messages];
    const ranges = snapshot.ranges.map((r) => ({ ...r }));
    const toolBodies = new Map(snapshot.toolBodies);
    const images = new Map(snapshot.images);

    const pending = activePendingTurn(nativeId);
    if (pending) {
      if (ranges.length > pending.baseTurnCount) {
        overlay.pendingTurn = undefined;
      } else {
        const start = messages.length;
        const sourceMessageId = pending.requestId ?? `${pending.turnId}-user`;
        if (pending.text.trim() || !pending.uploadedImages.length) {
          messages.push({
            id: `${pending.turnId}/user`,
            turnId: pending.turnId,
            sourceMessageId,
            nativeType: 'userMessage',
            role: 'user',
            text: pending.text,
            at: pending.startedAt,
          });
        }
        pending.uploadedImages.forEach((img, imgIndex) => {
          const key = createHash('sha256')
            .update(JSON.stringify([nativeId, pending.turnId, 'input', img.path]))
            .digest('hex');
          images.set(key, {
            key,
            name: img.name,
            mediaType: img.mediaType,
            path: img.path,
          });
          messages.push({
            id: `${pending.turnId}/image-${imgIndex}`,
            turnId: pending.turnId,
            sourceMessageId,
            nativeType: 'userImage',
            role: 'user',
            text: img.name,
            at: pending.startedAt,
            presentation: {
              kind: 'attachment',
              mediaType: img.mediaType,
              name: img.name,
              imageKey: key,
              imageSource: 'input',
            },
          });
        });
        const prevRev = ranges.length ? ranges[ranges.length - 1].revision : '';
        ranges.push({
          id: pending.turnId,
          start,
          end: messages.length,
          status: 'running',
          startedAt: pending.startedAt,
          revision: `pending:${pending.turnId}:${messages.length}`,
          previousRevision: prevRev,
        });
      }
    }

    if (overlay.submittedRequests.size) {
      for (const [turnIdx, reqId] of overlay.submittedRequests) {
        const range = ranges[turnIdx];
        if (!range) continue;
        assignTurnInputSourceMessageId(messages, range, reqId);
      }
    }

    return {
      ...snapshot,
      messages,
      ranges,
      toolBodies,
      images,
    };
  }

  async function snapshotFor(nativeId: string): Promise<TranscriptSnapshot> {
    const base = (await readTranscriptSnapshot(profile, nativeId)) ?? emptySnapshot();
    return applyOverlay(nativeId, base);
  }

  async function discoverModels(fallbackSlug?: string): Promise<ReplyModels> {
    if (options.listModels) {
      const cliCatalog = await options.listModels();
      return mergeAppModels(cliCatalog, fallbackSlug);
    }
    if (cachedModels && Date.now() - cachedModels.at < 60_000) {
      return mergeAppModels(cachedModels.catalog, fallbackSlug);
    }
    try {
      const { stdout } = await execFileAsync(executable, ['models'], {
        env,
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const cliCatalog = parseModelsFromCli(stdout);
      if (cliCatalog.models.length > 0) {
        cachedModels = { at: Date.now(), catalog: cliCatalog };
      }
      return mergeAppModels(cliCatalog, fallbackSlug);
    } catch (error) {
      diagnostics.publish({
        stage: 'models',
        code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
      });
      return mergeAppModels(undefined, fallbackSlug);
    }
  }

  async function readDetail(
    nativeId: string,
    selection?: DetailReadOptions | { observe: HistoryObservationRequest },
  ): Promise<NativeObservation> {
    const session = await requireSession(nativeId);
    const [snapshot, writers, health] = await Promise.all([
      snapshotFor(nativeId),
      checkWriters(profile, [nativeId]),
      bridge.health(),
    ]);
    const activity = activityFor(session, writers);
    const effectiveSnapshot = alignActiveTurnRanges(snapshot, activity);
    const access: Access = health?.canSend ? { mode: 'reply' } : readOnlyAccess;
    const isObserve = !!selection && 'observe' in selection;
    const readOpts = isObserve ? undefined : selection;

    let messages: Message[];
    let turns: NativeDetail['turns'];
    let historyCursor: NativeDetail['history'];
    let observation: NativeObservation['history'];

    if (isObserve) {
      const observed = observeSnapshot(effectiveSnapshot, selection.observe);
      messages = observed.messages;
      turns = observed.turns;
      observation = observed.observation;
    } else if (readOpts?.recentTurns !== undefined) {
      const page = paginateSnapshot(
        nativeId,
        effectiveSnapshot,
        readOpts.recentTurns,
        undefined,
        readOpts.toolBodies,
      );
      messages = page.messages;
      turns = page.turns;
      historyCursor = page.history;
    } else {
      messages = applyToolBodyMode(
        effectiveSnapshot.messages,
        effectiveSnapshot.toolBodies,
        readOpts?.toolBodies,
      );
      turns = effectiveSnapshot.ranges.map((range) => ({
        id: range.id,
        status: range.status,
        previousRevision: range.previousRevision,
        ...(range.startedAt && { startedAt: range.startedAt }),
        ...(range.completedAt && { completedAt: range.completedAt }),
      }));
    }

    const detail: NativeDetail = {
      session: {
        nativeId: session.nativeId,
        title: session.title,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        activity,
      },
      access,
      ...(access.mode === 'reply' && { canConfigureReply: true }),
      messages,
      turns,
      ...(historyCursor && { history: historyCursor }),
      ...(snapshot.lastReplyModel && { lastReplyModel: snapshot.lastReplyModel }),
    };

    return { detail, ...(observation && { history: observation }) };
  }

  const adapter: Adapter = {
    agent: 'agy-app',
    supportsImageInput: true,
    async list() {
      const stored = (await listStoredSessions(profile)) ?? [];
      recordSummarySnapshot(stored);
      const seen = new Set(stored.map((s) => s.nativeId));
      const merged = [...stored];
      for (const [id, created] of createdSessions) {
        if (seen.has(id)) {
          createdSessions.delete(id);
        } else {
          merged.push(created);
        }
      }
      const writers = await checkWriters(
        profile,
        merged.map((s) => s.nativeId),
      );
      return merged.map(
        (session): NativeSession => ({
          nativeId: session.nativeId,
          title: session.title,
          cwd: session.cwd,
          updatedAt: session.updatedAt,
          activity: activityFor(session, writers),
        }),
      );
    },
    async locate(nativeId: string) {
      const session = await requireSession(nativeId);
      return { nativeId: session.nativeId, cwd: session.cwd };
    },
    async lookup(nativeId: string) {
      const session = await requireSession(nativeId);
      const writers = await checkWriters(profile, [nativeId]);
      return {
        nativeId: session.nativeId,
        title: session.title,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        activity: activityFor(session, writers),
      };
    },
    async read(nativeId: string, readOptions?: DetailReadOptions) {
      return (await readDetail(nativeId, readOptions)).detail;
    },
    async readObserved(nativeId: string, request: HistoryObservationRequest) {
      return readDetail(nativeId, { observe: request });
    },
    async readHistory(nativeId: string, request: HistoryRequest): Promise<NativeHistoryPage> {
      const session = await requireSession(nativeId);
      const snapshot = await snapshotFor(nativeId);
      return buildHistoryPage({ nativeId: session.nativeId, cwd: session.cwd }, snapshot, request);
    },
    async readToolBody(nativeId: string, ref: ToolBodyRef): Promise<NativeToolBody> {
      const session = await requireSession(nativeId);
      const snapshot = await snapshotFor(nativeId);
      return resolveStoredToolBody({ nativeId: session.nativeId, cwd: session.cwd }, snapshot, ref);
    },
    async readImage(nativeId: string, key: string): Promise<Uint8Array> {
      await requireSession(nativeId);
      const snapshot = await snapshotFor(nativeId);
      return readStoredImage(profile, nativeId, snapshot, key, [sidecarUploadDir]);
    },
    async replyModels(nativeId: string): Promise<ReplyModels> {
      await requireSession(nativeId);
      const health = await bridge.health(true);
      if (!health?.canSend) {
        throw new PierError('session_read_only', readOnlyReason, 409);
      }
      const snapshot = await snapshotFor(nativeId);
      return discoverModels(snapshot.lastReplyModel);
    },
    async send(
      nativeId: string,
      text: string,
      images?: readonly ReplyImage[],
      settings?: ReplySettings,
      context?: { requestId?: string },
    ): Promise<Receipt> {
      await requireSession(nativeId);
      const health = await bridge.health(true);
      if (!health?.canSend) {
        throw new PierError('session_read_only', readOnlyReason, 409);
      }
      const snapshot = (await readTranscriptSnapshot(profile, nativeId)) ?? emptySnapshot();
      const hasImages = Boolean(images?.length);
      let model: string | undefined;
      if (settings && (settings.model || settings.effort || settings.permissionMode)) {
        const catalog = await discoverModels(snapshot.lastReplyModel);
        model = resolveAppModelSlug(catalog, settings, hasImages);
      }
      let saved: SavedUpload[] = [];
      if (hasImages) {
        if (!nativeIdPattern.test(nativeId) || basename(nativeId) !== nativeId) {
          throw new PierError('invalid_request', '目标会话标识无效。', 400);
        }
        saved = await saveUploadedImages(
          join(profile, 'brain', nativeId, '.user_uploaded'),
          images!,
        );
      }
      const payloadText = formatPromptWithImagePaths(
        text,
        saved.map((item) => item.path),
      );
      let receipt: { conversationId: string };
      try {
        receipt = await bridge.send({
          conversationId: nativeId,
          text: payloadText,
          ...(model && { model }),
        });
      } catch (error) {
        await cleanupSavedUploads(saved);
        throw error;
      }
      const now = new Date().toISOString();
      const overlay = getOverlay(nativeId);
      const baseTurnCount = snapshot.ranges.length;
      if (context?.requestId) {
        overlay.submittedRequests.set(baseTurnCount, context.requestId);
      }
      overlay.pendingTurn = {
        baseTurnCount,
        turnId: `pending-${randomUUID().slice(0, 8)}`,
        ...(context?.requestId && { requestId: context.requestId }),
        text,
        uploadedImages: saved,
        startedAt: now,
        expiresAt: Date.now() + pendingTurnTtlMs,
      };
      publish({ nativeId, scope: 'messages' });
      publish({ nativeId, scope: 'session' });
      return {
        nativeId: receipt.conversationId,
        ...(context?.requestId && { clientMessageId: context.requestId }),
      };
    },
    async observe(listener: (hint: NativeChange) => void) {
      listeners.add(listener);
      if (!summaryInitialized) {
        const initial = await listStoredSessions(profile).catch(() => undefined);
        if (initial) recordSummarySnapshot(initial);
      }
      let stopFiles: (() => void) | undefined;
      if (options.watchFiles !== false) {
        try {
          stopFiles = await observeAgyFiles(profile, publish, {
            onSummaryChange: () => {
              void reconcileSummaryChanges();
            },
          });
        } catch (error) {
          diagnostics.publish({
            stage: 'watch',
            code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
          });
        }
      }
      return () => {
        listeners.delete(listener);
        stopFiles?.();
      };
    },
    async close() {
      listeners.clear();
      overlays.clear();
      createdSessions.clear();
    },
  };

  if (enableCreate) {
    adapter.createModels = async () => {
      const health = await bridge.health(true);
      if (!health?.canCreate) {
        throw new PierError(
          'create_unavailable',
          'Antigravity App Sidecar 未就绪或未绑定 projectId，无法新建会话。',
          409,
        );
      }
      return discoverModels();
    };

    adapter.create = async (
      cwd: string,
      text: string,
      images?: readonly ReplyImage[],
      settings?: ReplySettings,
      creation?: { requestId?: string },
    ): Promise<Receipt> => {
      const health = await bridge.health(true);
      if (!health) {
        throw new PierError(
          'create_unavailable',
          'Antigravity App Sidecar 桥接未运行，无法新建会话。',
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
      if (health.projectCwd) {
        const [requestedDir, projectDir] = await Promise.all([
          canonicalPath(cwd),
          canonicalPath(health.projectCwd),
        ]);
        if (requestedDir !== projectDir) {
          throw new PierError(
            'invalid_directory',
            `Antigravity App Sidecar 当前绑定项目目录为 ${projectDir}，请在该目录下新建会话。`,
            409,
          );
        }
      }
      const hasImages = Boolean(images?.length);
      let model: string | undefined;
      if (settings && (settings.model || settings.effort || settings.permissionMode)) {
        const catalog = await discoverModels();
        model = resolveAppModelSlug(catalog, settings, hasImages);
      }
      const saved = hasImages ? await saveUploadedImages(sidecarUploadDir, images!) : [];
      const payloadText = formatPromptWithImagePaths(
        text,
        saved.map((item) => item.path),
      );
      let conversationId: string;
      try {
        ({ conversationId } = await bridge.create({
          text: payloadText,
          ...(model && { model }),
        }));
      } catch (error) {
        await cleanupSavedUploads(saved);
        throw error;
      }
      const now = new Date().toISOString();
      createdSessions.set(conversationId, {
        nativeId: conversationId,
        title: '',
        cwd,
        updatedAt: now,
      });
      const overlay = getOverlay(conversationId);
      if (creation?.requestId) {
        overlay.submittedRequests.set(0, creation.requestId);
      }
      overlay.pendingTurn = {
        baseTurnCount: 0,
        turnId: `pending-${randomUUID().slice(0, 8)}`,
        ...(creation?.requestId && { requestId: creation.requestId }),
        text,
        uploadedImages: saved,
        startedAt: now,
        expiresAt: Date.now() + pendingTurnTtlMs,
      };
      publish({ nativeId: conversationId, scope: 'session' });
      publish({ nativeId: conversationId, scope: 'messages' });
      return {
        nativeId: conversationId,
        ...(creation?.requestId && { clientMessageId: creation.requestId }),
      };
    };
  }

  return adapter;
}
