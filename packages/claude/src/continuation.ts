import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
  PierError,
  agentName,
  type NativeSession,
  type NativeStreamUpdate,
  type Receipt,
  type ReplyImage,
  type ReplySettings,
  type TurnSummary,
} from '@ai-pier/core';
import { jsonLines } from './json-lines.ts';
import { object } from './tool-step.ts';
import {
  formatNativeDiagnosticLine,
  nativeResultSchema,
  resumeProcess,
  resultReceipt,
  textProgress,
  userFrame,
  type NativeLaunch,
  type Result,
} from './native-process.ts';

type Confirm = (failed?: boolean) => Promise<TurnSummary | undefined>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

interface Input {
  id: string;
  confirm: Confirm;
  receipt?: ReturnType<typeof deferred<Receipt>>;
  onAdmitted?: (receipt: Receipt) => void;
  accepted: boolean;
  onStream?: (event: NativeStreamUpdate) => void;
}

interface Turn {
  root: Input;
  inputs: Map<string, Input>;
  initialized: boolean;
  settled: boolean;
  probed: { stream: boolean; assistant: boolean };
  control?: { id: string; accepted: boolean; done: ReturnType<typeof deferred<void>> };
  result: ReturnType<typeof deferred<Result | undefined>>;
  next?: Turn;
  progress?: ReturnType<typeof textProgress>;
}

function turn(root: Input, inputs = [root]): Turn {
  return {
    root,
    inputs: new Map(inputs.map((input) => [input.id, input])),
    initialized: false,
    settled: false,
    probed: { stream: false, assistant: false },
    result: deferred<Result | undefined>(),
  };
}

export function turnChanged() {
  return new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
}

function unknownDelivery() {
  return new PierError('delivery_unknown', '原生进程未确认消息送达，请核对原会话。', 502);
}

const CONTROL_REQUEST_TIMEOUT_MS = 10_000;

interface PendingControl {
  requestedMode: string;
  resolve(mode: string): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
}

/** One stdin writer. Replays acknowledge individual inputs. A result ends the
 * native run, which can include several such inputs and has its own UUID. */
export function openNativeContinuation(
  launch: NativeLaunch,
  session: NativeSession,
  settings: ReplySettings | undefined,
  onClose: () => void | Promise<void>,
  changed?: () => void,
) {
  const { nativeId } = session;
  const child = resumeProcess(launch, session, settings, true, true, true);
  const lines = jsonLines(child.stdout);
  const closed = deferred<void>();
  let closing = false;
  let initialized = false;
  let stderr = '';
  let active: Turn | undefined;
  let busy = false;
  let kill: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;
  let nextInit: NodeJS.Timeout | undefined;
  const submitted = new Set<string>();
  const pendingControls = new Map<string, PendingControl>();

  function fail(turn: Turn) {
    turn.settled = true;
    for (const input of turn.inputs.values()) {
      if (!input.accepted) input.receipt?.reject(unknownDelivery());
    }
    turn.control?.done.reject(new PierError('interrupt_failed', '原生进程未确认中断。', 502));
    turn.result.resolve(undefined);
  }
  function close() {
    if (!closing) {
      closing = true;
      clearTimeout(nextInit);
      for (const [id, pending] of pendingControls) {
        clearTimeout(pending.timer);
        pendingControls.delete(id);
        pending.reject(
          new PierError(
            'permission_mode_unavailable',
            `${agentName(launch.agent)} 连接已关闭，未确认权限模式切换。`,
            502,
          ),
        );
      }
      if (active) fail(active);
      active = undefined;
      child.stdin.end();
      kill = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
      }, 2000);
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
  // A descendant can keep the pipes open after the CLI exits. Drain buffered
  // terminal frames first, then detach inherited descriptors.
  child.once('exit', () => {
    if (!closing)
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 2000);
  });
  child.once('close', () => {
    clearTimeout(drain);
    void close();
    clearTimeout(kill);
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
  child.on('error', abort);
  child.stdin.on('error', abort);
  child.stdout.on('error', abort);
  child.stderr.on('error', abort);
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  lines.on('error', abort);
  lines.once('end', () => abort());

  function acknowledge(current: Turn, id: string, live = true) {
    const input = current.inputs.get(id);
    if (!input || input.accepted) return;
    input.accepted = true;
    const receipt: Receipt = { nativeId, turnId: current.root.id, clientMessageId: id };
    if (live) input.onAdmitted?.(receipt);
    if (live || input !== current.root) input.receipt?.resolve(receipt);
  }

  function probeAdmission(current: Turn, trigger: 'stream' | 'assistant') {
    if (!current.initialized || current.settled || current.root.accepted || current.probed[trigger])
      return;
    current.probed[trigger] = true;
    void Promise.resolve()
      .then(() => current.root.confirm(undefined))
      .then(
        (confirmed) => {
          if (!confirmed || closing || active !== current || current.settled) return;
          acknowledge(current, current.root.id);
        },
        (error) => {
          channel('ai-pier.claude.native').publish({
            agent: launch.agent,
            stage: 'probe-admission',
            code: error instanceof PierError ? error.code : 'history_unavailable',
          });
        },
      );
  }

  function finish(current: Turn, row: Result) {
    const ids = [
      ...(row.user_message_uuids ?? []),
      ...(row.user_message_uuid ? [row.user_message_uuid] : []),
    ];
    if (
      (row.user_message_uuids || row.user_message_uuid !== undefined) &&
      !ids.includes(current.root.id)
    )
      return;
    current.settled = true;
    const success = row.subtype === 'success' && !row.is_error;
    if (!current.initialized) {
      if (success) throw new Error('Unexpected result before init');
      // A terminal rejection ends this run even if the root was a pending steer.
      active = undefined;
      for (const input of current.inputs.values()) {
        if (input !== current.root) input.receipt?.reject(unknownDelivery());
      }
      current.result.resolve(row);
      return;
    }
    for (const id of ids) acknowledge(current, id, false);
    if (success && !current.root.accepted) {
      abort(new Error('Unconfirmed native result'));
      return;
    }
    // An input sent near a stop can be replayed only after the next init.
    // Never attribute that input to this result or release its writer.
    const pending = [...current.inputs.values()].filter(
      (input) => input.receipt && !input.accepted,
    );
    if (pending.length) {
      for (const input of pending) current.inputs.delete(input.id);
      current.next = turn(pending[0], pending);
      const { onStream } = current.next.root;
      if (onStream) current.next.progress = textProgress(nativeId, onStream);
      nextInit = setTimeout(() => abort(new Error('Missing continuation init')), 30_000);
    }
    active = current.next;
    current.result.resolve(row);
  }

  function ingest(raw: unknown) {
    if (closing) return;
    const row = object(raw);
    launch.onQuotaEvent?.(row, nativeId);
    if (row.type === 'control_response') {
      const response = object(row.response);
      if (row.session_id !== undefined && row.session_id !== nativeId) return;
      const reqId = typeof response.request_id === 'string' ? response.request_id : undefined;
      const pending = reqId ? pendingControls.get(reqId) : undefined;
      if (pending && reqId) {
        clearTimeout(pending.timer);
        pendingControls.delete(reqId);
        if (response.subtype === 'success') {
          const payload = object(response.response);
          const applied =
            typeof payload.mode === 'string' && payload.mode.trim()
              ? payload.mode.trim()
              : pending.requestedMode;
          pending.resolve(applied);
        } else {
          const detail =
            typeof response.error === 'string' && response.error.trim()
              ? response.error.trim()
              : undefined;
          pending.reject(
            new PierError(
              'permission_mode_unavailable',
              detail
                ? `${agentName(launch.agent)} 拒绝切换权限模式：${detail}`
                : `${agentName(launch.agent)} 拒绝切换权限模式。`,
              409,
            ),
          );
        }
        changed?.();
        return;
      }
      const current = active;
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
    const current = active;
    if (!current) return;
    if (row.type === 'system' && row.subtype === 'init') {
      if (row.session_id !== nativeId) throw new Error('Wrong native session');
      clearTimeout(nextInit);
      current.initialized = initialized = true;
      stderr = '';
      changed?.();
    }
    if (
      row.session_id !== nativeId ||
      row.parent_tool_use_id != null ||
      row.parent_agent_id != null
    )
      return;
    if (
      current.initialized &&
      row.type === 'user' &&
      (row.isReplay === undefined || row.isReplay === true) &&
      typeof row.uuid === 'string'
    )
      acknowledge(current, row.uuid);
    else if (
      current.initialized &&
      !current.root.accepted &&
      (row.type === 'stream_event' || (row.type === 'assistant' && row.isApiErrorMessage !== true))
    )
      probeAdmission(current, row.type === 'stream_event' ? 'stream' : 'assistant');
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
    if (!input.id || submitted.has(input.id))
      throw new PierError('duplicate_request', '消息标识已使用。', 409);
    const frame = userFrame(nativeId, text, images, input.id);
    submitted.add(input.id);
    current.inputs.set(input.id, input);
    try {
      child.stdin.write(frame);
    } catch (error) {
      abort(error);
    }
  }
  async function settle(current: Turn) {
    const result = await current.result.promise;
    const { control, root } = current;
    const interrupted =
      control?.accepted && result?.subtype === 'error_during_execution' && result.is_error;
    const publish = (event: NativeStreamUpdate) => current.progress?.publish(event);
    try {
      if (!current.next && !interrupted && (result?.subtype !== 'success' || result.is_error))
        await close();
      if (!result && !initialized) {
        if (/not logged in|authentication|unauthorized/i.test(stderr)) {
          publish({ type: 'interrupted' });
          throw new PierError(
            launch.agent + '_auth_required',
            agentName(launch.agent) + ' 未登录或认证配置不可用。',
            422,
          );
        }
        const detail =
          child.exitCode !== null && child.exitCode !== 0
            ? formatNativeDiagnosticLine(stderr)
            : undefined;
        if (detail && !root.accepted && !(await root.confirm(true).catch(() => undefined))) {
          publish({ type: 'interrupted' });
          throw new PierError(
            'native_rejected',
            `${agentName(launch.agent)} 启动失败：${detail}`,
            422,
          );
        }
      }
      if (interrupted) publish({ type: 'interrupted' });

      const receipt = await resultReceipt(
        result,
        launch.agent,
        nativeId,
        publish,
        root.id,
        root.confirm,
        interrupted,
      );
      if (interrupted && !root.accepted && !receipt.turnId) throw unknownDelivery();
      for (const input of current.inputs.values()) {
        if (input !== root && input.accepted)
          await resultReceipt(
            result,
            launch.agent,
            nativeId,
            publish,
            input.id,
            input.confirm,
            interrupted,
          );
      }
      root.receipt?.resolve({ ...receipt, clientMessageId: root.id });
      return receipt;
    } catch (error) {
      root.receipt?.reject(error);
      throw error;
    } finally {
      if (interrupted) control?.done.resolve();
      else control?.done.reject(turnChanged());
    }
  }
  return {
    pid: child.pid,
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
      submit(current, { id, confirm, receipt, accepted: false, onStream }, text, images);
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
    setPermissionMode(mode: string, timeoutMs = CONTROL_REQUEST_TIMEOUT_MS): Promise<string> {
      if (
        closing ||
        !child.stdin.writable ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        return Promise.reject(
          new PierError('runtime_unavailable', `${agentName(launch.agent)} 会话连接已关闭。`, 503),
        );
      }
      const id = randomUUID();
      const done = deferred<string>();
      const timer = setTimeout(() => {
        if (!pendingControls.delete(id)) return;
        done.reject(
          new PierError(
            'permission_mode_unavailable',
            `${agentName(launch.agent)} 未在超时内确认权限模式切换。`,
            504,
          ),
        );
      }, timeoutMs);
      timer.unref();
      pendingControls.set(id, {
        requestedMode: mode,
        resolve: done.resolve,
        reject: done.reject,
        timer,
      });
      try {
        child.stdin.write(
          JSON.stringify({
            type: 'control_request',
            request_id: id,
            request: { subtype: 'set_permission_mode', mode },
          }) + '\n',
        );
      } catch (error) {
        clearTimeout(timer);
        pendingControls.delete(id);
        abort(error);
        done.reject(
          new PierError(
            'permission_mode_unavailable',
            `${agentName(launch.agent)} 写入权限切换控制帧失败。`,
            502,
          ),
        );
      }
      return done.promise;
    },
    async send(
      text: string,
      images: readonly ReplyImage[],
      requestId: string,
      onStream: ((event: NativeStreamUpdate) => void) | undefined,
      confirm: Confirm,
      onRollover?: (receipt: Receipt, nextId: string) => void,
      onAdmitted?: (receipt: Receipt) => void,
    ) {
      if (busy || closing)
        throw new PierError('send_in_progress', '原会话当前无法接收下一轮。', 409);
      busy = true;
      const first = turn({ id: requestId, confirm, onAdmitted, accepted: false });
      first.progress = onStream && textProgress(nativeId, onStream);
      active = first;
      try {
        submit(first, first.root, text, images);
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
        await close();
        throw error;
      } finally {
        busy = false;
      }
    },
  };
}
