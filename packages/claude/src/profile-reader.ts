import { Worker } from 'node:worker_threads';
import { channel } from 'node:diagnostics_channel';
import {
  PierError,
  type HistoryObservationRequest,
  type HistoryRequest as PageRequest,
} from '@ai-pier/core';
import type { ClaudeHistoryReadOptions } from './history.ts';
import type { HistoryRequest, HistoryRequests, HistoryWorkerMessage } from './history-worker.ts';
import type { ClaudeWaitFile } from './wait-reader.ts';

/** Native error codes are diagnostic identities; never copy error text, paths or credentials. */
export function readerFailureCode(error: unknown): string {
  if (error instanceof Error && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code)) return code;
  }
  return 'READER_ERROR';
}

export interface ProfileReaderOptions {
  /** Override the worker entrypoint; only used by regression tests. */
  workerEntry?: string | URL;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Bounded timeout per worker request before terminating and restarting a wedged worker. */
  requestTimeoutMs?: number;
}

const DEFAULT_BACKOFF_BASE_MS = 100;
const DEFAULT_BACKOFF_MAX_MS = 2_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** The SDK resolves its profile from process.env. Each reader starts with a private environment. */
export function createProfileReader(profile: string, options: ProfileReaderOptions = {}) {
  const backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const requestTimeoutMs =
    options.requestTimeoutMs && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;
  let worker: Worker | undefined;
  let restartTimer: NodeJS.Timeout | undefined;
  let requestId = 0;
  let closed = false;
  let consecutiveFailures = 0;
  let failureCode: string | undefined;
  const pending = new Map<
    number,
    { resolve(value: never): void; reject(error: unknown): void; timer: NodeJS.Timeout }
  >();
  const unavailable = () =>
    new PierError(
      'source_unavailable',
      '原生会话读取进程不可用' + (failureCode ? ` (${failureCode})` : ''),
      502,
    );

  function clearRestartTimer() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
  }

  function rejectPending() {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(unavailable());
    }
    pending.clear();
  }

  function scheduleRestart() {
    if (closed) return;
    clearRestartTimer();
    const delay = Math.min(backoffBaseMs * 2 ** consecutiveFailures, backoffMaxMs);
    consecutiveFailures += 1;
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      if (closed) return;
      start();
    }, delay);
    // A crashed reader must not keep the process alive waiting for a restart.
    restartTimer.unref?.();
  }

  function handleFailure(reader: Worker, failure?: { code: string; exitCode?: number }) {
    // Stale events from a worker that was already replaced/closed must not restart again.
    if (closed || worker !== reader) return;
    worker = undefined;
    if (failure) {
      failureCode = failure.code;
      channel('ai-pier.claude.history').publish({
        stage: 'reader-failed',
        operation: 'read-history',
        outcome: 'unavailable',
        ...failure,
      });
    }
    // In-flight calls fail fast; subsequent calls are served by the restarted worker.
    rejectPending();
    scheduleRestart();
  }

  function start() {
    clearRestartTimer();
    const entry =
      options.workerEntry ??
      (import.meta.url.endsWith('.ts') ? './history-worker.ts' : './history-worker.js');
    const reader = new Worker(new URL(entry, import.meta.url), {
      env: { ...process.env, CLAUDE_CONFIG_DIR: profile },
      execArgv: [],
      workerData: profile,
    });
    worker = reader;
    reader.on('message', (reply: HistoryWorkerMessage) => {
      if ('diagnostic' in reply) {
        channel('ai-pier.claude.history').publish(reply.diagnostic);
        return;
      }
      consecutiveFailures = 0;
      const call = pending.get(reply.requestId);
      if (!call) return;
      clearTimeout(call.timer);
      pending.delete(reply.requestId);
      if (!pending.size) reader.unref();
      if (reply.ok) call.resolve(reply.value as never);
      else call.reject(new PierError(reply.error.code, reply.error.message, reply.error.status));
    });
    reader.on('error', (error: Error) => handleFailure(reader, { code: readerFailureCode(error) }));
    // A non-zero exit is a crash. An unexpected clean exit is equally unsafe because the
    // resident reader would never answer later requests, so either way restart with backoff.
    reader.on('exit', (exitCode: number) =>
      handleFailure(reader, { code: 'READER_EXIT', exitCode }),
    );
    return reader;
  }

  function handleRequestTimeout(
    reader: Worker,
    id: number,
    method: keyof HistoryRequests,
    reject: (error: unknown) => void,
  ) {
    if (!pending.delete(id)) return;
    failureCode = 'READER_TIMEOUT';
    channel('ai-pier.claude.history').publish({
      stage: 'reader-timeout',
      operation: method,
      outcome: 'timeout',
      code: 'READER_TIMEOUT',
    });
    reject(new PierError('source_unavailable', '原生会话读取进程响应超时 (READER_TIMEOUT)', 504));
    if (closed || worker !== reader) return;
    worker = undefined;
    rejectPending();
    void reader.terminate().catch(() => {});
    scheduleRestart();
  }

  function request<K extends keyof HistoryRequests>(
    method: K,
    ...args: HistoryRequests[K]['args']
  ) {
    if (closed) return Promise.reject(unavailable());
    const reader = worker ?? start();
    const id = ++requestId;
    return new Promise<HistoryRequests[K]['value']>((resolve, reject) => {
      const timer = setTimeout(() => {
        handleRequestTimeout(reader, id, method, reject);
      }, requestTimeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      reader.ref();
      reader.postMessage({ requestId: id, method, args } as HistoryRequest);
    });
  }

  return {
    list: () => request('list'),
    lookup: (id: string, newInputId?: string) => request('lookup', id, newInputId),
    read: (
      id: string,
      selection?: number | HistoryObservationRequest,
      readOptions?: ClaudeHistoryReadOptions,
    ) => request('read', id, selection, readOptions),
    page: (id: string, options: PageRequest) => request('page', id, options),
    openTurn: (id: string) => request('openTurn', id),
    terminals: (id: string, baselineBytes: number) => request('terminals', id, baselineBytes),
    image: (id: string, key: string) => request('image', id, key),
    readWaits: (files: readonly ClaudeWaitFile[], nowMs?: number) =>
      request('readWaits', files, nowMs),
    async close() {
      closed = true;
      clearRestartTimer();
      rejectPending();
      const current = worker;
      worker = undefined;
      await current?.terminate();
    },
  };
}
