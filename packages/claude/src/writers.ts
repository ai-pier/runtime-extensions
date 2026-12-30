import {
  agentName,
  nativeProviderId,
  PierError,
  validateReplySettings,
  type Adapter,
  type NativeSession,
  type ReplySettings,
  type Receipt,
} from '@ai-pier/core';
import type { LRUCache } from 'lru-cache';
import { readRegistration, sessionAccess, type Inventory } from './activity.ts';
import { openNativeContinuation, resumeClaude } from './native.ts';
import {
  assertSupportedClaudeSettings,
  catalogWithFallbackCurrentModel,
  normalizeClaudeDisallowedTools,
  reportNativeError,
  resolveConfirmedClaudeSelection,
  type NativeInitSelection,
} from './native-process.ts';
import { turnChanged } from './continuation.ts';
import {
  buildWriterIdentity,
  createStartWriters,
  type RetainedEntry,
  type RetainedTurnParams,
  type WriterIdentityFields,
} from './writer-start.ts';
import type { CompatibleOptions } from './index.ts';
import type { createProfileReader } from './profile-reader.ts';
import type { trackTurns } from './turn-tracker.ts';
import type { createClaudeQuotaEvents } from './quota-events.ts';
import type { createReplyModelReader } from './reply-models.ts';
import { validatePermissionMode, type createPermissionReader } from './permissions.ts';
import { resolveClaudeProxySettings, type providerResolver } from './provider.ts';

interface Dependencies {
  options: CompatibleOptions;
  profile: string;
  history: ReturnType<typeof createProfileReader>;
  tracker: ReturnType<typeof trackTurns>;
  quota: ReturnType<typeof createClaudeQuotaEvents>;
  modelsFor: ReturnType<typeof createReplyModelReader>;
  permissionModes: ReturnType<typeof createPermissionReader>;
  rememberedPermissions: LRUCache<string, string>;
  rememberedSettings: LRUCache<string, { model?: string; effort?: string }>;
  resolveProviderLaunch: ReturnType<typeof providerResolver>;
  assertOpen(): void;
  isClosed(): boolean;
}

export function createWriters({
  options,
  profile,
  history,
  tracker,
  quota,
  modelsFor,
  permissionModes,
  rememberedPermissions,
  rememberedSettings,
  resolveProviderLaunch,
  assertOpen,
  isClosed,
}: Dependencies) {
  const {
    agent,
    executable,
    mcp,
    providers,
    permissionMode,
    extraArgs,
    inventory: readInventory,
  } = options;
  const currentExecutable = () => options.resolveExecutable?.().executable ?? executable;
  const { inFlight, holdSession, confirmInput, changed } = tracker;
  const retained = new Map<string, RetainedEntry>();

  function continuationExtraArgs(providerExtraArgs: readonly string[]) {
    const baseExtraArgs = [...(extraArgs ?? []), ...providerExtraArgs];
    return options.allowBypassEscalationFlag &&
      permissionModes.supportsAllowBypass() &&
      !baseExtraArgs.includes('--allow-dangerously-skip-permissions')
      ? [...baseExtraArgs, '--allow-dangerously-skip-permissions']
      : baseExtraArgs;
  }

  async function accessFor(inventory: Inventory, session: NativeSession) {
    if (inFlight.has(session.nativeId) && !activeTurn(session.nativeId)) {
      return {
        mode: 'read-only' as const,
        reasonCode: 'session_in_use' as const,
        reason: '会话正在执行，请等待当前轮次结束。',
      };
    }
    const access = await sessionAccess(inventory, session, retained.get(session.nativeId)?.process);
    if (access.mode === 'reply' && options.checkWritable) {
      const reason = await options.checkWritable();
      if (reason) return { mode: 'read-only' as const, reason };
    }
    return access;
  }

  function activeTurn(nativeId: string) {
    return retained.get(nativeId)?.process.activeTurnId;
  }

  function activeSettings(nativeId: string): ReplySettings | undefined {
    const entry = retained.get(nativeId);
    if (!entry) return undefined;
    const source = entry.confirmedSelection ?? entry.identityFields;
    if (!source.model && !source.effort && !source.permissionMode) return undefined;
    return {
      ...(source.model && { model: source.model }),
      ...(source.effort && { effort: source.effort }),
      ...(source.permissionMode && { permissionMode: source.permissionMode }),
    };
  }

  function syncRememberedSelection(
    nativeId: string,
    selection: Pick<ReplySettings, 'model' | 'effort' | 'permissionMode'> | undefined,
  ) {
    if (selection?.permissionMode) rememberedPermissions.set(nativeId, selection.permissionMode);
    if (selection?.model || selection?.effort) {
      rememberedSettings.set(nativeId, {
        ...(selection.model && { model: selection.model }),
        ...(selection.effort && { effort: selection.effort }),
      });
    }
  }

  function recordNativeInit(
    nativeId: string,
    writer: RetainedEntry | undefined,
    init: NativeInitSelection,
    catalog?: import('@ai-pier/core').ReplyModels,
  ) {
    const confirmed = resolveConfirmedClaudeSelection(writer?.identityFields, init, catalog);
    if (writer) writer.confirmedSelection = confirmed;
    syncRememberedSelection(nativeId, confirmed);
  }

  async function recycleIdleRetained(nativeId: string, entry: RetainedEntry) {
    clearTimeout(entry.timeout);
    entry.timeout = undefined;
    await entry.process.close();
    await entry.finished?.catch((error: unknown) => reportNativeError('recycle-drain', error));
    if (retained.get(nativeId) === entry) retained.delete(nativeId);
  }

  async function target(nativeId: string, turnId: string) {
    assertOpen();
    const entry = retained.get(nativeId);
    if (!entry || !turnId || entry.process.activeTurnId !== turnId) throw turnChanged();
    // Steer/interrupt fast path: the live retained process already owns cwd and in-memory
    // duplicate-request tracking, avoiding worker RPC and full-file token scans while
    // preserving external-writer inventory and cwd checks.
    const session: NativeSession = {
      nativeId,
      cwd: entry.identityFields.cwd,
      title: '',
      updatedAt: '',
    };
    const access = await accessFor(await readInventory(), session);
    assertOpen();
    if (retained.get(nativeId) !== entry || entry.process.activeTurnId !== turnId)
      throw turnChanged();
    if (access.mode === 'read-only') throw new PierError('read_only', access.reason, 409);
    return { entry, session };
  }

  async function interrupt(nativeId: string, turnId: string) {
    const { entry } = await target(nativeId, turnId);
    await entry.process.interrupt(turnId);
    if (!entry.process.running) await entry.finished;
  }

  async function setPermissionMode(nativeId: string, mode: string) {
    assertOpen();
    const session = await history.lookup(nativeId);
    await validatePermissionMode(permissionModes, mode);
    const entry = retained.get(nativeId);
    const inventory = await readInventory();
    if (entry) {
      const access = await sessionAccess(inventory, session, entry.process);
      assertOpen();
      if (retained.get(nativeId) !== entry) throw turnChanged();
      if (access.mode === 'read-only') throw new PierError('read_only', access.reason, 409);
      const applied = await entry.process.setPermissionMode(mode);
      entry.identityFields = { ...entry.identityFields, permissionMode: applied };
      entry.identity = buildWriterIdentity(entry.identityFields);
      entry.confirmedSelection = { ...entry.confirmedSelection, permissionMode: applied };
      rememberedPermissions.set(nativeId, applied);
      changed(nativeId);
      return { permissionMode: applied };
    }
    const access = await accessFor(inventory, session);
    assertOpen();
    if (access.mode === 'read-only') {
      if (inFlight.has(nativeId)) {
        throw new PierError(
          'permission_mode_unavailable',
          `${agentName(agent)} 当前轮次无常驻控制通道，无法中途切换权限模式；请等待本轮结束后再切换。`,
          409,
        );
      }
      throw new PierError('read_only', access.reason, 409);
    }
    rememberedPermissions.set(nativeId, mode);
    changed(nativeId);
    return { permissionMode: mode };
  }

  /**
   * Shared execution lifecycle for retained continuation turns (create, fork, and
   * stream-json send): resolves as soon as the turn is admitted, keeps session
   * ownership held until the native run drains, retains healthy idle writers up
   * to the bounded LRU cap, and cleans up deterministically on error or close.
   */
  function runRetainedTurn(params: RetainedTurnParams): Promise<Receipt> {
    const {
      writer,
      getSessionId,
      text,
      images,
      requestId,
      onStream,
      confirm,
      effectiveSettings,
      providerId,
      isProxy,
      onAdmitted,
    } = params;
    let hold = params.hold;
    clearTimeout(writer.timeout);
    writer.timeout = undefined;
    return new Promise<Receipt>((resolve, reject) => {
      let settled = false;
      const admit = (receipt: Receipt) => {
        if (settled) return;
        settled = true;
        const id = receipt.nativeId || getSessionId();
        const selection = writer.confirmedSelection ?? writer.identityFields;
        syncRememberedSelection(id, {
          model: selection.model ?? effectiveSettings?.model,
          effort: selection.effort ?? effectiveSettings?.effort,
          permissionMode: selection.permissionMode ?? effectiveSettings?.permissionMode,
        });
        onAdmitted?.(receipt);
        resolve(receipt);
      };
      const run = async () => {
        const receipt = await writer.process.send(
          text,
          images,
          requestId,
          onStream,
          confirm,
          (rolloverReceipt, nextId) => {
            hold.release();
            hold = holdSession(getSessionId(), nextId);
            admit(rolloverReceipt);
          },
          admit,
        );
        try {
          const boundId = receipt.nativeId || getSessionId();
          const observedScope = quota.sessionScope(boundId);
          if (!isProxy && observedScope)
            await providers?.remember(boundId, providerId, observedScope);
          const selection = writer.confirmedSelection ?? writer.identityFields;
          syncRememberedSelection(boundId, {
            model: selection.model ?? effectiveSettings?.model,
            effort: selection.effort ?? effectiveSettings?.effort,
            permissionMode: selection.permissionMode ?? effectiveSettings?.permissionMode,
          });
          if (!writer.process.ready) {
            await writer.process.close();
            return receipt;
          }
          const owner = writer.process;
          const registration = owner.pid ? await readRegistration(profile, owner.pid) : undefined;
          // A result proves this turn ran. Only the native process registry can
          // prove this writer can be kept for a later turn on the original ID.
          if (
            registration?.sessionId !== boundId ||
            !owner.ready ||
            retained.get(boundId) !== writer
          ) {
            await owner.close();
            return receipt;
          }
          writer.timeout = setTimeout(() => void owner.close(), 30_000);
          writer.timeout.unref();
          // Keep the most recently used idle writers. Active turns never
          // consume this budget or get evicted by another session.
          retained.delete(boundId);
          retained.set(boundId, writer);
          const idle = [...retained.values()].filter((item) => item.process.ready);
          if (idle.length > 4) void idle[0].process.close();
          return receipt;
        } catch (error) {
          await writer.process.close();
          throw error;
        }
      };
      writer.finished = run()
        .finally(() => {
          hold.release();
          changed(getSessionId());
        })
        .then(
          (receipt) => admit(receipt),
          (error) => {
            if (settled) reportNativeError('continuation-drain', error);
            else {
              settled = true;
              reject(error);
            }
          },
        );
    });
  }

  const { create, fork } = createStartWriters({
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
  });

  const send: Adapter['send'] = async (nativeId, text, images, settings, context) => {
    if (context?.delivery) {
      if (context.delivery.mode !== 'steer')
        throw new PierError('queue_unavailable', '原生客户端不支持排到下一轮。', 409);
      const turnId = context.delivery.turnId?.trim();
      if (!turnId) throw new PierError('turn_changed', '当前轮次已结束，请重新发送。', 409);
      if (settings)
        throw new PierError('reply_settings_unavailable', '引导当前轮次时不能修改设置。', 409);
      const { entry, session } = await target(nativeId, turnId);
      return entry.process.steer(
        turnId,
        text,
        images ?? [],
        context.requestId,
        (failed) =>
          confirmInput(nativeId, session.cwd, context.requestId, text, images?.length ?? 0, failed),
        context.onStream,
      );
    }
    assertOpen();
    function checkIdle() {
      if (inFlight.has(nativeId))
        throw new PierError('send_in_progress', '原会话当前无法接收下一轮。', 409);
    }
    checkIdle();
    const session = await history.lookup(nativeId, context?.requestId);
    const assignedProvider = providers?.assigned(nativeId) ?? nativeProviderId;
    if (settings?.provider && settings.provider !== assignedProvider) {
      throw new PierError(
        'fork_required',
        '切换已有会话的模型通道需要 Fork 为新会话，请确认后执行 Fork。',
        409,
      );
    }
    assertSupportedClaudeSettings(settings);
    await validatePermissionMode(permissionModes, settings?.permissionMode);
    const normalizedDisallowedTools = normalizeClaudeDisallowedTools(settings?.disallowedTools);
    const priorFields = retained.get(nativeId)?.identityFields;
    const priorSelection = rememberedSettings.get(nativeId);
    let priorModel = priorFields?.model ?? priorSelection?.model;
    if (!priorModel && !settings?.model) {
      priorModel = (await history.read(nativeId, 1).catch(() => undefined))?.lastReplyModel;
    }
    const priorEffort = priorFields?.effort ?? priorSelection?.effort;
    const inheritedModel = settings?.model ?? priorModel;
    const launchProvider = await resolveProviderLaunch(assignedProvider, inheritedModel);
    let releaseTransferred = false;
    try {
      if (options.quotaScope && !launchProvider.isProxy) await quota.account(session.cwd, nativeId);
      const modelChanged = Boolean(settings?.model && settings.model !== priorModel);
      const inheritedEffort = settings?.effort ?? (!modelChanged ? priorEffort : undefined);
      let validatedCatalog: import('@ai-pier/core').ReplyModels | undefined;
      if (!launchProvider.isProxy && (settings?.model || settings?.effort)) {
        validatedCatalog = await modelsFor(session.cwd);
        validateReplySettings(
          catalogWithFallbackCurrentModel(validatedCatalog, settings.model, priorModel),
          { ...settings, ...(inheritedModel && !settings.model && { model: inheritedModel }) },
          !!images?.length,
        );
      }
      const effectivePermission = settings?.permissionMode ?? rememberedPermissions.get(nativeId);
      const baseSettings: ReplySettings | undefined =
        settings || effectivePermission || inheritedModel || inheritedEffort
          ? {
              ...settings,
              ...(inheritedModel && { model: inheritedModel }),
              ...(inheritedEffort && { effort: inheritedEffort }),
              ...(effectivePermission && { permissionMode: effectivePermission }),
            }
          : undefined;
      const effectiveSettings: ReplySettings | undefined = launchProvider.isProxy
        ? await resolveClaudeProxySettings(
            providers,
            launchProvider.providerId,
            launchProvider.defaultModel,
            baseSettings,
          )
        : baseSettings;
      // Ownership can change while discovering models. Check it once, at the
      // point just before launching the original session.
      const access = await accessFor(await readInventory(), session);
      assertOpen();
      checkIdle();
      if (access.mode === 'read-only') throw new PierError('read_only', access.reason, 409);
      const mcpAccess = mcp?.access(nativeId);
      const baseExtraArgs = [...(extraArgs ?? []), ...launchProvider.extraArgs];
      const launch = {
        onQuotaEvent: (raw: unknown, id: string) =>
          quota.ingest(raw, id, launchProvider.providerId),
        agent,
        executable: currentExecutable(),
        env: launchProvider.env,
        permissionMode,
        extraArgs: baseExtraArgs,
        mcpServers: mcpAccess && mcp!.servers(mcpAccess),
      };
      const confirm = (failed?: boolean, previous?: Set<string>) =>
        confirmInput(
          nativeId,
          session.cwd,
          context?.requestId,
          text,
          images?.length ?? 0,
          failed,
          previous,
        );
      if (context?.requestId) {
        const identityFields: WriterIdentityFields = {
          cwd: session.cwd,
          model: effectiveSettings?.model,
          effort: effectiveSettings?.effort,
          permissionMode: effectiveSettings?.permissionMode,
          disallowedTools: normalizedDisallowedTools,
          mcpAccess,
          providerFingerprint: launchProvider.fingerprint,
        };
        const identity = buildWriterIdentity(identityFields);
        let entry = retained.get(nativeId);
        if (entry && entry.process.running) {
          throw new PierError('send_in_progress', '原会话当前无法接收下一轮。', 409);
        }
        if (entry && (!entry.process.ready || entry.identity !== identity)) {
          await recycleIdleRetained(nativeId, entry);
          const fresh = await accessFor(await readInventory(), session);
          assertOpen();
          checkIdle();
          if (fresh.mode === 'read-only') throw new PierError('read_only', fresh.reason, 409);
          entry = undefined;
        }
        if (!entry) {
          const releaseOnClose = launchProvider.release;
          let created!: RetainedEntry;
          const process = openNativeContinuation(
            { ...launch, extraArgs: continuationExtraArgs(launchProvider.extraArgs) },
            session,
            effectiveSettings,
            async () => {
              if (retained.get(nativeId) === created) {
                clearTimeout(created.timeout);
                retained.delete(nativeId);
              }
              await releaseOnClose?.();
            },
            () => changed(nativeId),
            {
              onNativeInit: (init) => recordNativeInit(nativeId, created, init, validatedCatalog),
            },
          );
          releaseTransferred = true;
          created = { identity, identityFields, process };
          entry = created;
          retained.set(nativeId, entry);
        }
        if (!releaseTransferred) {
          releaseTransferred = true;
          await launchProvider.release?.();
          assertOpen();
          checkIdle();
          if (retained.get(nativeId) !== entry) throw turnChanged();
        }
        return runRetainedTurn({
          writer: entry,
          getSessionId: () => nativeId,
          hold: holdSession(nativeId, context.requestId),
          text,
          images: images ?? [],
          requestId: context.requestId,
          onStream: context.onStream,
          confirm: (failed) => confirm(failed),
          effectiveSettings,
          providerId: launchProvider.providerId,
          isProxy: launchProvider.isProxy,
        });
      }
      const existingRetained = retained.get(nativeId);
      if (existingRetained) {
        if (existingRetained.process.running) {
          throw new PierError('send_in_progress', '原会话仍由当前发送进程持有。', 409);
        }
        await recycleIdleRetained(nativeId, existingRetained);
        const fresh = await accessFor(await readInventory(), session);
        assertOpen();
        checkIdle();
        if (fresh.mode === 'read-only') throw new PierError('read_only', fresh.reason, 409);
      }
      const hold = holdSession(nativeId);
      try {
        // Without a client UUID only a single new prompt can identify this submission.
        const previous = new Set((await history.read(nativeId)).turns.map(({ id }) => id));
        let resumeInit: NativeInitSelection | undefined;
        const receipt = await resumeClaude(
          { ...launch, onNativeInit: (init) => (resumeInit = init) },
          session,
          text,
          images,
          effectiveSettings,
          false,
          undefined,
          context?.requestId,
          context?.onStream,
          (failed) => confirm(failed, previous),
        );
        const observedScope = quota.sessionScope(nativeId);
        if (!launchProvider.isProxy && observedScope)
          await providers?.remember(nativeId, launchProvider.providerId, observedScope);
        const confirmed = resolveConfirmedClaudeSelection(
          effectiveSettings,
          resumeInit,
          validatedCatalog,
        );
        syncRememberedSelection(nativeId, confirmed);
        return receipt;
      } finally {
        hold.release();
      }
    } finally {
      if (!releaseTransferred) await launchProvider.release?.();
    }
  };

  async function close() {
    await Promise.all(
      [...retained.values()].map(async ({ process, finished }) => {
        await process.close();
        await finished;
      }),
    );
  }

  function ownsIdle(nativeId: string, inventory: Inventory) {
    const writer = retained.get(nativeId)?.process;
    if (!writer?.ready || !writer.pid || !('sessions' in inventory)) return false;
    const registrations = inventory.sessions.get(nativeId);
    return registrations?.length === 1 && registrations[0].pid === writer.pid;
  }

  function hasRetained(nativeId: string): boolean {
    return retained.has(nativeId);
  }

  return {
    create,
    fork,
    send,
    interrupt,
    setPermissionMode,
    accessFor,
    activeTurn,
    activeSettings,
    ownsIdle,
    hasRetained,
    close,
  };
}
