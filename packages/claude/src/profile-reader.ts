import { Worker } from 'node:worker_threads';
import { channel } from 'node:diagnostics_channel';
import {
  PierError,
  type HistoryObservationRequest,
  type HistoryRequest as PageRequest,
} from '@ai-pier/core';
import type { HistoryRequest, HistoryRequests, HistoryWorkerMessage } from './history-worker.ts';

/** Native error codes are diagnostic identities; never copy error text, paths or credentials. */
export function readerFailureCode(error: unknown): string {
  if (error instanceof Error && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code)) return code;
  }
  return 'READER_ERROR';
}

/** The SDK resolves its profile from process.env. Each reader starts with a private environment. */
export function createProfileReader(profile: string) {
  let worker: Worker | undefined;
  let requestId = 0;
  let stopped = false;
  let failureCode: string | undefined;
  const pending = new Map<number, { resolve(value: never): void; reject(error: unknown): void }>();
  const unavailable = () =>
    new PierError(
      'source_unavailable',
      '原生会话读取进程不可用' + (failureCode ? ` (${failureCode})` : ''),
      502,
    );

  function fail(failure?: { code: string; exitCode?: number }) {
    if (stopped) return;
    stopped = true;
    if (failure) {
      failureCode = failure.code;
      channel('ai-pier.claude.history').publish({
        stage: 'reader-failed',
        operation: 'read-history',
        outcome: 'unavailable',
        ...failure,
      });
    }
    for (const { reject } of pending.values()) reject(unavailable());
    pending.clear();
  }

  function start() {
    const entry = import.meta.url.endsWith('.ts') ? './history-worker.ts' : './history-worker.js';
    const reader = new Worker(new URL(entry, import.meta.url), {
      env: { ...process.env, CLAUDE_CONFIG_DIR: profile },
      execArgv: [],
      workerData: profile,
    });
    reader.on('message', (reply: HistoryWorkerMessage) => {
      if ('diagnostic' in reply) {
        channel('ai-pier.claude.history').publish(reply.diagnostic);
        return;
      }
      const call = pending.get(reply.requestId);
      if (!call) return;
      pending.delete(reply.requestId);
      if (!pending.size) reader.unref();
      if (reply.ok) call.resolve(reply.value as never);
      else call.reject(new PierError(reply.error.code, reply.error.message, reply.error.status));
    });
    reader.on('error', (error: Error) => fail({ code: readerFailureCode(error) }));
    reader.on('exit', (exitCode: number) => fail({ code: 'READER_EXIT', exitCode }));
    return reader;
  }

  function request<K extends keyof HistoryRequests>(
    method: K,
    ...args: HistoryRequests[K]['args']
  ) {
    if (stopped) return Promise.reject(unavailable());
    const reader = (worker ??= start());
    const id = ++requestId;
    return new Promise<HistoryRequests[K]['value']>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      reader.ref();
      reader.postMessage({ requestId: id, method, args } as HistoryRequest);
    });
  }

  return {
    list: () => request('list'),
    lookup: (id: string) => request('lookup', id),
    read: (id: string, selection?: number | HistoryObservationRequest) =>
      request('read', id, selection),
    page: (id: string, options: PageRequest) => request('page', id, options),
    openTurn: (id: string) => request('openTurn', id),
    terminals: (id: string, baselineBytes: number) => request('terminals', id, baselineBytes),
    image: (id: string, key: string) => request('image', id, key),
    async close() {
      fail();
      await worker?.terminate();
    },
  };
}
