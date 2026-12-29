import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
  PierError,
  type NativeSession,
  type NativeStreamUpdate,
  type Receipt,
  type ReplyImage,
  type ReplySettings,
} from '@ai-pier/core';
import { createPermissionControls } from './continuation-controls.ts';
import {
  createTurn,
  deferred,
  settleTurn,
  turnChanged,
  unknownDelivery,
  type Confirm,
  type Input,
  type Turn,
} from './continuation-settle.ts';
import { jsonLines } from './json-lines.ts';
import { object } from './tool-step.ts';
import {
  extractNativeInitSelection,
  nativeResultSchema,
  spawnClaudeProcess,
  textProgress,
  userFrame,
  type NativeInitSelection,
  type NativeLaunch,
  type NativeStartMode,
  type Result,
} from './native-process.ts';
import {
  confirmStartTranscript,
  probeResumeAdmission,
  type StartWatcherHandle,
} from './start-watcher.ts';

export { turnChanged } from './continuation-settle.ts';

const START_INIT_TIMEOUT_MS = 30_000;
const GRACEFUL_TERM_DELAY_MS = 200;
const FORCE_KILL_DELAY_MS = 2_000;

export interface ContinuationOptions {
  mode?: NativeStartMode;
  startWatcher?: StartWatcherHandle;
  onSessionId?(actualNativeId: string): void;
  onNativeInit?(init: NativeInitSelection): void;
}

/** One stdin writer shared across create, fork, and resume turns. Replays or
 * transcript confirmations acknowledge individual inputs while keeping stdin
 * open for interrupt, steer, and live permission-mode control requests. */
export function openNativeContinuation(
  launch: NativeLaunch,
  session: NativeSession,
  settings: ReplySettings | undefined,
  onClose: () => void | Promise<void>,
  changed?: () => void,
  options?: ContinuationOptions,
) {
  const mode: NativeStartMode = options?.mode ?? { kind: 'resume' };
  const startWatcher = options?.startWatcher;
  let currentNativeId = session.nativeId;
  const child = spawnClaudeProcess(launch, session, settings, {
    mode,
    streamInput: true,
    streamOutput: true,
    acknowledgeInput: true,
  });
  const lines = jsonLines(child.stdout);
  const closed = deferred<void>();
  let closing = false;
  let initialized = false;
  let stderr = '';
  let spawnErrorCode: string | undefined;
  let fatalError: unknown;
  let hasFatalError = false;
  let initTimedOut = false;
  let firstTurnPending = mode.kind !== 'resume';
  let active: Turn | undefined;
  let busy = false;
  let term: NodeJS.Timeout | undefined;
  let kill: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;
  let nextInit: NodeJS.Timeout | undefined;
  let initTimer: NodeJS.Timeout | undefined;
  const submitted = new Set<string>();

  function clearInitTimer() {
    if (initTimer) {
      clearTimeout(initTimer);
      initTimer = undefined;
    }
  }

  function sendSigterm() {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* Process may have exited concurrently. */
      }
    }
  }

  function fail(current: Turn) {
    current.settled = true;
    for (const input of current.inputs.values()) {
      if (!input.accepted) input.receipt?.reject(unknownDelivery());
    }
    current.control?.done.reject(new PierError('interrupt_failed', '原生进程未确认中断。', 502));
    current.result.resolve(undefined);
  }

  const controls = createPermissionControls(
    launch.agent,
    child,
    () => closing,
    (error) => abort(error),
    changed,
  );

  function close(closeOptions?: { terminate?: boolean }) {
    clearInitTimer();
    startWatcher?.close();
    if (!closing) {
      closing = true;
      clearTimeout(nextInit);
      controls.cancelAll();
      if (active) fail(active);
      active = undefined;
      child.stdin.end();
      if (closeOptions?.terminate) {
        sendSigterm();
      } else {
        term = setTimeout(sendSigterm, GRACEFUL_TERM_DELAY_MS);
        term.unref?.();
      }
      kill = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            /* Process already exited. */
          }
        }
        child.stdout.destroy();
        child.stderr.destroy();
      }, FORCE_KILL_DELAY_MS);
      kill.unref?.();
    } else if (closeOptions?.terminate) {
      clearTimeout(term);
      term = undefined;
      sendSigterm();
    }
    return closed.promise;
  }

  function abort(error?: unknown) {
    if (!closing && error)
      channel('ai-pier.claude.native').publish({
        agent: launch.agent,
        stage: 'continuation',
        code: error instanceof Error ? error.name : 'invalid_frame',
      });
    void close();
  }

  function triggerFatal(error: unknown) {
    if (!hasFatalError) {
      hasFatalError = true;
      fatalError = error;
    }
    void close({ terminate: true });
  }

  // A descendant can keep the pipes open after the CLI exits. Drain buffered
  // terminal frames first, then detach inherited descriptors.
  child.once('exit', () => {
    if (!closing) {
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, FORCE_KILL_DELAY_MS);
      drain.unref?.();
    }
  });
  child.once('close', () => {
    clearTimeout(drain);
    clearTimeout(term);
    clearTimeout(kill);
    clearInitTimer();
    void close();
    void Promise.resolve()
      .then(onClose)
      .then(closed.resolve, (error) => {
        channel('ai-pier.claude.native').publish({
          agent: launch.agent,
          stage: 'release',
          code: error instanceof Error ? error.name : 'unknown',
        });
        closed.resolve();
      });
  });
  child.on('error', (error: NodeJS.ErrnoException) => {
    if (!spawnErrorCode && error?.code) spawnErrorCode = error.code;
    abort(error);
  });
  child.stdin.on('error', abort);
  child.stdout.on('error', abort);
  child.stderr.on('error', abort);
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  lines.on('error', abort);
  lines.once('end', () => abort());

  function updateSessionId(nextId: string) {
    if (nextId === currentNativeId) return;
    currentNativeId = nextId;
    options?.onSessionId?.(currentNativeId);
    if (active?.onStream) {
      active.progress = textProgress(currentNativeId, active.onStream);
    }
  }

  function acknowledge(current: Turn, id: string, live = true) {
    const input = current.inputs.get(id);
    if (!input || input.accepted) return;
    input.accepted = true;
    const receipt: Receipt = {
      nativeId: currentNativeId,
      turnId: current.root.id,
      ...(input.requestId && { clientMessageId: input.requestId }),
    };
    if (live) input.onAdmitted?.(receipt);
    if (live || input !== current.root) input.receipt?.resolve(receipt);
  }

  const checkStartTranscript = (current: Turn) =>
    confirmStartTranscript({
      current,
      isClosing: () => closing,
      isActive: (target) => active === target,
      getNativeId: () => currentNativeId,
      startWatcher,
      onChanged: changed,
      onFatal: triggerFatal,
    });

  const probeAdmission = (current: Turn, trigger: 'stream' | 'assistant') =>
    probeResumeAdmission({
      agent: launch.agent,
      current,
      trigger,
      isClosing: () => closing,
      isActive: (target) => active === target,
      acknowledge,
    });

  function finish(current: Turn, row: Result) {
    const ids = [
      ...(row.user_message_uuids ?? []),
      ...(row.user_message_uuid ? [row.user_message_uuid] : []),
    ];
    if (
      current.root.id &&
      (row.user_message_uuids || row.user_message_uuid !== undefined) &&
      !ids.includes(current.root.id)
    )
      return;
    current.settled = true;
    const success = row.subtype === 'success' && !row.is_error;
    if (!current.initialized) {
      if (success && (!current.isStartTurn || mode.kind === 'create'))
        throw new Error('Unexpected result before init');
      active = undefined;
      for (const input of current.inputs.values()) {
        if (input !== current.root) input.receipt?.reject(unknownDelivery());
      }
      current.result.resolve(row);
      return;
    }
    for (const id of ids) {
      if (!current.isStartTurn || id !== current.root.id) acknowledge(current, id, false);
    }
    if (success && !current.root.accepted && !current.isStartTurn) {
      abort(new Error('Unconfirmed native result'));
      return;
    }
    const pending = [...current.inputs.values()].filter(
      (input) => input.receipt && !input.accepted,
    );
    if (pending.length) {
      for (const input of pending) current.inputs.delete(input.id);
      current.next = createTurn(pending[0], pending, false);
      const { onStream } = current.next.root;
      if (onStream) {
        current.next.onStream = onStream;
        current.next.progress = textProgress(currentNativeId, onStream);
      }
      nextInit = setTimeout(() => abort(new Error('Missing continuation init')), 30_000);
      nextInit.unref?.();
    }
    active = current.next;
    current.result.resolve(row);
  }

  function ingest(raw: unknown) {
    if (closing) return;
    const row = object(raw);
    const current = active;
    if (row.type === 'control_response') {
      launch.onQuotaEvent?.(row, currentNativeId);
      const response = object(row.response);
      if (row.session_id !== undefined && row.session_id !== currentNativeId) return;
      if (controls.handleResponse(response)) return;
      const control = current?.control;
      if (!control || response.request_id !== control.id) return;
      if (response.subtype === 'success') control.accepted = true;
      else {
        current.control = undefined;
        control.done.reject(new PierError('interrupt_failed', '原生进程拒绝中断。', 502));
        changed?.();
      }
      return;
    }
    if (!current) {
      launch.onQuotaEvent?.(row, currentNativeId);
      return;
    }
    if (row.type === 'system' && row.subtype === 'init') {
      if (mode.kind === 'fork' && current.isStartTurn && !initialized) {
        if (
          typeof row.session_id !== 'string' ||
          !row.session_id ||
          row.session_id === mode.sourceNativeId
        ) {
          throw new Error('Wrong native session');
        }
        updateSessionId(row.session_id);
      } else if (row.session_id !== currentNativeId) {
        throw new Error('Wrong native session');
      }
      launch.onQuotaEvent?.(row, currentNativeId);
      const initSelection = extractNativeInitSelection(row, currentNativeId);
      options?.onNativeInit?.(initSelection);
      launch.onNativeInit?.(initSelection);
      clearTimeout(nextInit);
      clearInitTimer();
      current.initialized = initialized = true;
      stderr = '';
      changed?.();
      if (current.isStartTurn) void checkStartTranscript(current);
      return;
    }
    if (mode.kind === 'fork' && current.isStartTurn && !initialized && row.type === 'result') {
      if (
        typeof row.session_id !== 'string' ||
        !row.session_id ||
        row.session_id === mode.sourceNativeId
      ) {
        throw new Error('Wrong native session');
      }
      updateSessionId(row.session_id);
    }
    launch.onQuotaEvent?.(row, currentNativeId);
    if (
      row.session_id !== currentNativeId ||
      row.parent_tool_use_id != null ||
      row.parent_agent_id != null
    )
      return;
    if (
      current.initialized &&
      row.type === 'user' &&
      (row.isReplay === undefined || row.isReplay === true) &&
      typeof row.uuid === 'string'
    ) {
      if (current.isStartTurn && (!current.root.id || row.uuid === current.root.id)) {
        void checkStartTranscript(current);
      } else {
        acknowledge(current, row.uuid);
      }
    } else if (
      current.initialized &&
      !current.root.accepted &&
      (row.type === 'stream_event' || (row.type === 'assistant' && row.isApiErrorMessage !== true))
    ) {
      if (current.isStartTurn) void checkStartTranscript(current);
      else probeAdmission(current, row.type === 'stream_event' ? 'stream' : 'assistant');
    }
    current.progress?.ingest(row);
    if (row.type === 'result') finish(current, nativeResultSchema.parse(row));
  }
  lines.on('data', (line: string) => {
    if (!line.trim() || closing) return;
    try {
      ingest(JSON.parse(line));
    } catch (error) {
      abort(error);
    }
  });

  function activeTurnId() {
    return active?.initialized &&
      active.root.id &&
      !active.control &&
      !closing &&
      child.stdin.writable &&
      child.exitCode === null &&
      child.signalCode === null
      ? active.root.id
      : undefined;
  }
  function requireTurn(id: string) {
    if (!active || activeTurnId() !== id) throw turnChanged();
    return active;
  }
  function submit(current: Turn, input: Input, text: string, images: readonly ReplyImage[]) {
    if (input.id) {
      if (submitted.has(input.id))
        throw new PierError('duplicate_request', '消息标识已使用。', 409);
      submitted.add(input.id);
    } else if (!current.isStartTurn) {
      throw new PierError('duplicate_request', '消息标识已使用。', 409);
    }
    const frame = userFrame(currentNativeId, text, images, input.requestId);
    current.inputs.set(input.id, input);
    try {
      child.stdin.write(frame);
    } catch (error) {
      abort(error);
    }
  }

  const settle = (current: Turn) =>
    settleTurn({
      current,
      mode,
      agent: launch.agent,
      getNativeId: () => currentNativeId,
      hasFatalError: () => hasFatalError,
      getFatalError: () => fatalError,
      isInitialized: () => initialized,
      getSpawnErrorCode: () => spawnErrorCode,
      isInitTimedOut: () => initTimedOut,
      getStderr: () => stderr,
      getExitCode: () => child.exitCode,
      onStartSettled: () => {
        clearInitTimer();
        startWatcher?.close();
      },
      close,
    });

  return {
    pid: child.pid,
    get nativeId() {
      return currentNativeId;
    },
    get ready() {
      return (
        initialized && !closing && !busy && child.exitCode === null && child.signalCode === null
      );
    },
    get running() {
      return !!active;
    },
    get activeTurnId() {
      return activeTurnId();
    },
    close,
    steer(
      turnId: string,
      text: string,
      images: readonly ReplyImage[],
      id: string,
      confirm: Confirm,
      onStream?: Input['onStream'],
    ) {
      const current = requireTurn(turnId);
      const receipt = deferred<Receipt>();
      submit(
        current,
        { id, requestId: id, confirm, receipt, accepted: false, onStream },
        text,
        images,
      );
      return receipt.promise;
    },
    interrupt(turnId: string) {
      const current = requireTurn(turnId);
      const control = { id: randomUUID(), accepted: false, done: deferred<void>() };
      current.control = control;
      try {
        child.stdin.write(
          JSON.stringify({
            type: 'control_request',
            request_id: control.id,
            request: { subtype: 'interrupt' },
          }) + '\n',
        );
      } catch (error) {
        abort(error);
      }
      return control.done.promise;
    },
    setPermissionMode: controls.setPermissionMode,
    async send(
      text: string,
      images: readonly ReplyImage[],
      requestId: string | undefined,
      onStream: ((event: NativeStreamUpdate) => void) | undefined,
      confirm: Confirm,
      onRollover?: (receipt: Receipt, nextId: string) => void,
      onAdmitted?: (receipt: Receipt) => void,
    ) {
      if (busy || closing)
        throw new PierError('send_in_progress', '原会话当前无法接收下一轮。', 409);
      busy = true;
      const isStartTurn = firstTurnPending;
      firstTurnPending = false;
      const first = createTurn(
        { id: requestId ?? '', requestId, confirm, onAdmitted, accepted: false },
        undefined,
        isStartTurn,
      );
      if (onStream) {
        first.onStream = onStream;
        first.progress = textProgress(currentNativeId, onStream);
      }
      active = first;
      if (isStartTurn) {
        startWatcher?.attach(
          () => {
            if (active === first) void checkStartTranscript(first);
          },
          (error) => triggerFatal(error),
        );
        const timeoutMs = launch.initTimeoutMs ?? START_INIT_TIMEOUT_MS;
        initTimer = setTimeout(() => {
          if (initialized || closing || first.root.accepted) return;
          initTimedOut = true;
          channel('ai-pier.claude.native').publish({
            agent: launch.agent,
            stage: 'init-timeout',
            timeoutMs,
          });
          void close({ terminate: true });
        }, timeoutMs);
        initTimer.unref?.();
      }
      try {
        if (!closing) submit(first, first.root, text, images);
        let current = first;
        let receipt = await settle(first);
        const initial = receipt;
        while (current.next) {
          onRollover?.(receipt, current.next.root.id);
          current = current.next;
          receipt = await settle(current);
        }
        return initial;
      } catch (error) {
        await close({ terminate: hasFatalError || initTimedOut });
        throw error;
      } finally {
        busy = false;
      }
    },
  };
}
