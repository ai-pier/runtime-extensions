import { z } from 'zod';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import {
  PierError,
  type Adapter,
  type NativeChange,
  type ForkAdapterOptions,
  type ReplyImage,
  type ReplySettings,
  type Receipt,
} from '@ai-pier/core';
import { publicPiId } from './locator.ts';
import { canonicalPiPath, resolvePiPaths } from './config.ts';
import { PiCatalog, type PiSessionRecord, type PiIssueReporter } from './catalog.ts';
import { activePiEntries } from './history.ts';
import { readPiSnapshot } from './jsonl.ts';
import { createPiReader } from './reader.ts';
import { observePiFiles } from './watch.ts';
import { connectPi, type PiRpc, type ConnectPiOptions } from './rpc.ts';
import { createPiFork } from './fork.ts';
import type { Owned } from './session.ts';
import { PiEvents } from './events.ts';
import { PiOwnership } from './ownership.ts';
import { piImages } from './images.ts';
import {
  assertSupportedPiSettings,
  configurePi,
  piModels,
  piSelectionFromState,
} from './models.ts';
import { findPiExecutable } from './cli.ts';
export { probePiCli, validatePiVersion, resolvePiLaunch, findPiExecutable } from './cli.ts';
export { resolvePiPaths } from './config.ts';
export type { PiRpc } from './rpc.ts';

export interface PiOptions {
  agentDir?: string;
  sessionDir?: string;
  stateDir: string;
  executable?: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  watchFiles?: boolean;
  reportIssue?: PiIssueReporter;
  turnTimeoutMs?: number;
  connect?: (options: ConnectPiOptions) => Promise<PiRpc>;
  /** Host authority must prove exclusive access before resuming a released writer. */
  authorizeResume?: (ref: { family: 'pi'; storage: string; nativeId: string }) => Promise<boolean>;
}
export interface PiAdapter extends Adapter {
  nativeSessionRef(nativeId: string): { family: 'pi'; storage: string; nativeId: string };
  forkAt(nativeId: string, entryId: string, options?: ForkAdapterOptions): Promise<Receipt>;
}
const stateSchema = z
  .object({
    sessionId: z.string().min(1).max(1024),
    sessionFile: z.string().min(1),
    isStreaming: z.boolean(),
    isCompacting: z.boolean(),
    pendingMessageCount: z.number().int().nonnegative(),
  })
  .passthrough();
const inputSchema = z.string().max(4 * 1024 * 1024);

export function createPiAdapter(options: PiOptions): PiAdapter {
  if (!options.stateDir)
    throw new PierError('pi_invalid_options', 'Pi requires a durable stateDir.', 400);
  const paths = resolvePiPaths(options);
  const catalog = new PiCatalog({ sessionDir: paths.sessionDir, stateDir: options.stateDir });
  const ownership = new PiOwnership(options.stateDir, paths.sessionDir);
  const managed = new Map<string, Owned>();
  const children = new Set<Owned>();
  const admissions = new Set<string>();
  const listeners = new Set<(hint: NativeChange) => void>();
  const watchers = new Set<() => Promise<void>>();
  const connector = options.connect ?? connectPi;
  const timeout = options.turnTimeoutMs ?? 10 * 60 * 1000;
  if (!Number.isSafeInteger(timeout) || timeout < 1)
    throw new PierError('pi_invalid_options', 'Invalid turn timeout.', 400);
  let closed = false;
  function ensureOpen() {
    if (closed) throw new PierError('pi_disconnected', 'Pi adapter is closed.', 503);
  }
  const report = (error: unknown) => {
    const issue =
      error instanceof PierError
        ? error
        : new PierError('pi_observer', error instanceof Error ? error.message : String(error), 500);
    if (options.reportIssue) options.reportIssue(issue);
    else throw issue;
  };
  const publish = (hint: NativeChange) => {
    for (const listener of listeners) {
      try {
        listener(hint);
      } catch (error) {
        report(error);
      }
    }
  };
  async function open(cwd: string, sessionFile?: string): Promise<Owned> {
    ensureOpen();
    const rpc = await connector({
      ...paths,
      executable: options.executable,
      env: options.env,
      cwd,
      sessionFile,
    });
    const owned: Owned = {
      rpc,
      events: new PiEvents(rpc, '', publish),
      registered: false,
      busy: false,
    };
    children.add(owned);
    if (closed) {
      await dispose(owned, false);
      ensureOpen();
    }
    return owned;
  }
  async function state(owned: Owned) {
    const parsed = stateSchema.safeParse(await owned.rpc.request('get_state'));
    if (!parsed.success)
      throw new PierError('pi_protocol', 'Invalid get_state session identity.', 502);
    const selection = piSelectionFromState(parsed.data);
    if (selection) owned.selection = selection;
    return parsed.data;
  }
  async function confirm(owned: Owned, expected?: { rawId: string; file: string; cwd: string }) {
    const current = await state(owned);
    const record = await catalog.register(current.sessionFile);
    expected ??= owned.candidate;
    if (
      record.rawId !== current.sessionId ||
      (expected &&
        (record.rawId !== expected.rawId ||
          record.file !== expected.file ||
          record.cwd !== expected.cwd))
    )
      throw new PierError(
        'pi_session_identity',
        'Pi state does not match the native header identity.',
        409,
      );
    owned.record = record;
    owned.events.nativeId = record.nativeId;
    return record;
  }
  async function dispose(owned: Owned, release: boolean) {
    try {
      await owned.rpc.close();
      if (release && owned.rpc.cleanlyClosed && owned.registered && owned.record)
        ownership.release(owned.record.nativeId);
    } finally {
      owned.events.dispose();
      children.delete(owned);
      if (owned.record && managed.get(owned.record.nativeId) === owned)
        managed.delete(owned.record.nativeId);
      if (managed.get(owned.events.nativeId) === owned) managed.delete(owned.events.nativeId);
    }
  }
  async function writable(nativeId: string): Promise<Owned> {
    ensureOpen();
    const record = await catalog.resolve(nativeId);
    const current = managed.get(nativeId);
    if (current) {
      if (current.events.disconnected)
        throw new PierError('pi_disconnected', 'Owned Pi writer exited without release.', 409);
      if (current.busy || current.events.turn)
        throw new PierError('session_in_use', 'Owned Pi turn is active.', 409);
      return current;
    }
    const ref = catalog.nativeSessionRef(nativeId);
    if (
      !ownership.canAcquire(nativeId) ||
      !options.authorizeResume ||
      !(await options.authorizeResume(ref))
    )
      throw new PierError(
        'session_in_use',
        'External Pi sessions are read-only; exclusive resume authority is required.',
        409,
      );
    ownership.acquire(nativeId, record.file);
    const owned = await open(record.cwd, record.file);
    // Failed/unknown startup deliberately leaves the durable reservation active.
    try {
      await confirm(owned, record);
      owned.registered = true;
      managed.set(nativeId, owned);
      return owned;
    } catch (error) {
      await dispose(owned, false);
      throw error;
    }
  }
  async function reopenOwned(
    current: Owned,
  ): Promise<{ owned: Owned; priorCleanlyClosed: boolean }> {
    const record = current.record;
    if (!record)
      throw new PierError('pi_disconnected', 'Cannot restart an unbound Pi session.', 409);
    await dispose(current, false);
    const priorCleanlyClosed = current.rpc.cleanlyClosed === true;
    const fresh = await open(record.cwd, record.file);
    try {
      await confirm(fresh, record);
      fresh.registered = true;
      managed.set(record.nativeId, fresh);
      return { owned: fresh, priorCleanlyClosed };
    } catch (error) {
      await dispose(fresh, priorCleanlyClosed);
      throw error;
    }
  }
  const NON_RESTARTABLE_PI_CODES = new Set([
    'invalid_request',
    'reply_settings_invalid',
    'reply_settings_unavailable',
    'reply_settings_mismatch',
    'image_input_unavailable',
  ]);
  async function prompt(
    initialOwned: Owned,
    text: string,
    images: readonly ReplyImage[] | undefined,
    settings: ReplySettings | undefined,
    onStream?: Parameters<PiEvents['begin']>[1],
  ): Promise<Receipt> {
    let owned = initialOwned;
    const input = inputSchema.safeParse(text);
    if (!input.success || (!text.trim() && !images?.length))
      throw new PierError('invalid_request', 'Pi requires bounded text or images.', 400);
    const nativeImages = piImages(images);
    if (owned.busy || owned.events.turn)
      throw new PierError('session_in_use', 'Owned Pi operation is active.', 409);
    owned.busy = true;
    let promptDispatched = false;
    let priorProcessesCleanlyClosed = true;
    try {
      let appliedSelection: ReplySettings | undefined;
      try {
        appliedSelection = await configurePi(owned.rpc, settings, nativeImages.length > 0);
      } catch (error) {
        if (error instanceof PierError && NON_RESTARTABLE_PI_CODES.has(error.code)) {
          throw error;
        }
        if (owned.record && (settings?.model || settings?.effort)) {
          owned.busy = false;
          const reopened = await reopenOwned(owned);
          priorProcessesCleanlyClosed &&= reopened.priorCleanlyClosed;
          owned = reopened.owned;
          owned.busy = true;
          appliedSelection = await configurePi(owned.rpc, settings, nativeImages.length > 0);
        } else {
          throw error;
        }
      }
      if (appliedSelection) owned.selection = appliedSelection;
      const current = await state(owned);
      if (current.isStreaming || current.isCompacting || current.pendingMessageCount)
        throw new PierError('session_in_use', 'Native Pi state is not idle and empty.', 409);
      const turn = await owned.events.begin(timeout, onStream);
      if (turn.terminal)
        throw turn.terminal.error ?? new PierError('pi_timeout', 'Turn admission expired.', 504);
      promptDispatched = true;
      const ack = await owned.rpc.request('prompt', {
        message: text,
        ...(nativeImages.length && { images: nativeImages }),
      });
      if (ack.disposition === 'handled') {
        if (turn.started)
          throw new PierError('pi_protocol', 'Handled prompt unexpectedly started a run.', 502);
        owned.events.reset();
        const record = await confirm(owned);
        return { nativeId: record.nativeId };
      }
      if (ack.disposition !== 'started')
        throw new PierError(
          'pi_protocol',
          'Pi queued or returned an invalid prompt disposition.',
          502,
        );
      await owned.events.bind(turn);
      owned.events.flushDialogs(turn);
      owned.busy = false;
      const settled = await turn.completion;
      if (settled.error) throw settled.error;
      const record = await confirm(owned);
      if (!owned.registered) {
        ownership.register(record.nativeId, record.file);
        owned.registered = true;
        managed.set(record.nativeId, owned);
      }
      const finalEntry = activePiEntries(await readPiSnapshot(record.file))
        .filter(
          (entry) =>
            entry.type === 'message' &&
            z
              .object({ role: z.literal('assistant') })
              .passthrough()
              .safeParse(entry.message).success,
        )
        .at(-1);
      owned.events.complete(turn, settled, finalEntry?.id);
      return {
        nativeId: record.nativeId,
        turnId: turn.id,
        ...(settled.status === 'failed' && { turnStatus: 'failed' }),
      };
    } catch (error) {
      if (
        promptDispatched ||
        !(error instanceof PierError && NON_RESTARTABLE_PI_CODES.has(error.code))
      ) {
        const canReleaseOnCleanExit = !promptDispatched && priorProcessesCleanlyClosed;
        await dispose(owned, canReleaseOnCleanExit);
      }
      throw error;
    } finally {
      owned.busy = false;
    }
  }
  const fork = createPiFork({
    admissions,
    writable,
    state,
    confirm,
    open,
    dispose,
    prompt,
    managed,
    ownership,
  });
  const adapter: PiAdapter = {
    agent: 'pi',
    supportsImageInput: true,
    nativeSessionRef: (nativeId) => catalog.nativeSessionRef(nativeId),
    async list(reportIssue) {
      ensureOpen();
      const [sessions, executable] = await Promise.all([
        catalog.list(reportIssue),
        findPiExecutable({ executable: options.executable, env: options.env }),
      ]);
      if (!executable) {
        reportIssue?.(
          new PierError(
            'cli_not_installed',
            '未检测到本机 Pi CLI，安装后即可使用（或检查 PATH）。',
            503,
            'warning',
          ),
        );
      }
      return sessions;
    },
    async locate(nativeId) {
      ensureOpen();
      const record = await catalog.resolve(nativeId);
      return { nativeId, cwd: record.cwd };
    },
    async lookup(nativeId) {
      ensureOpen();
      return catalog.resolve(nativeId);
    },
    ...createPiReader({ catalog, sessionDir: paths.sessionDir, ensureOpen, managed }),
    async createModels(cwd) {
      ensureOpen();
      const rpc = await connector({
        ...paths,
        cwd,
        executable: options.executable,
        env: options.env,
        ephemeral: true,
      });
      try {
        return (await piModels(rpc)).catalog;
      } finally {
        await rpc.close();
      }
    },
    async replyModels(nativeId) {
      const owned = managed.get(nativeId);
      if (!owned)
        throw new PierError(
          'session_in_use',
          'Native models require an owned RPC connection.',
          409,
        );
      const current = await owned.rpc.request('get_state');
      const selection = piSelectionFromState(current);
      if (selection) owned.selection = selection;
      return (await piModels(owned.rpc, current)).catalog;
    },
    sessionProvider: () => 'native',
    permissionModes: async () => [],
    async create(cwd, text, images, settings, context) {
      assertSupportedPiSettings(settings);
      if (!isAbsolute(cwd)) throw new PierError('invalid_request', 'Pi cwd must be absolute.', 400);
      cwd = await realpath(cwd);
      const owned = await open(cwd);
      try {
        const result = await owned.rpc.request('new_session');
        if (result.cancelled !== false)
          throw new PierError(
            'pi_create_cancelled',
            'Native new_session was cancelled or invalid.',
            409,
          );
        const current = await state(owned);
        const file = canonicalPiPath(current.sessionFile);
        const scope = relative(paths.sessionDir, file);
        if (!scope || scope === '..' || scope.startsWith('..' + sep) || isAbsolute(scope))
          throw new PierError(
            'pi_session_identity',
            'New session file escapes selected storage.',
            409,
          );
        const publicId = publicPiId(current.sessionId);
        if (
          (await catalog.list()).some(
            (record) => record.rawId === current.sessionId || record.file === file,
          )
        )
          throw new PierError(
            'pi_session_conflict',
            'New session collides with an existing native session.',
            409,
          );
        ownership.register(publicId, file);
        owned.registered = true;
        owned.candidate = { rawId: current.sessionId, file, cwd };
        owned.events.nativeId = publicId;
        managed.set(publicId, owned);
        const receipt = await prompt(
          owned,
          text,
          images,
          settings,
          context?.onStream && ((update) => context.onStream!(owned.events.nativeId, update)),
        );
        if (owned.record?.cwd !== cwd)
          throw new PierError(
            'pi_session_identity',
            'Created session cwd differs from requested cwd.',
            409,
          );
        return receipt;
      } catch (error) {
        if (children.has(owned)) await dispose(owned, false);
        throw error;
      }
    },
    async send(nativeId, text, images, settings, context) {
      assertSupportedPiSettings(settings);
      if (context?.delivery)
        throw new PierError(
          'pi_delivery_unsupported',
          'Pi MVP does not support queued or steering delivery.',
          400,
        );
      if (admissions.has(nativeId))
        throw new PierError('session_in_use', 'Owned Pi admission is in progress.', 409);
      admissions.add(nativeId);
      try {
        return await prompt(await writable(nativeId), text, images, settings, context?.onStream);
      } finally {
        admissions.delete(nativeId);
      }
    },
    async interrupt(nativeId, turnId) {
      ensureOpen();
      const owned = managed.get(nativeId);
      const turn = owned?.events.turn;
      if (!owned || !turn || turn.id !== turnId || turn.terminal || owned.events.disconnected)
        throw new PierError('turn_not_active', 'The exact owned Pi turn is no longer active.', 409);
      await owned.rpc.request('abort');
      const result = await turn.completion;
      if (result.error) throw result.error;
    },
    async answerQuestion(nativeId, response) {
      ensureOpen();
      const owned = managed.get(nativeId);
      const turn = owned?.events.turn;
      if (!owned || !turn?.id || turn.terminal)
        throw new PierError('question_stale', 'No owned Pi dialog turn.', 409);
      await owned.events.questions.answer(response, turn.id);
    },
    fork: (nativeId, forkOptions) => fork(nativeId, undefined, forkOptions),
    forkAt: (nativeId, entryId, forkOptions = {}) => fork(nativeId, entryId, forkOptions),
    async observe(listener) {
      ensureOpen();
      listeners.add(listener);
      const stop =
        options.watchFiles === false
          ? async () => {}
          : await observePiFiles(catalog, publish, report);
      watchers.add(stop);
      return () => {
        listeners.delete(listener);
        watchers.delete(stop);
        void stop().catch(report);
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      const errors: unknown[] = [];
      for (const stop of watchers) {
        try {
          await stop();
        } catch (error) {
          errors.push(error);
        }
      }
      watchers.clear();
      for (const owned of [...children]) {
        const release = !owned.events.disconnected && !owned.events.turn && !owned.busy;
        try {
          await dispose(owned, release);
        } catch (error) {
          errors.push(error);
        }
      }
      listeners.clear();
      catalog.close();
      ownership.close();
      if (errors.length) throw new AggregateError(errors, 'Pi owned process cleanup failed.');
    },
  };
  return adapter;
}
