import { channel } from 'node:diagnostics_channel';
import { realpath } from 'node:fs/promises';
import type { Thread } from './protocol.ts';

const diagnostics = channel('ai-pier.codex.observation');
const RECONCILE_BATCH_SIZE = 8;

function statusPriority(type: string): number {
  switch (type) {
    case 'active':
      return 3;
    case 'idle':
      return 2;
    case 'systemError':
      return 1;
    default:
      return 0;
  }
}

function validRecencyAt(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function mergeOptionalRecencyAt(
  primary: number | null | undefined,
  secondary: number | null | undefined,
): number | null | undefined {
  const a = validRecencyAt(primary);
  const b = validRecencyAt(secondary);
  if (a !== undefined && b !== undefined) return Math.max(a, b);
  if (a !== undefined) return a;
  if (b !== undefined) return b;
  return primary !== undefined ? primary : secondary;
}

function preserveGroupMetadata(primary: Thread, samePathCandidates: readonly Thread[]): Thread {
  let section = primary.section;
  let projectId = primary.projectId;
  let recencyAt = primary.recencyAt;
  // Resolve each group field independently by freshness (newest updatedAt, then later observation).
  // A newer explicit `null` (ungrouped) blocks any older grouped snapshot from backfilling it.
  if (section === undefined || projectId === undefined || validRecencyAt(recencyAt) === undefined) {
    const orderedByFreshness = samePathCandidates
      .map((candidate, index) => ({ candidate, index }))
      .sort((a, b) => b.candidate.updatedAt - a.candidate.updatedAt || b.index - a.index);
    for (const { candidate } of orderedByFreshness) {
      if (section === undefined && candidate.section !== undefined) section = candidate.section;
      if (projectId === undefined && candidate.projectId !== undefined)
        projectId = candidate.projectId;
      recencyAt = mergeOptionalRecencyAt(recencyAt, candidate.recencyAt);
      if (
        section !== undefined &&
        projectId !== undefined &&
        validRecencyAt(recencyAt) !== undefined
      ) {
        break;
      }
    }
  }
  if (
    section === primary.section &&
    projectId === primary.projectId &&
    recencyAt === primary.recencyAt
  ) {
    return primary;
  }
  return {
    ...primary,
    ...(section !== undefined && { section }),
    ...(projectId !== undefined && { projectId }),
    ...(recencyAt !== undefined && { recencyAt }),
  };
}

function pickPreferredThread(candidates: readonly Thread[]): Thread {
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (candidate.updatedAt !== best.updatedAt) {
      if (candidate.updatedAt > best.updatedAt) best = candidate;
      continue;
    }
    const candidateRank = statusPriority(candidate.status.type);
    const bestRank = statusPriority(best.status.type);
    if (candidateRank !== bestRank) {
      if (candidateRank > bestRank) best = candidate;
      continue;
    }
    const candidateNamed = Boolean(candidate.name?.trim());
    const bestNamed = Boolean(best.name?.trim());
    if (candidateNamed !== bestNamed) {
      if (candidateNamed) best = candidate;
      continue;
    }
    const candidatePreview = Boolean(candidate.preview.trim());
    const bestPreview = Boolean(best.preview.trim());
    if (candidatePreview !== bestPreview) {
      if (candidatePreview) best = candidate;
      continue;
    }
    // Same updatedAt, status, and metadata completeness: prefer the later observation
    // so an explicit `null` group clear on a later snapshot is never overridden.
    best = candidate;
  }
  return preserveGroupMetadata(best, candidates);
}

function hasConflictingPaths(candidates: readonly Thread[]): boolean {
  const paths = new Set<string | null>();
  for (const candidate of candidates) {
    paths.add(candidate.path ?? null);
    if (paths.size > 1) return true;
  }
  return false;
}

async function canonicalPath(filePath: string): Promise<string | undefined> {
  try {
    return await realpath(filePath);
  } catch (error) {
    if (
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')
    ) {
      return undefined;
    }
    throw error;
  }
}

async function findMatchingPathCandidate(
  candidates: readonly Thread[],
  authoritativePath: string | null | undefined,
): Promise<Thread | undefined> {
  if (!authoritativePath) {
    const pathless = candidates.filter((candidate) => !candidate.path);
    return pathless.length ? pickPreferredThread(pathless) : undefined;
  }
  const exact = candidates.filter((candidate) => candidate.path === authoritativePath);
  if (exact.length) return pickPreferredThread(exact);

  const canonicalAuth = await canonicalPath(authoritativePath);
  if (!canonicalAuth) return undefined;
  const matched: Thread[] = [];
  for (const candidate of candidates) {
    if (!candidate.path) continue;
    const candidateCanonical = await canonicalPath(candidate.path);
    if (candidateCanonical === canonicalAuth) matched.push(candidate);
  }
  return matched.length ? pickPreferredThread(matched) : undefined;
}

/**
 * Converge duplicate thread IDs from `thread/list` (e.g. reconcile filesystem scans seeing
 * rotated/duplicate rollout files for one thread, or multi-page pagination overlap) into a
 * unique set aligned with Codex's authoritative `thread/read` resolution.
 */
export async function reconcileListedThreads(
  threads: readonly Thread[],
  resolveAuthoritative: (nativeId: string) => Promise<Thread | undefined>,
): Promise<Thread[]> {
  const grouped = new Map<string, Thread[]>();
  for (const entry of threads) {
    const bucket = grouped.get(entry.id);
    if (bucket) bucket.push(entry);
    else grouped.set(entry.id, [entry]);
  }

  const conflictIds: string[] = [];
  let duplicateIds = 0;
  for (const [id, candidates] of grouped) {
    if (candidates.length > 1) {
      if (candidates.every((candidate) => candidate.ephemeral)) continue;
      duplicateIds++;
      if (hasConflictingPaths(candidates)) conflictIds.push(id);
    }
  }

  if (duplicateIds > 0) {
    diagnostics.publish({
      stage: 'list-dedup',
      duplicateIds,
      pathConflicts: conflictIds.length,
    });
  }

  const authoritativeById = new Map<string, Thread | undefined>();
  for (let i = 0; i < conflictIds.length; i += RECONCILE_BATCH_SIZE) {
    const batch = conflictIds.slice(i, i + RECONCILE_BATCH_SIZE);
    const resolved = await Promise.all(
      batch.map(async (id) => ({ id, thread: await resolveAuthoritative(id) })),
    );
    for (const item of resolved) authoritativeById.set(item.id, item.thread);
  }

  const result: Thread[] = [];
  for (const [id, candidates] of grouped) {
    if (candidates.length === 1) {
      if (!candidates[0].ephemeral) result.push(candidates[0]);
      continue;
    }

    if (authoritativeById.has(id)) {
      const authoritative = authoritativeById.get(id);
      if (!authoritative || authoritative.ephemeral) continue;
      const matched = await findMatchingPathCandidate(candidates, authoritative.path);
      if (matched) {
        const mergedRecencyAt = mergeOptionalRecencyAt(authoritative.recencyAt, matched.recencyAt);
        result.push({
          ...matched,
          ...authoritative,
          updatedAt: Math.max(matched.updatedAt, authoritative.updatedAt),
          ...(mergedRecencyAt !== undefined && { recencyAt: mergedRecencyAt }),
          name: authoritative.name ?? matched.name,
          preview: authoritative.preview || matched.preview,
          section: authoritative.section !== undefined ? authoritative.section : matched.section,
          projectId:
            authoritative.projectId !== undefined ? authoritative.projectId : matched.projectId,
        });
      } else {
        // Conflicting-path candidates must never backfill group metadata onto an authoritative thread.
        result.push(authoritative);
      }
      continue;
    }

    const persistent = candidates.filter((candidate) => !candidate.ephemeral);
    if (persistent.length) result.push(pickPreferredThread(persistent));
  }

  return result;
}

/**
 * Merge Codex's authoritative state-DB scan (`useStateDbOnly: true`) with the
 * filesystem reconcile scan. State-DB entries win on every shared thread ID so
 * `reconcile` never reverts migrated `cwd` or authoritative `updatedAt` back to
 * stale rollout-header values, while DB-only threads survive and unindexed
 * disk-only threads are preserved without ping-ponging across scans.
 */
export async function mergeReconciledThreads(
  indexedThreads: readonly Thread[],
  diskThreads: readonly Thread[],
  resolveAuthoritative: (nativeId: string) => Promise<Thread | undefined>,
): Promise<Thread[]> {
  const uniqueIndexed = await reconcileListedThreads(indexedThreads, resolveAuthoritative);
  const diskPathById = new Map<string, string>();
  for (const entry of diskThreads) {
    if (entry.path && !diskPathById.has(entry.id)) {
      diskPathById.set(entry.id, entry.path);
    }
  }
  const hydratedIndexed = uniqueIndexed.map((entry) => {
    if (entry.path) return entry;
    const diskPath = diskPathById.get(entry.id);
    return diskPath ? { ...entry, path: diskPath } : entry;
  });
  const indexedIds = new Set(indexedThreads.map((entry) => entry.id));
  const unindexedDisk = diskThreads.filter((entry) => !indexedIds.has(entry.id));
  if (unindexedDisk.length === 0) return hydratedIndexed;
  const uniqueUnindexed = await reconcileListedThreads(unindexedDisk, resolveAuthoritative);
  return [...hydratedIndexed, ...uniqueUnindexed];
}
