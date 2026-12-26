import { resolve as resolvePath } from 'node:path';
import { PierError, type Activity, type NativeSession, type PierMcpAccess } from '@ai-pier/core';
import {
  acpSessionInitResult,
  acpSessionListResult,
  buildSnapshotFromAcpUpdates,
  decodeAcp,
  extractAdditionalDirectories,
  normalizeTimestamp,
  toAcpMcpServers,
  type AcpRpc,
  type AcpSessionInitResult,
  type NegotiatedAcpCapabilities,
} from './core.ts';
import type { AcpLocatorRecord, AcpLocatorStore } from './locator.ts';
import type { AcpManagedStore } from './managed-store.ts';
import { coldSummary, summary, type ManagedSession } from './session.ts';

export interface ListSessionsDeps<Tier extends string> {
  label: string;
  source: string;
  locators: AcpLocatorStore;
  store: AcpManagedStore;
  liveRpcs: ReadonlyMap<Tier, AcpRpc>;
  openRpc: (tier?: Tier) => Promise<AcpRpc>;
  tierFor: (access?: PierMcpAccess) => Tier;
  accessFor: (nativeId: string) => PierMcpAccess | undefined;
  mcpParams: (
    access?: PierMcpAccess,
    scope?: { nativeId?: string },
  ) => { mcpServers: ReturnType<typeof toAcpMcpServers> };
  getCapabilities: () => NegotiatedAcpCapabilities | undefined;
  hasInitConfig: () => boolean;
  recordConfig: (config: AcpSessionInitResult, entry?: ManagedSession) => void;
}

export async function probeColdAcpRecord<Tier extends string>(
  deps: ListSessionsDeps<Tier>,
  record: AcpLocatorRecord,
): Promise<NativeSession & { activity: Activity }> {
  const { publicNativeId: nativeId, rawSessionId: sessionId, cwd } = record;
  const extraDirs = record.additionalDirectories.filter(
    (dir) => !cwd || resolvePath(dir) !== resolvePath(cwd),
  );
  if (extraDirs.length > 0) {
    throw new PierError(
      'session_additional_directories_unsupported',
      '该原生 ACP 会话包含未在 Pier 授权范围内的附加目录，已拒绝恢复以避免清空原会话的目录配置。',
      409,
    );
  }
  const access = deps.accessFor(nativeId);
  const rpc = await deps.openRpc(deps.tierFor(access));
  const cached = deps.store.getProbed(rpc, sessionId);
  if (cached) return cached;
  try {
    const loaded = await deps.store.runSingleFlightLoad(rpc, sessionId, async () => {
      const raw = await rpc.request(
        'session/load',
        { sessionId, cwd, ...deps.mcpParams(access, { nativeId }) },
        { timeoutMs: 25_000 },
      );
      const result = decodeAcp(acpSessionInitResult, raw, 'session/load');
      if (result.sessionId && result.sessionId !== sessionId)
        throw new PierError('source_identity_mismatch', '原生会话身份不一致。', 502);
      return result;
    });
    if (!deps.hasInitConfig()) deps.recordConfig(loaded.result);
    const replayedTitle =
      buildSnapshotFromAcpUpdates(nativeId, loaded.replay)
        .messages.find((m) => m.role === 'user')
        ?.text.slice(0, 100) ?? '';
    const title = loaded.title || record.title || replayedTitle;
    const updatedAt =
      loaded.updatedAt && (!record.updatedAt || loaded.updatedAt > record.updatedAt)
        ? loaded.updatedAt
        : record.updatedAt;
    if ((title && title !== record.title) || (updatedAt && updatedAt !== record.updatedAt)) {
      deps.locators.updateMetadata(deps.source, nativeId, {
        ...(title && { title }),
        ...(updatedAt && { updatedAt }),
      });
    }
    const probed = coldSummary(nativeId, cwd, title, updatedAt ?? normalizeTimestamp(null));
    deps.store.rememberProbed(rpc, sessionId, probed);
    return probed;
  } catch (error) {
    if (error instanceof PierError && error.code === 'session_not_found') {
      deps.store.forget(sessionId, nativeId);
    }
    throw error;
  }
}

export async function listAcpSessions<Tier extends string>(
  deps: ListSessionsDeps<Tier>,
  reportIssue?: (error: PierError) => void,
): Promise<Array<NativeSession & { activity: Activity }>> {
  let rpc: AcpRpc;
  try {
    rpc = await deps.openRpc(deps.tierFor(undefined));
  } catch (error) {
    // Optional CLI missing is P2: keep locally registered sessions and report
    // a gentle warning instead of failing the whole source.
    if (error instanceof PierError && error.code === 'cli_not_installed') {
      reportIssue?.(error);
      return deps.locators
        .listBySource(deps.source)
        .map((record) => deps.store.summarizeCold(record));
    }
    throw error;
  }
  const capabilities = deps.getCapabilities();
  const managed = deps.store.cache;
  const found = new Map<string, NativeSession & { activity: Activity }>();
  if (capabilities?.supportsListSessions) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const raw = await rpc.request('session/list', cursor ? { cursor } : {}, {
        timeoutMs: 15_000,
      });
      const page = decodeAcp(acpSessionListResult, raw, 'session/list');
      for (const item of page.sessions) {
        const cwd = item.cwd || deps.locators.findByRawId(deps.source, item.sessionId)?.cwd || '';
        const additionalDirs = extractAdditionalDirectories(item);
        const record = deps.locators.register(deps.source, item.sessionId, cwd, additionalDirs, {
          title: item.title,
          updatedAt: item.updatedAt,
        });
        found.set(item.sessionId, deps.store.summarizeListed(record, item, capabilities));
      }
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
      if (seen.has(cursor)) {
        const err = new PierError('acp_protocol', `${deps.label} 返回了重复的分页游标。`, 502);
        if (!reportIssue) throw err;
        reportIssue(err);
        break;
      }
      seen.add(cursor);
    } while (cursor);
    for (const [id, entry] of managed) if (entry.rpc) found.set(id, summary(entry));
  } else {
    for (const record of deps.locators.listBySource(deps.source)) {
      const live = managed.peek(record.rawSessionId);
      const expectedRpc = deps.liveRpcs.get(deps.tierFor(deps.accessFor(record.publicNativeId)));
      if (live?.rpc && live.rpc === expectedRpc) {
        found.set(record.rawSessionId, summary(live));
        continue;
      }
      if (capabilities?.supportsLoadSession) {
        try {
          found.set(record.rawSessionId, await probeColdAcpRecord(deps, record));
        } catch (error) {
          if (error instanceof PierError && error.code === 'session_not_found') continue;
          if (
            error instanceof PierError &&
            ['acp_auth_required', 'acp_disconnected', 'acp_unavailable'].includes(error.code)
          ) {
            throw error;
          }
          if (!reportIssue) throw error;
          reportIssue(
            error instanceof PierError
              ? error
              : new PierError('acp_protocol', `${deps.label} 恢复部分会话失败。`, 502),
          );
        }
      } else if (capabilities?.supportsResumeSession) {
        found.set(record.rawSessionId, deps.store.summarizeCold(record, capabilities));
      }
    }
  }
  return Array.from(found.values());
}
