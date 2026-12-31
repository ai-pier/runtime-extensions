import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  type Dirent,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { LRUCache } from 'lru-cache';

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_UNDELIVERED_SCAN = 64;
const MAX_MESSAGE_JSON_BYTES = 2 * 1024 * 1024;
const MESSAGE_CACHE_MAX = 512;
const MESSAGE_CACHE_TTL_MS = 15 * 60_000;

const BENIGN_FS_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP']);

const BULK_STOP_NOTICE_RE =
  /^(?:\[Notice\]\s+)?All your subagents and background tasks have been stopped\b/i;
const STILL_RUNNING_CONTENT_RE =
  /^\s*Background\s+(?:command|task|workflow)\s+is\s+still\s+running\b/i;
const NOTIFICATION_TIMEOUT_TITLE_RE = /:\s*Notification timeout reached\s*$/i;
const TIMER_EXPIRED_TITLE_RE = /(?:^|:\s*)Timer has expired\s*$/i;
const TERMINAL_TITLE_RE =
  /(?:^|\s)(?:finished|completed|failed|was\s+cancell?ed|cancell?ed|killed)\s*$/i;
const TASK_TERMINAL_CONTENT_RE =
  /Task(?:\s+id)?\s+["']?([0-9A-Za-z][0-9A-Za-z._\-/]*?)["']?\s+(?:was\s+)?(?:finished|completed|canceled|cancelled|failed|killed)\b/gi;
const SHORT_TASK_TERMINAL_CONTENT_RE =
  /^\s*Task\b[\s\S]{0,160}\b(?:was\s+)?(?:finished|completed|canceled|cancelled|failed|killed)\b/i;

interface CachedInboxMessageMeta {
  revision: string;
  isUser: boolean;
  terminalTaskIds: readonly string[];
  isBulkStop: boolean;
}

const messageMetaCache = new LRUCache<string, CachedInboxMessageMeta>({
  max: MESSAGE_CACHE_MAX,
  ttl: MESSAGE_CACHE_TTL_MS,
  updateAgeOnGet: true,
});

export interface UndeliveredInboxReadOptions {
  onError?: (stage: string, error: unknown) => void;
}

export interface NativeUndeliveredInboxSnapshot {
  /** Number of unconsumed native inbox items with `sender === "user"`. */
  undeliveredUserCount: number;
  /** True when at least one unconsumed native inbox item has `sender === "user"`. */
  hasUndeliveredUserMessages: boolean;
  /** Task IDs (`<nativeId>/task-<n>`) with a terminal receipt waiting in `undelivered/`. */
  terminalTaskIds: ReadonlySet<string>;
  /** True when an unconsumed system bulk-stop notice is waiting in `undelivered/`. */
  hasBulkStop: boolean;
}

const EMPTY_INBOX_SNAPSHOT: NativeUndeliveredInboxSnapshot = {
  undeliveredUserCount: 0,
  hasUndeliveredUserMessages: false,
  terminalTaskIds: new Set<string>(),
  hasBulkStop: false,
};

export function clearUndeliveredInboxCache(): void {
  messageMetaCache.clear();
}

function fsErrorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function reportUnexpectedFsError(
  error: unknown,
  onError?: (stage: string, error: unknown) => void,
): void {
  const code = fsErrorCode(error);
  if (code && BENIGN_FS_ERROR_CODES.has(code)) return;
  onError?.('undelivered-inbox', error);
}

/**
 * Verify that every path segment beneath `baseDir` is a real directory with no symlinks.
 */
function verifyRealDirSegments(
  baseDir: string,
  segments: readonly string[],
  onError?: (stage: string, error: unknown) => void,
): string | undefined {
  let current = baseDir;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    } catch (error) {
      reportUnexpectedFsError(error, onError);
      return undefined;
    }
  }
  return current;
}

function readBoundedUtf8(fd: number, maxBytes: number): string | undefined {
  const chunks: Buffer[] = [];
  let total = 0;
  const scratch = Buffer.allocUnsafe(Math.min(8192, maxBytes + 1));
  while (true) {
    const remaining = maxBytes + 1 - total;
    const toRead = Math.min(scratch.length, remaining);
    const bytesRead = readSync(fd, scratch, 0, toRead, null);
    if (bytesRead <= 0) break;
    total += bytesRead;
    if (total > maxBytes) return undefined;
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  if (total === 0) return '';
  return Buffer.concat(chunks, total).toString('utf8');
}

function readRegularMessageJson(
  filePath: string,
  expectedDev: bigint,
  expectedIno: bigint,
  reverifyParents: () => boolean,
  onError?: (stage: string, error: unknown) => void,
): string | undefined {
  const noFollow = constants.O_NOFOLLOW;
  if (process.platform !== 'win32' && typeof noFollow !== 'number') {
    return undefined;
  }
  const flags = typeof noFollow === 'number' ? constants.O_RDONLY | noFollow : constants.O_RDONLY;
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    reportUnexpectedFsError(error, onError);
    return undefined;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) return undefined;
    if (!reverifyParents()) return undefined;
    if (info.dev !== expectedDev || info.ino !== expectedIno) return undefined;
    if (info.size <= 0n || info.size > BigInt(MAX_MESSAGE_JSON_BYTES)) return undefined;
    return readBoundedUtf8(fd, MAX_MESSAGE_JSON_BYTES);
  } catch (error) {
    reportUnexpectedFsError(error, onError);
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch (closeError) {
      reportUnexpectedFsError(closeError, onError);
    }
  }
}

function isSessionTaskId(nativeId: string, candidate: string): boolean {
  const prefix = `${nativeId}/task-`;
  if (!candidate.startsWith(prefix)) return false;
  return /^\d+$/.test(candidate.slice(prefix.length));
}

/**
 * Inspect only the native message's structural metadata (`sender`, terminal task
 * status, bulk-stop notice) without retaining or logging body text.
 * Returns `undefined` when JSON is incomplete/unparseable so transient writes are not cached.
 */
function classifyNativeInboxMessage(
  rawJson: string,
  nativeId: string,
): Omit<CachedInboxMessageMeta, 'revision'> | undefined {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { isUser: false, terminalTaskIds: [], isBulkStop: false };
    }
    const record = parsed as {
      sender?: unknown;
      content?: unknown;
      renderDetails?: { messageTitle?: unknown };
    };
    const sender = typeof record.sender === 'string' ? record.sender.trim() : '';
    const content = typeof record.content === 'string' ? record.content : '';
    const messageTitle =
      record.renderDetails && typeof record.renderDetails.messageTitle === 'string'
        ? record.renderDetails.messageTitle.trim()
        : '';

    if (sender === 'user') {
      return { isUser: true, terminalTaskIds: [], isBulkStop: false };
    }

    const isSystemSender = sender.toLowerCase() === 'system';
    if (isSystemSender && BULK_STOP_NOTICE_RE.test(content.trimStart())) {
      return { isUser: false, terminalTaskIds: [], isBulkStop: true };
    }

    const isTaskSender = isSessionTaskId(nativeId, sender);
    if (!isSystemSender && !isTaskSender) {
      // Ignore inter-agent or unrelated messages so prose mentioning task IDs never closes tasks.
      return { isUser: false, terminalTaskIds: [], isBulkStop: false };
    }

    const isStillRunningProgress =
      STILL_RUNNING_CONTENT_RE.test(content) || NOTIFICATION_TIMEOUT_TITLE_RE.test(messageTitle);
    if (isStillRunningProgress) {
      return { isUser: false, terminalTaskIds: [], isBulkStop: false };
    }

    const terminalIds = new Set<string>();
    if (content.includes('task-')) {
      for (const match of content.matchAll(TASK_TERMINAL_CONTENT_RE)) {
        const taskId = match[1];
        if (taskId && isSessionTaskId(nativeId, taskId)) {
          terminalIds.add(taskId);
        }
      }
    }

    if (
      isTaskSender &&
      (SHORT_TASK_TERMINAL_CONTENT_RE.test(content) ||
        TIMER_EXPIRED_TITLE_RE.test(messageTitle) ||
        TERMINAL_TITLE_RE.test(messageTitle))
    ) {
      terminalIds.add(sender);
    }

    return {
      isUser: false,
      terminalTaskIds: terminalIds.size > 0 ? [...terminalIds] : [],
      isBulkStop: false,
    };
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * Strictly read-only probe of Antigravity's native unconsumed inbox:
 * `<profile>/brain/<nativeId>/.system_generated/messages/undelivered/<msgId>` (0-byte sentinel)
 * paired with `<profile>/brain/<nativeId>/.system_generated/messages/<msgId>.json`.
 *
 * Classifies unconsumed user input (`sender === "user"`), terminal background task receipts
 * (strictly excluding non-terminal `still running` progress notifications), and system bulk-stop
 * notices. All directory segments and files are symlink-checked and bounded for safety.
 */
export function readNativeUndeliveredInbox(
  profile: string,
  nativeId: string,
  options?: UndeliveredInboxReadOptions,
): NativeUndeliveredInboxSnapshot {
  if (!SAFE_ID_PATTERN.test(nativeId) || basename(nativeId) !== nativeId) {
    return EMPTY_INBOX_SNAPSHOT;
  }
  const profileRoot = resolve(profile);
  const messagesSegments = ['brain', nativeId, '.system_generated', 'messages'] as const;
  const messagesDir = verifyRealDirSegments(profileRoot, messagesSegments, options?.onError);
  if (!messagesDir) return EMPTY_INBOX_SNAPSHOT;
  const undeliveredDir = verifyRealDirSegments(messagesDir, ['undelivered'], options?.onError);
  if (!undeliveredDir) return EMPTY_INBOX_SNAPSHOT;

  let entries: Dirent[];
  try {
    entries = readdirSync(undeliveredDir, { withFileTypes: true });
  } catch (error) {
    reportUnexpectedFsError(error, options?.onError);
    return EMPTY_INBOX_SNAPSHOT;
  }
  if (!entries.length) return EMPTY_INBOX_SNAPSHOT;

  const reverifyParents = () =>
    verifyRealDirSegments(profileRoot, messagesSegments, options?.onError) === messagesDir;

  let scanned = 0;
  let undeliveredUserCount = 0;
  let hasBulkStop = false;
  const terminalTaskIds = new Set<string>();

  for (const entry of entries) {
    if (scanned >= MAX_UNDELIVERED_SCAN) break;
    if (entry.isSymbolicLink() || entry.isDirectory()) continue;
    if (!SAFE_ID_PATTERN.test(entry.name)) continue;
    if (!entry.isFile()) {
      try {
        const entryInfo = lstatSync(join(undeliveredDir, entry.name));
        if (entryInfo.isSymbolicLink() || !entryInfo.isFile()) continue;
      } catch (error) {
        reportUnexpectedFsError(error, options?.onError);
        continue;
      }
    }
    scanned += 1;

    const msgPath = join(messagesDir, `${entry.name}.json`);
    let pathInfo;
    try {
      pathInfo = lstatSync(msgPath, { bigint: true });
    } catch (error) {
      reportUnexpectedFsError(error, options?.onError);
      continue;
    }
    if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) continue;
    if (pathInfo.size <= 0n || pathInfo.size > BigInt(MAX_MESSAGE_JSON_BYTES)) continue;

    const revision = `${pathInfo.dev}:${pathInfo.ino}:${pathInfo.size}:${pathInfo.mtimeNs}:${pathInfo.ctimeNs}`;
    const cacheKey = `${nativeId}\0${msgPath}`;
    let meta: Omit<CachedInboxMessageMeta, 'revision'> | undefined;
    const cached = messageMetaCache.get(cacheKey);
    if (cached && cached.revision === revision) {
      meta = cached;
    } else {
      const rawJson = readRegularMessageJson(
        msgPath,
        pathInfo.dev,
        pathInfo.ino,
        reverifyParents,
        options?.onError,
      );
      if (rawJson === undefined) continue;
      meta = classifyNativeInboxMessage(rawJson, nativeId);
      if (meta === undefined) continue;
      messageMetaCache.set(cacheKey, { revision, ...meta });
    }

    if (meta.isUser) undeliveredUserCount += 1;
    if (meta.isBulkStop) hasBulkStop = true;
    for (const taskId of meta.terminalTaskIds) terminalTaskIds.add(taskId);
  }

  return {
    undeliveredUserCount,
    hasUndeliveredUserMessages: undeliveredUserCount > 0,
    terminalTaskIds,
    hasBulkStop,
  };
}

/**
 * Return `true` only when at least one unconsumed native inbox item has `sender === "user"`,
 * ignoring low-priority system notices, task completion receipts, and inter-agent messages.
 */
export function hasNativeUndeliveredUserMessages(
  profile: string,
  nativeId: string,
  options?: UndeliveredInboxReadOptions,
): boolean {
  return readNativeUndeliveredInbox(profile, nativeId, options).hasUndeliveredUserMessages;
}
