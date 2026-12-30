import { randomUUID } from 'node:crypto';
import {
  nativeProviderId,
  PierError,
  validateReplySettings,
  type Adapter,
  type NativeStreamUpdate,
  type PierMcpAccess,
  type Receipt,
  type ReplyImage,
  type ReplySettings,
  type TurnSummary,
} from '@ai-pier/core';
import { openNativeContinuation } from './native.ts';
import {
  assertSupportedClaudeSettings,
  normalizeClaudeDisallowedTools,
  reportNativeError,
  type NativeInitSelection,
} from './native-process.ts';
import { prepareStartWatcher } from './start-watcher.ts';
import type { CompatibleOptions } from './index.ts';
import type { createProfileReader } from './profile-reader.ts';
import type { trackTurns } from './turn-tracker.ts';
import type { createClaudeQuotaEvents } from './quota-events.ts';
import type { createReplyModelReader } from './reply-models.ts';
import { validatePermissionMode, type createPermissionReader } from './permissions.ts';
import { resolveClaudeProxySettings, type providerResolver } from './provider.ts';

export interface WriterIdentityFields {
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  disallowedTools?: readonly string[];
  mcpAccess?: PierMcpAccess;
  providerFingerprint: string;
}

export function buildWriterIdentity(fields: WriterIdentityFields): string {
  return JSON.stringify([
    fields.cwd,
    fields.model,
    fields.effort,
    fields.permissionMode,
    fields.disallowedTools,
    fields.mcpAccess,
    fields.providerFingerprint,
  ]);
}

export type RetainedEntry = {
  identity: string;
  identityFields: WriterIdentityFields;
  confirmedSelection?: ReplySettings;
  process: ReturnType<typeof openNativeContinuation>;
  timeout?: NodeJS.Timeout;
  finished?: Promise<void>;
};

export interface RetainedTurnParams {
  writer: RetainedEntry;
  getSessionId(): string;
  hold: ReturnType<ReturnType<typeof trackTurns>['holdSession']>;
  text: string;
  images: readonly ReplyImage[];
  requestId?: string;
  onStream?: (event: NativeStreamUpdate) => void;
  confirm: (failed?: boolean) => Promise<TurnSummary | undefined>;
  effectiveSettings?: ReplySettings;
  providerId: string;
  isProxy: boolean;
  onAdmitted?: (receipt: Receipt) => void;
}

interface StartWriterDeps {
  options: CompatibleOptions;
  history: ReturnType<typeof createProfileReader>;
  tracker: ReturnType<typeof trackTurns>;
  quota: ReturnType<typeof createClaudeQuotaEvents>;
  modelsFor: ReturnType<typeof createReplyModelReader>;
  permissionModes: ReturnType<typeof createPermissionReader>;
  resolveProviderLaunch: ReturnType<typeof providerResolver>;
  retained: Map<string, RetainedEntry>;
  currentExecutable(): string;
  continuationExtraArgs(providerExtraArgs: readonly string[]): string[];
  buildWriterIdentity(fields: WriterIdentityFields): string;
  recordNativeInit(
    nativeId: string,
    writer: RetainedEntry | undefined,
    init: NativeInitSelection,
    catalog?: import('@ai-pier/core').ReplyModels,
  ): void;
  runRetainedTurn(params: RetainedTurnParams): Promise<Receipt>;
  assertOpen(): void;
  isClosed(): boolean;
}

export function createStartWriters({
  options,
  history,
  tracker,
  quota,
  modelsFor,
  permissionModes,
  resolveProviderLaunch,
  retained,
  currentExecutable,
  continuationExtraArgs,
  buildWriterIdentity,
  recordNativeInit,
  runRetainedTurn,
  assertOpen,
  isClosed,
}: StartWriterDeps) {
  const { agent, mcp, providers, permissionMode } = options;
  const { holdSession, confirmInput, changed } = tracker;

  const create: NonNullable<Adapter['create']> = async (
    cwd,
    text,
    images = [],
    settings,
    creation,
  ) => {
    assertOpen();
    assertSupportedClaudeSettings(settings);
    await validatePermissionMode(permissionModes, settings?.permissionMode);
    const normalizedDisallowedTools = normalizeClaudeDisallowedTools(settings?.disallowedTools);
    const launchProvider = await resolveProviderLaunch(settings?.provider, settings?.model);
    let releaseTransferred = false;
    let hold: ReturnType<typeof holdSession> | undefined;
    let holdTransferred = false;
    let startWatcher: Awaited<ReturnType<typeof prepareStartWatcher>> | undefined;
    try {
      let validatedCatalog: import('@ai-pier/core').ReplyModels | undefined;
      if (!launchProvider.isProxy && (settings?.model || settings?.effort)) {
        validatedCatalog = await modelsFor(cwd);
        validateReplySettings(validatedCatalog, settings, !!images.length);
      }
      const effectiveSettings: ReplySettings | undefined = launchProvider.isProxy
        ? await resolveClaudeProxySettings(
            providers,
            launchProvider.providerId,
            launchProvider.defaultModel,
            settings,
          )
        : settings;
      assertOpen();
      const nativeId = randomUUID();
      if (options.quotaScope && !launchProvider.isProxy) await quota.account(cwd, nativeId);
      const mcpAccess = creation?.pierMcp;
      if (mcpAccess && !mcp)
        throw new PierError('pier_mcp_unavailable', '当前来源未配置 Pier MCP。', 409);
      const mcpServers = mcpAccess && mcp?.servers(mcpAccess);
      const launch = {
        onQuotaEvent: (raw: unknown, id: string) =>
          quota.ingest(raw, id, launchProvider.providerId),
        agent,
        executable: currentExecutable(),
        env: launchProvider.env,
        permissionMode,
        extraArgs: continuationExtraArgs(launchProvider.extraArgs),
        mcpServers,
        isClosed,
      };
      startWatcher = await prepareStartWatcher(launch, cwd);
      if (mcpAccess) mcp!.remember(nativeId, mcpAccess);
      await providers?.remember(
        nativeId,
        launchProvider.providerId,
        launchProvider.isProxy ? undefined : quota.sessionScope(nativeId),
      );
      const identityFields: WriterIdentityFields = {
        cwd,
        model: effectiveSettings?.model,
        effort: effectiveSettings?.effort,
        permissionMode: effectiveSettings?.permissionMode,
        disallowedTools: normalizedDisallowedTools,
        mcpAccess,
        providerFingerprint: launchProvider.fingerprint,
      };
      const releaseOnClose = launchProvider.release;
      let writer!: RetainedEntry;
      assertOpen();
      const process = openNativeContinuation(
        launch,
        { nativeId, cwd, title: '', updatedAt: new Date().toISOString() },
        effectiveSettings,
        async () => {
          if (retained.get(nativeId) === writer) {
            clearTimeout(writer.timeout);
            retained.delete(nativeId);
          }
          await releaseOnClose?.();
        },
        () => changed(nativeId),
        {
          mode: { kind: 'create' },
          startWatcher,
          onNativeInit: (init) => recordNativeInit(nativeId, writer, init, validatedCatalog),
        },
      );
      startWatcher = undefined;
      releaseTransferred = true;
      writer = { identity: buildWriterIdentity(identityFields), identityFields, process };
      retained.set(nativeId, writer);
      hold = holdSession(nativeId, creation?.requestId);
      holdTransferred = true;
      const receipt = await runRetainedTurn({
        writer,
        getSessionId: () => nativeId,
        hold,
        text,
        images,
        requestId: creation?.requestId,
        onStream: creation?.onStream && ((update) => creation.onStream!(nativeId, update)),
        confirm: (failed) =>
          confirmInput(nativeId, cwd, creation?.requestId, text, images.length, failed),
        effectiveSettings,
        providerId: launchProvider.providerId,
        isProxy: launchProvider.isProxy,
      });
      await providers?.remember(
        receipt.nativeId,
        launchProvider.providerId,
        launchProvider.isProxy ? undefined : quota.sessionScope(receipt.nativeId),
      );
      return receipt;
    } catch (error) {
      startWatcher?.close();
      if (!holdTransferred) hold?.release();
      if (!releaseTransferred) await launchProvider.release?.();
      throw error;
    }
  };

  const fork: NonNullable<Adapter['fork']> = async (nativeId, forkOptions) => {
    assertOpen();
    const sourceSession = await history.lookup(nativeId);
    const {
      text = '',
      images = [],
      settings,
      pierMcp,
      requestId = randomUUID(),
      onStream,
    } = forkOptions;
    if (!text.trim() && !images.length) {
      throw new PierError('fork_prompt_required', 'Claude Code Fork 会话时需要提供首条消息。', 400);
    }
    assertSupportedClaudeSettings(settings);
    await validatePermissionMode(permissionModes, settings?.permissionMode);
    const normalizedDisallowedTools = normalizeClaudeDisallowedTools(settings?.disallowedTools);
    const targetProvider = settings?.provider ?? providers?.assigned(nativeId) ?? nativeProviderId;
    const launchProvider = await resolveProviderLaunch(targetProvider, settings?.model);
    let releaseTransferred = false;
    let hold: ReturnType<typeof holdSession> | undefined;
    let holdTransferred = false;
    let startWatcher: Awaited<ReturnType<typeof prepareStartWatcher>> | undefined;
    try {
      let validatedCatalog: import('@ai-pier/core').ReplyModels | undefined;
      if (!launchProvider.isProxy && (settings?.model || settings?.effort)) {
        validatedCatalog = await modelsFor(sourceSession.cwd);
        validateReplySettings(validatedCatalog, settings, !!images.length);
      }
      const effectiveSettings: ReplySettings | undefined = launchProvider.isProxy
        ? await resolveClaudeProxySettings(
            providers,
            launchProvider.providerId,
            launchProvider.defaultModel,
            settings,
          )
        : settings;
      assertOpen();
      const inheritedMcp = pierMcp ?? mcp?.access(nativeId);
      if (inheritedMcp && !mcp)
        throw new PierError('pier_mcp_unavailable', '当前来源未配置 Pier MCP。', 409);
      const mcpServers = inheritedMcp ? mcp!.servers(inheritedMcp) : undefined;
      const candidateId = randomUUID();
      if (options.quotaScope && !launchProvider.isProxy)
        await quota.account(sourceSession.cwd, candidateId);
      const launch = {
        onQuotaEvent: (raw: unknown, id: string) =>
          quota.ingest(raw, id, launchProvider.providerId),
        agent,
        executable: currentExecutable(),
        env: launchProvider.env,
        permissionMode,
        extraArgs: continuationExtraArgs(launchProvider.extraArgs),
        mcpServers,
        isClosed,
      };
      startWatcher = await prepareStartWatcher(launch, sourceSession.cwd);
      assertOpen();
      hold = holdSession(candidateId, requestId);
      let boundId: string = candidateId;
      let writer!: RetainedEntry;
      const persistForkBindings = (actualId: string) => {
        if (actualId !== boundId) {
          const existingTarget = retained.get(actualId);
          if (existingTarget && existingTarget !== writer) {
            throw new PierError(
              'session_identity_conflict',
              'Fork 返回的会话标识与当前活跃会话冲突。',
              409,
            );
          }
          if (retained.get(boundId) === writer) {
            retained.delete(boundId);
            retained.set(actualId, writer);
          }
          boundId = actualId;
        }
        hold!.add(actualId);
        if (inheritedMcp) mcp!.remember(actualId, inheritedMcp);
        Promise.resolve(
          providers?.remember(
            actualId,
            launchProvider.providerId,
            launchProvider.isProxy ? undefined : quota.sessionScope(actualId),
          ),
        ).catch((error) => reportNativeError('provider-remember', error));
      };
      const identityFields: WriterIdentityFields = {
        cwd: sourceSession.cwd,
        model: effectiveSettings?.model,
        effort: effectiveSettings?.effort,
        permissionMode: effectiveSettings?.permissionMode,
        disallowedTools: normalizedDisallowedTools,
        mcpAccess: inheritedMcp,
        providerFingerprint: launchProvider.fingerprint,
      };
      const releaseOnClose = launchProvider.release;
      const process = openNativeContinuation(
        launch,
        { nativeId: candidateId, cwd: sourceSession.cwd, title: '', updatedAt: '' },
        effectiveSettings,
        async () => {
          if (retained.get(boundId) === writer) {
            clearTimeout(writer.timeout);
            retained.delete(boundId);
          }
          await releaseOnClose?.();
        },
        () => changed(boundId),
        {
          mode: { kind: 'fork', sourceNativeId: sourceSession.nativeId },
          startWatcher,
          onSessionId: persistForkBindings,
          onNativeInit: (init) => recordNativeInit(init.sessionId, writer, init, validatedCatalog),
        },
      );
      startWatcher = undefined;
      releaseTransferred = true;
      writer = { identity: buildWriterIdentity(identityFields), identityFields, process };
      retained.set(boundId, writer);
      holdTransferred = true;
      const receipt = await runRetainedTurn({
        writer,
        getSessionId: () => boundId,
        hold,
        text,
        images,
        requestId,
        onStream: onStream && ((update) => onStream(boundId, update)),
        confirm: (failed) =>
          confirmInput(boundId, sourceSession.cwd, requestId, text, images.length, failed),
        effectiveSettings,
        providerId: launchProvider.providerId,
        isProxy: launchProvider.isProxy,
        onAdmitted: (admitted) => persistForkBindings(admitted.nativeId),
      });
      persistForkBindings(receipt.nativeId);
      await providers?.remember(
        receipt.nativeId,
        launchProvider.providerId,
        launchProvider.isProxy ? undefined : quota.sessionScope(receipt.nativeId),
      );
      return receipt;
    } catch (error) {
      startWatcher?.close();
      if (!holdTransferred) hold?.release();
      if (!releaseTransferred) await launchProvider.release?.();
      throw error;
    }
  };

  return { create, fork };
}
