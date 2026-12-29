import {
  PierError,
  nativeIdPattern,
  validateQuestionResponse,
  type Activity,
  type Adapter,
  type NativeChange,
  type NativeDetail,
  type ReplyImage,
  type ReplySettings,
} from '@ai-pier/core';
import { createZCodeStore } from './catalog.ts';
import { detectZCodeExecutable, findZCodeExecutable } from './cli.ts';
import { resolveZCodeConfig, type ZCodeOptions } from './config.ts';
import { createZCodeCommands, type ZCodeCommands } from './conversation.ts';
import { projectApprovals, projectQuestion } from './interactions.ts';
import type { ConversationSnapshot } from './protocol.ts';
import { connectZCode } from './transport.ts';
import { observeZCodeStore } from './watch.ts';

export type { ZCodeOptions } from './config.ts';
export { detectZCodeExecutable, parseZCodeVersion, validateZCodeIdentity } from './cli.ts';
export interface ZCodeNativeSessionRef {
  family: 'zcode';
  /** Canonical directory of the selected SQLite database. */
  storage: string;
  nativeId: string;
}
export interface ZCodeAdapter extends Adapter {
  nativeSessionRef(nativeId: string): ZCodeNativeSessionRef;
}
const unsupportedZCodeSettingKeys = [
  'model',
  'effort',
  'serviceTier',
  'permissionMode',
  'disallowedTools',
] as const;

function validateInput(images?: readonly ReplyImage[], settings?: ReplySettings): void {
  if (images?.length)
    throw new PierError('image_input_unavailable', 'ZCode image upload is not supported yet.', 400);
  if (!settings) return;
  const raw = settings as Record<string, unknown>;
  const hasUnsupportedField = unsupportedZCodeSettingKeys.some(
    (key) => Object.hasOwn(settings, key) && raw[key] !== undefined,
  );
  const hasUnsupportedProvider =
    Object.hasOwn(settings, 'provider') && raw.provider !== undefined && raw.provider !== 'native';
  if (hasUnsupportedField || hasUnsupportedProvider)
    throw new PierError('reply_settings_unavailable', 'Manage native settings in ZCode.', 409);
}
function stateActivity(state?: ConversationSnapshot): Activity | undefined {
  if (!state) return;
  if (state.pendingInteractions.some((interaction) => interaction.kind === 'permission'))
    return { state: 'waiting-approval' };
  if (state.pendingInteractions.length) return { state: 'waiting-input' };
  switch (state.control.phase) {
    case 'running':
    case 'prewarming':
      return { state: 'running' };
    case 'error':
      return { state: 'failed' };
    case 'completedInterrupted':
      return { state: 'interrupted' };
    default:
      return { state: 'idle' };
  }
}

/** No mirrored transcript, implicit initialization, write retries or alternate CLI owners. */
export function createZCodeAdapter(options: ZCodeOptions = {}): ZCodeAdapter {
  const { env = {}, ...input } = options;
  const config = resolveZCodeConfig(input, env);
  const store = createZCodeStore(config.dbPath);
  const listeners = new Set<(change: NativeChange) => void>();
  const fileStops = new Set<() => void>();
  let closed = false;
  let commands: ZCodeCommands | undefined;
  let opening: Promise<ZCodeCommands> | undefined;
  const detection = detectZCodeExecutable({ executable: config.executable, env }).then(
    (value) => ({ value }),
    (error: unknown) => ({
      error:
        error instanceof PierError
          ? error
          : new PierError('executable_unavailable', 'ZCode executable probe failed.', 503),
    }),
  );
  function assertOpen(): void {
    if (closed) throw new PierError('zcode_disconnected', 'ZCode adapter is closed.', 503);
  }
  function publish(change: NativeChange): void {
    if (!closed) for (const listener of listeners) listener(change);
  }
  async function writer(cwd?: string): Promise<ZCodeCommands> {
    assertOpen();
    if (!opening) {
      opening = (async () => {
        const result = await detection;
        if (!('value' in result)) throw result.error;
        assertOpen();
        const client = await connectZCode({
          executable: result.value.executable,
          cwd,
          // Official local storage selectors, not business settings, flags or credentials.
          env: {
            ...env,
            ZCODE_SESSION_DB_PATH: config.dbPath,
            ZCODE_SESSION_DB: config.dbPath,
          },
        });
        if (closed) {
          await client.close();
          throw new PierError('zcode_disconnected', 'ZCode adapter closed during launch.', 503);
        }
        commands = createZCodeCommands(client);
        commands.observe(publish);
        return commands;
      })();
    }
    return opening;
  }
  async function detail(
    nativeId: string,
    options?: Parameters<Adapter['read']>[1],
  ): Promise<NativeDetail> {
    assertOpen();
    const { session, page, lastReplyModel } = store.readDetail(nativeId, options);
    const state = commands?.current(nativeId);
    const availability = await detection;
    const canWrite = 'value' in availability;
    const activity =
      stateActivity(state) ??
      ({ state: page.turns?.at(-1)?.status === 'failed' ? 'failed' : 'unknown' } as const);
    const active = state?.rows.window.findLast(
      (row) => row.kind === 'turnHeader' && row.state === 'running',
    );
    return {
      ...page,
      ...(state &&
        page.turns && {
          turns: page.turns.map((turn) => {
            const row = state.rows.window.find(
              (item) => item.kind === 'turnHeader' && item.turnId === turn.id,
            );
            const status =
              row?.state === 'completedSuccess'
                ? 'completed'
                : row?.state === 'completedInterrupted'
                  ? 'interrupted'
                  : row?.state === 'failed'
                    ? 'failed'
                    : row?.state === 'running'
                      ? 'running'
                      : undefined;
            return status
              ? {
                  ...turn,
                  status,
                  ...(row?.endedAt !== undefined && {
                    completedAt: new Date(row.endedAt).toISOString(),
                  }),
                }
              : turn;
          }),
        }),
      session: { ...session, activity },
      provider: 'native',
      ...(lastReplyModel && { lastReplyModel }),
      canFork: canWrite,
      forkRequiresPrompt: false,
      resumesOnSend: canWrite,
      access: canWrite
        ? { mode: 'reply' }
        : { mode: 'read-only', reason: availability.error.message },
      ...(active?.turnId && state?.control.canStop && { interruptibleTurnId: active.turnId }),
      ...(state && {
        pendingQuestions: state.pendingInteractions
          .map((interaction) => projectQuestion(interaction, state))
          .filter((question) => question !== undefined),
      }),
    };
  }
  return {
    agent: 'zcode',
    supportsImageInput: false,
    forkRequiresPrompt: false,
    sessionProvider: () => 'native',
    nativeSessionRef(nativeId) {
      if (!nativeIdPattern.test(nativeId))
        throw new PierError('invalid_native_id', 'Invalid ZCode native session identifier.', 400);
      return { family: 'zcode', storage: config.canonicalStorageRoot, nativeId };
    },
    async list(reportIssue?: (error: PierError) => void) {
      assertOpen();
      const sessions = store.list();
      const executable = await findZCodeExecutable({ executable: config.executable, env });
      if (!executable) {
        reportIssue?.(
          new PierError(
            'cli_not_installed',
            '未检测到本机 ZCode CLI，安装后即可使用（或检查 PATH）。',
            503,
            'warning',
          ),
        );
      }
      return sessions;
    },
    async locate(nativeId) {
      assertOpen();
      const { cwd } = store.lookup(nativeId);
      return { nativeId, cwd };
    },
    async lookup(nativeId) {
      assertOpen();
      return store.lookup(nativeId);
    },
    read: detail,
    async readHistory(nativeId, request) {
      assertOpen();
      return store.readHistory(nativeId, request);
    },
    async readToolBody(nativeId, ref) {
      assertOpen();
      return store.readToolBody(nativeId, ref);
    },
    async create(cwd, text, images, settings, context) {
      validateInput(images, settings);
      return (await writer(cwd)).create(cwd, text, context?.requestId);
    },
    async send(nativeId, text, images, settings, context) {
      validateInput(images, settings);
      const { cwd } = store.lookup(nativeId);
      if (context?.delivery)
        throw new PierError(
          'turn_delivery_unavailable',
          'ZCode turn delivery is not exposed.',
          409,
        );
      return (await writer(cwd)).send(nativeId, text, context?.requestId);
    },
    async interrupt(nativeId, turnId) {
      return (await writer(store.lookup(nativeId).cwd)).interrupt(nativeId, turnId);
    },
    async fork(nativeId, options) {
      validateInput(options.images, options.settings);
      const client = await writer(store.lookup(nativeId).cwd);
      const receipt = await client.fork(nativeId, options.requestId);
      if (options.text) return client.send(receipt.nativeId, options.text);
      return receipt;
    },
    async inspectApprovals(nativeId) {
      const client = await writer(store.lookup(nativeId).cwd);
      return projectApprovals(await client.snapshot(nativeId));
    },
    async decideApproval(nativeId, key, decision) {
      // ZCode interactions only model once accept/decline; its cards never
      // project `always`. Reject it explicitly rather than sending an invalid action.
      if (decision === 'always') {
        throw new PierError(
          'approval_choice_unsupported',
          '当前 ZCode 来源不支持“始终允许此会话”，请选择“允许这一次”或“拒绝”。',
          409,
        );
      }
      const client = await writer(store.lookup(nativeId).cwd);
      const state = await client.snapshot(nativeId);
      if (!projectApprovals(state).some((approval) => approval.key === key))
        throw new PierError('approval_stale', 'ZCode approval is no longer pending.', 409);
      await client.resolveInteraction(nativeId, key, { action: decision });
    },
    async answerQuestion(nativeId, response) {
      const client = await writer(store.lookup(nativeId).cwd);
      const state = await client.snapshot(nativeId);
      const interaction = state.pendingInteractions.find(
        (item) => item.interactionId === response.key,
      );
      const card = interaction && projectQuestion(interaction, state);
      validateQuestionResponse(card, response);
      await client.resolveInteraction(
        nativeId,
        response.key,
        response.action === 'skip'
          ? { action: 'decline' }
          : {
              action: 'accept',
              content:
                Array.isArray(interaction?.payload.questions) &&
                interaction.payload.questions.length
                  ? { answers: response.answers }
                  : { answer: response.answers.answer },
            },
      );
    },
    async observe(listener) {
      assertOpen();
      listeners.add(listener);
      let stop: () => void;
      try {
        stop = await observeZCodeStore(config.dbPath, publish);
      } catch (error) {
        listeners.delete(listener);
        throw error;
      }
      if (closed) {
        stop();
        throw new PierError('zcode_disconnected', 'ZCode adapter closed during watch setup.', 503);
      }
      fileStops.add(stop);
      return () => {
        listeners.delete(listener);
        fileStops.delete(stop);
        stop();
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const stop of fileStops) stop();
      fileStops.clear();
      listeners.clear();
      if (opening) {
        // Startup failures are retained and surfaced on writes, never retried or hidden.
        const result = await opening.then(
          (client) => ({ client }),
          (error: unknown) => ({ error }),
        );
        if ('client' in result) await result.client.close();
        else if (!(result.error instanceof PierError)) throw result.error;
      }
    },
  };
}
