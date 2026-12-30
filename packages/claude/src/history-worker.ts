import { parentPort, workerData } from 'node:worker_threads';
import { channel } from 'node:diagnostics_channel';
import {
  PierError,
  type ActivityWaitItem,
  type HistoryObservationRequest,
  type HistoryRequest as PageRequest,
} from '@ai-pier/core';
import {
  findClaudeSession,
  listClaudeSessions,
  readClaudeHistory,
  readClaudeHistoryPage,
  readClaudeImage,
  readClaudeOpenTurn,
  readClaudeTerminals,
  type ClaudeHistoryReadOptions,
} from './history.ts';
import { readWaitItemsBatch, type ClaudeWaitFile } from './wait-reader.ts';

type ErrorInfo = { code: string; message: string; status: number };
export type HistoryRequests = {
  list: {
    args: [];
    value: {
      sessions: Awaited<ReturnType<typeof listClaudeSessions>>['sessions'];
      conflict?: ErrorInfo;
    };
  };
  lookup: {
    args: [id: string, newInputId?: string];
    value: Awaited<ReturnType<typeof findClaudeSession>>;
  };
  read: {
    args: [
      id: string,
      selection?: number | HistoryObservationRequest,
      readOptions?: ClaudeHistoryReadOptions,
    ];
    value: Awaited<ReturnType<typeof readClaudeHistory>>;
  };
  page: {
    args: [id: string, request: PageRequest];
    value: Awaited<ReturnType<typeof readClaudeHistoryPage>>;
  };
  openTurn: { args: [id: string]; value: Awaited<ReturnType<typeof readClaudeOpenTurn>> };
  terminals: {
    args: [id: string, baselineBytes: number];
    value: Awaited<ReturnType<typeof readClaudeTerminals>>;
  };
  image: { args: [id: string, key: string]; value: Awaited<ReturnType<typeof readClaudeImage>> };
  readWaits: {
    args: [files: readonly ClaudeWaitFile[], nowMs?: number];
    value: Record<string, ActivityWaitItem[]>;
  };
};
export type HistoryRequest = {
  [K in keyof HistoryRequests]: { requestId: number; method: K; args: HistoryRequests[K]['args'] };
}[keyof HistoryRequests];
export type HistoryReply = { requestId: number } & (
  | { ok: true; value: HistoryRequests[keyof HistoryRequests]['value'] }
  | { ok: false; error: ErrorInfo }
);
export type HistoryWorkerMessage = HistoryReply | { diagnostic: unknown };

function errorInfo({ code, message, status }: PierError): ErrorInfo {
  return { code, message, status };
}

if (!parentPort || typeof workerData !== 'string' || process.env.CLAUDE_CONFIG_DIR !== workerData)
  throw new Error('Missing the isolated transcript profile');
const profile: string = workerData;
const port = parentPort;
channel('ai-pier.claude.history').subscribe((diagnostic) => {
  port.postMessage({ diagnostic } satisfies HistoryWorkerMessage);
});
const methods = {
  async list() {
    const { sessions, conflict } = await listClaudeSessions(profile);
    return { sessions, ...(conflict && { conflict: errorInfo(conflict) }) };
  },
  lookup: (id: string, newInputId?: string) => findClaudeSession(profile, id, newInputId),
  read: (
    id: string,
    selection?: number | HistoryObservationRequest,
    readOptions?: ClaudeHistoryReadOptions,
  ) => readClaudeHistory(profile, id, selection, readOptions),
  page: (id: string, request: PageRequest) => readClaudeHistoryPage(profile, id, request),
  openTurn: (id: string) => readClaudeOpenTurn(profile, id),
  terminals: (id: string, baselineBytes: number) => readClaudeTerminals(profile, id, baselineBytes),
  image: (id: string, key: string) => readClaudeImage(profile, id, key),
  readWaits: (files: readonly ClaudeWaitFile[], nowMs?: number) => readWaitItemsBatch(files, nowMs),
};
port.on('message', async (request: HistoryRequest) => {
  const { requestId } = request;
  try {
    let value: HistoryRequests[keyof HistoryRequests]['value'];
    switch (request.method) {
      case 'list':
        value = await methods.list();
        break;
      case 'lookup':
        value = await methods.lookup(...request.args);
        break;
      case 'read':
        value = await methods.read(...request.args);
        break;
      case 'page':
        value = await methods.page(...request.args);
        break;
      case 'openTurn':
        value = await methods.openTurn(...request.args);
        break;
      case 'terminals':
        value = await methods.terminals(...request.args);
        break;
      case 'image':
        value = await methods.image(...request.args);
        break;
      case 'readWaits':
        value = await methods.readWaits(...request.args);
        break;
    }
    port.postMessage({ requestId, ok: true, value } satisfies HistoryReply);
  } catch (error) {
    const failure =
      error instanceof PierError
        ? errorInfo(error)
        : {
            code: 'source_unavailable',
            message: '无法读取原生会话记录',
            status: 502,
          };
    port.postMessage({ requestId, ok: false, error: failure } satisfies HistoryReply);
  }
});
