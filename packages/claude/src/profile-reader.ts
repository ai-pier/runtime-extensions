import { Worker } from 'node:worker_threads';
import { channel } from 'node:diagnostics_channel';
import {
  PierError,
  type HistoryObservationRequest,
  type HistoryRequest as PageRequest,
} from '@ai-pier/core';
import type { HistoryRequest, HistoryRequests, HistoryWorkerMessage } from './history-worker.ts';

/** The SDK resolves its profile from process.env. Each reader starts with a private environment. */
export function createProfileReader(profile: string) {
  let worker: Worker | undefined;
  let requestId = 0;
  let stopped = false;
  const pending = new Map<number, { resolve(value: never): void; reject(error: unknown): void }>();
  const unavailable = () => new PierError('source_unavailable', '原生会话读取进程不可用', 502);

  function fail() {
    stopped = true;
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
    reader.on('error', fail);
    reader.on('exit', fail);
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
