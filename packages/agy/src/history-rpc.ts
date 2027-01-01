import { PierError, type SessionMcpProvider } from '@ai-pier/core';
import { toPreWriteRuntimeUnavailable } from './disconnect-errors.ts';
import {
  acpSessionInitResult,
  acpSessionListResult,
  agyFullAccessModeId,
  decodeAcp,
  toAcpMcpServers,
  type AcpSessionUpdate,
} from './protocol.ts';
import {
  buildSnapshotFromAcpUpdates,
  normalizeTimestamp,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import type { ManagedSession, RecordAcpModels, RunReadOnlyRpc } from './session.ts';
import type { AgyRpc } from './transport.ts';

interface HistoryRpcContext {
  mcp?: SessionMcpProvider;
  managed: ReadonlyMap<string, ManagedSession>;
  replayCaptures: Map<string, AcpSessionUpdate[]>;
  runReadOnlyRpc: RunReadOnlyRpc;
  tryLeaseRpc: (rpc: AgyRpc) => (() => void) | undefined;
  recordSessionOpen: (rpc: AgyRpc) => void;
  unloadSession: (entry: ManagedSession) => Promise<void>;
  recordAcpModels: RecordAcpModels;
}

export function createHistoryRpc({
  mcp,
  managed,
  replayCaptures,
  runReadOnlyRpc,
  tryLeaseRpc,
  recordSessionOpen,
  unloadSession,
  recordAcpModels,
}: HistoryRpcContext) {
  const replayReads = new Map<string, Promise<TranscriptSnapshot>>();

  async function listFromRpc(): Promise<StoredSession[]> {
    return runReadOnlyRpc(false, async (rpc) => {
      const sessions: StoredSession[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const raw = await rpc.request('session/list', cursor ? { cursor } : {}, {
          timeoutMs: 15_000,
        });
        const page = decodeAcp(acpSessionListResult, raw, 'session/list');
        for (const item of page.sessions) {
          sessions.push({
            nativeId: item.sessionId,
            title: (item.title ?? '').trim(),
            cwd: item.cwd,
            updatedAt: normalizeTimestamp(item.updatedAt),
          });
        }
        cursor = page.nextCursor ?? undefined;
        if (cursor) {
          if (seenCursors.has(cursor)) {
            throw new PierError('agy_protocol', 'Agy CLI 返回了重复的分页游标。', 502);
          }
          seenCursors.add(cursor);
        }
      } while (cursor);
      return sessions;
    });
  }

  async function loadReplaySnapshot(nativeId: string, cwd: string): Promise<TranscriptSnapshot> {
    const inFlight = replayReads.get(nativeId);
    if (inFlight) return inFlight;

    const task = (async () => {
      const entry = managed.get(nativeId);
      const wasLoaded = entry?.loaded === true && Boolean(entry.rpc && !entry.rpc.closed);
      const preferBypass = Boolean(
        entry?.skipPermissions || entry?.preferredMode === agyFullAccessModeId,
      );
      const runReplay = async (rpc: AgyRpc, keepLoaded: boolean) => {
        const replayMcp =
          keepLoaded && entry?.mcpAccess && mcp
            ? toAcpMcpServers(mcp.servers(entry.mcpAccess))
            : [];
        const updates: AcpSessionUpdate[] = [];
        replayCaptures.set(nativeId, updates);
        try {
          const raw = await rpc.request(
            'session/load',
            { sessionId: nativeId, cwd, mcpServers: replayMcp },
            { timeoutMs: 25_000 },
          );
          recordSessionOpen(rpc);
          const init = decodeAcp(acpSessionInitResult, raw, 'session/load');
          // Avoid clobbering an unloaded session's remembered preferredMode with a cold replay's default mode.
          recordAcpModels(init, keepLoaded ? entry : undefined);
        } finally {
          replayCaptures.delete(nativeId);
        }
        if (!keepLoaded && !entry?.activeTurn) {
          try {
            await rpc.request('session/close', { sessionId: nativeId }, { timeoutMs: 5_000 });
          } catch {
            // Ignore close error after read-only replay.
          }
        }
        return buildSnapshotFromAcpUpdates(nativeId, updates);
      };
      if (wasLoaded && entry?.rpc) {
        const release = tryLeaseRpc(entry.rpc);
        if (release) {
          try {
            return await runReplay(entry.rpc, true);
          } catch (error) {
            throw toPreWriteRuntimeUnavailable(error);
          } finally {
            release();
          }
        }
        if (!entry.activeTurn && entry.pendingApprovals.size === 0) {
          await unloadSession(entry);
        }
      }
      return runReadOnlyRpc(preferBypass, (rpc) => runReplay(rpc, false));
    })().finally(() => {
      replayReads.delete(nativeId);
    });
    replayReads.set(nativeId, task);
    return task;
  }

  return { listFromRpc, loadReplaySnapshot };
}
