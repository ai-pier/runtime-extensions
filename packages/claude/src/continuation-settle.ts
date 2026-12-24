import {
  PierError,
  agentName,
  type Agent,
  type NativeStreamUpdate,
  type Receipt,
  type TurnSummary,
} from '@ai-pier/core';
import { claudeMissingCliError } from './executable.ts';
import {
  formatNativeDiagnosticLine,
  resultReceipt,
  textProgress,
  type NativeStartMode,
} from './native-process.ts';

export type Confirm = (failed?: boolean) => Promise<TurnSummary | undefined>;

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export interface Input {
  id: string;
  requestId?: string;
  confirm: Confirm;
  receipt?: ReturnType<typeof deferred<Receipt>>;
  onAdmitted?: (receipt: Receipt) => void;
  accepted: boolean;
  onStream?: (event: NativeStreamUpdate) => void;
}

export interface Turn {
  root: Input;
  inputs: Map<string, Input>;
  isStartTurn: boolean;
  initialized: boolean;
  settled: boolean;
  checking: boolean;
  recheck: boolean;
  probed: { stream: boolean; assistant: boolean };
  control?: { id: string; accepted: boolean; done: ReturnType<typeof deferred<void>> };
  result: ReturnType<typeof deferred<import('./native-process.ts').Result | undefined>>;
  next?: Turn;
  onStream?: (event: NativeStreamUpdate) => void;
  progress?: ReturnType<typeof textProgress>;
}

export function createTurn(root: Input, inputs = [root], isStartTurn = false): Turn {
  return {
    root,
    inputs: new Map(inputs.map((input) => [input.id, input])),
    isStartTurn,
    initialized: false,
    settled: false,
    checking: false,
    recheck: false,
    probed: { stream: false, assistant: false },
    result: deferred<import('./native-process.ts').Result | undefined>(),
  };
}

export function turnChanged() {
  return new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
}

export function unknownDelivery() {
  return new PierError('delivery_unknown', '原生进程未确认消息送达，请核对原会话。', 502);
}

export async function classifyPreInitFailure(params: {
  mode: NativeStartMode;
  agent: Agent;
  spawnErrorCode?: string;
  initTimedOut: boolean;
  stderr: string;
  exitCode: number | null;
  root: Input;
  publish: (event: NativeStreamUpdate) => void;
  terminate: () => Promise<void>;
}): Promise<PierError | undefined> {
  const { mode, agent, spawnErrorCode, initTimedOut, stderr, exitCode, root, publish, terminate } =
    params;
  if (initTimedOut) {
    await terminate();
    return new PierError(
      'claude_init_timeout',
      `${agentName(agent)} 启动后长时间未完成初始化，请检查 CLI 状态后重试。`,
      504,
    );
  }
  if (mode.kind === 'create') {
    await terminate();
    if (spawnErrorCode === 'ENOENT') return claudeMissingCliError(agent);
    if (/not logged in|authentication|unauthorized/i.test(stderr)) {
      publish({ type: 'interrupted' });
      return new PierError(
        `${agent}_auth_required`,
        `${agentName(agent)} 未登录或认证配置不可用。`,
        422,
      );
    }
    return new PierError(
      'claude_start_failed',
      `${agentName(agent)} 未能完成启动初始化，请检查 CLI 安装与登录状态后重试。`,
      503,
    );
  }
  if (/not logged in|authentication|unauthorized/i.test(stderr)) {
    publish({ type: 'interrupted' });
    return new PierError(
      `${agent}_auth_required`,
      `${agentName(agent)} 未登录或认证配置不可用。`,
      422,
    );
  }
  const detail =
    exitCode !== null && exitCode !== 0 ? formatNativeDiagnosticLine(stderr) : undefined;
  if (detail && !root.accepted && !(await root.confirm(true).catch(() => undefined))) {
    publish({ type: 'interrupted' });
    return new PierError('native_rejected', `${agentName(agent)} 启动失败：${detail}`, 422);
  }
  return undefined;
}

export async function settleTurn(params: {
  current: Turn;
  mode: NativeStartMode;
  agent: Agent;
  getNativeId: () => string;
  hasFatalError: () => boolean;
  getFatalError: () => unknown;
  isInitialized: () => boolean;
  getSpawnErrorCode: () => string | undefined;
  isInitTimedOut: () => boolean;
  getStderr: () => string;
  getExitCode: () => number | null;
  onStartSettled: () => void;
  close: (options?: { terminate?: boolean }) => Promise<void>;
}): Promise<Receipt> {
  const { current, mode, agent } = params;
  const result = await current.result.promise;
  if (current.isStartTurn) params.onStartSettled();
  const { control, root } = current;
  const interrupted =
    control?.accepted && result?.subtype === 'error_during_execution' && result.is_error;
  const publish = (event: NativeStreamUpdate) => current.progress?.publish(event);
  try {
    if (params.hasFatalError()) {
      await params.close({ terminate: true });
      throw params.getFatalError();
    }
    if (
      !current.next &&
      !interrupted &&
      (!params.isInitialized() || result?.subtype !== 'success' || result.is_error)
    ) {
      await params.close();
    }
    if (!result && !params.isInitialized()) {
      const preInitError = await classifyPreInitFailure({
        mode,
        agent,
        spawnErrorCode: params.getSpawnErrorCode(),
        initTimedOut: params.isInitTimedOut(),
        stderr: params.getStderr(),
        exitCode: params.getExitCode(),
        root,
        publish,
        terminate: () => params.close({ terminate: true }),
      });
      if (preInitError) throw preInitError;
    }
    if (interrupted) publish({ type: 'interrupted' });

    const nativeId = params.getNativeId();
    const receipt = await resultReceipt(
      result,
      agent,
      nativeId,
      publish,
      root.requestId,
      root.confirm,
      interrupted,
    );
    if (interrupted && !root.accepted && !receipt.turnId) throw unknownDelivery();
    if (current.isStartTurn && mode.kind === 'create' && !root.accepted && !receipt.turnId) {
      throw unknownDelivery();
    }
    for (const input of current.inputs.values()) {
      if (input !== root && input.accepted) {
        await resultReceipt(
          result,
          agent,
          nativeId,
          publish,
          input.requestId,
          input.confirm,
          interrupted,
        );
      }
    }
    const settledReceipt: Receipt = {
      ...receipt,
      ...(root.requestId && { clientMessageId: root.requestId }),
    };
    root.receipt?.resolve(settledReceipt);
    return current.isStartTurn ? settledReceipt : receipt;
  } catch (error) {
    root.receipt?.reject(error);
    throw error;
  } finally {
    if (interrupted) control?.done.resolve();
    else control?.done.reject(turnChanged());
  }
}
