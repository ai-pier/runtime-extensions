import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  normalizeWaiting,
  type Access,
  type Activity,
  type ActivityWaitItem,
  type NativeSession,
} from '@ai-pier/core';
import { findExecutableOnPath } from './executable.ts';

const exec = promisify(execFile);

export interface ExecutableProbeOptions {
  /** Inject the target platform so Windows resolution is testable across hosts. */
  platform?: NodeJS.Platform;
}

/**
 * Cheap executable presence check (PATH scan / absolute path) without spawning
 * the CLI. A missing binary is the canonical optional-capability signal.
 */
export async function executablePresent(
  command: string,
  env: NodeJS.ProcessEnv,
  options: ExecutableProbeOptions = {},
): Promise<boolean> {
  const win32 = (options.platform ?? process.platform) === 'win32';
  return Boolean(await findExecutableOnPath(command, env, win32));
}
export interface Registration {
  sessionId: string;
  pid?: number;
  startedAt?: number;
}
export type Inventory =
  | { sessions: Map<string, Registration[]>; reportsStatus: boolean }
  | { reason: string };

/** The CLI excludes stale registrations. Never use a leftover PID file to infer ownership. */
export async function activeClaudeInventory(
  cli: string,
  env: NodeJS.ProcessEnv,
): Promise<Inventory> {
  try {
    const { stdout } = await exec(cli, ['agents', '--json'], {
      env,
      timeout: 8_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const rows: unknown = JSON.parse(stdout);
    if (!Array.isArray(rows) || rows.some((row) => typeof row?.sessionId !== 'string')) {
      return { reason: '当前 Claude CLI 无法确认原会话的运行状态' };
    }
    const sessions = new Map<string, Registration[]>();
    for (const row of rows) {
      const registrations = sessions.get(row.sessionId);
      if (registrations) registrations.push(row);
      else sessions.set(row.sessionId, [row]);
    }
    return { sessions, reportsStatus: true };
  } catch {
    return {
      reason: '无法通过 claude agents --json 确认会话归属，请检查 Claude Code 的安装与版本',
    };
  }
}

function missingFile(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

const nativeStates: Readonly<Partial<Record<string, Activity['state']>>> = {
  busy: 'running',
  idle: 'idle',
  shell: 'idle',
  waiting: 'waiting-input',
};

/** The installed native writer owns these small registrations and may remove one between notification and read. */
export async function readRegistration(profile: string, pid: number, strict = false) {
  try {
    const file = await open(
      join(profile, 'sessions', pid + '.json'),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size > 65_536)
        throw new Error('Invalid process registration');
      const data = JSON.parse(await file.readFile('utf8'));
      if (data?.pid !== pid || typeof data.sessionId !== 'string')
        throw new Error('Invalid process registration');
      return data as Registration & { status?: string; statusUpdatedAt?: number };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (strict && !missingFile(error)) throw error;
  }
}

export async function sessionActivity(
  profile: string,
  inventory: Inventory,
  nativeId: string,
  readOpenTurn?: () => Promise<
    { startedAt: string; changedAt: string; compacted?: true } | undefined
  >,
): Promise<Activity> {
  if ('reason' in inventory) return { state: 'unknown' };
  const registrations = inventory.sessions.get(nativeId);
  if (!registrations) return { state: 'idle' };
  if (registrations.length !== 1) return { state: 'unknown' };
  const [{ pid, startedAt }] = registrations;
  if (
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !Number.isSafeInteger(startedAt)
  ) {
    return { state: 'unknown' };
  }
  if (!inventory.reportsStatus) {
    const turn = await readOpenTurn?.();
    // A live owner and its unclosed native turn remain active across long
    // model or tool waits. Only a terminal native event closes the turn.
    if (turn && Date.parse(turn.startedAt) >= Number(startedAt)) {
      return { state: 'running', ...(!turn.compacted && { since: turn.startedAt }) };
    }
    return { state: 'unknown' };
  }
  const registration = await readRegistration(profile, pid);
  if (
    registration?.sessionId !== nativeId ||
    registration.startedAt !== startedAt ||
    !registration.status
  ) {
    return { state: 'unknown' };
  }
  const state = Object.hasOwn(nativeStates, registration.status)
    ? nativeStates[registration.status]
    : undefined;
  if (!state) return { state: 'unknown' };
  const ms = registration.statusUpdatedAt;
  const since =
    typeof ms === 'number' && ms > 0 && Number.isFinite(new Date(ms).getTime())
      ? new Date(ms).toISOString()
      : undefined;
  return { state, ...(since && { since }) };
}

export async function sessionAccess(
  inventory: Inventory,
  session: NativeSession,
  retained?: { pid: number | undefined; ready: boolean; activeTurnId?: string },
): Promise<Access> {
  if (
    !isAbsolute(session.cwd) ||
    !(await stat(session.cwd).catch(() => undefined))?.isDirectory()
  ) {
    return { mode: 'read-only', reason: '原项目目录不可用，当前仅可查看历史' };
  }
  if ('reason' in inventory) return { mode: 'read-only', reason: inventory.reason };
  const registrations = inventory.sessions.get(session.nativeId);
  if (retained?.activeTurnId && retained.pid && !registrations) return { mode: 'reply' };
  if (
    (retained?.ready || retained?.activeTurnId) &&
    retained.pid &&
    registrations?.length === 1 &&
    registrations[0].pid === retained.pid
  )
    return { mode: 'reply' };
  if (registrations || retained) {
    return {
      mode: 'read-only',
      reasonCode: 'session_in_use',
      reason: '会话正在被原生客户端使用。请等待当前执行结束，或退出原会话后续聊。',
    };
  }
  return { mode: 'reply' };
}

/**
 * Tolerance for clock skew / JSONL flush jitter between a live process
 * registration's `startedAt` and background wait timestamps emitted right
 * around process startup.
 */
export const WAIT_PROCESS_START_TOLERANCE_MS = 5_000;

export interface LiveWaitingOwnership {
  inFlight: boolean;
  hasRetained: boolean;
}

function earliestLiveStartMs(registrations: readonly Registration[]): number | undefined {
  let earliest: number | undefined;
  for (const registration of registrations) {
    const startedAt = registration.startedAt;
    if (typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt <= 0) {
      return undefined;
    }
    earliest = earliest === undefined ? startedAt : Math.min(earliest, startedAt);
  }
  return earliest;
}

/**
 * Project transcript-scanned wait items against live process ownership.
 *
 * In Claude Code and Claude-compatible CLIs, background Bash tasks, subagents,
 * and session timers live inside the owning CLI process. Once that process
 * exits, any unclosed wait left in historical JSONL is dead:
 * - Inventory probe unavailable (`'reason' in inventory`): fail-safe, retain
 *   normalized waits because process liveness cannot be confirmed.
 * - Inventory available, no live PID registration, not `inFlight`, and no
 *   retained writer: process is dead -> drop all historical waits.
 * - Live PID registration(s) present with valid `startedAt`: filter out stale
 *   waits from earlier exited processes (`since < earliestStartedAt - 5_000`)
 *   while keeping waits without `since` or started within this process lifetime.
 */
export function resolveLiveWaiting(
  waits: readonly ActivityWaitItem[] | undefined,
  inventory: Inventory,
  nativeId: string,
  ownership: LiveWaitingOwnership,
): ActivityWaitItem[] | undefined {
  const normalized = normalizeWaiting(waits);
  if (!normalized) return undefined;
  if ('reason' in inventory) return normalized;

  const registrations = inventory.sessions.get(nativeId);
  const hasLiveRegistration = Boolean(registrations && registrations.length > 0);
  if (!hasLiveRegistration && !ownership.inFlight && !ownership.hasRetained) {
    return undefined;
  }
  if (!hasLiveRegistration || !registrations) return normalized;

  const earliestStart = earliestLiveStartMs(registrations);
  if (earliestStart === undefined) return normalized;

  const cutoff = earliestStart - WAIT_PROCESS_START_TOLERANCE_MS;
  const live = normalized.filter((item) => {
    if (!item.since) return true;
    const sinceMs = Date.parse(item.since);
    return !Number.isFinite(sinceMs) || sinceMs >= cutoff;
  });
  return live.length > 0 ? live : undefined;
}

/**
 * Fork launches a fresh Claude process against the same transcript and directory
 * without touching the original process or its live-session inventory. It stays
 * available across live-owner locks, transient inventory failures, and read-only
 * access gates, while remaining fail-closed for empty transcripts or unreachable
 * working directories.
 */
export async function sessionForkable(
  session: NativeSession,
  hasHistory: boolean,
): Promise<boolean> {
  if (!hasHistory) return false;
  return Boolean(
    isAbsolute(session.cwd) && (await stat(session.cwd).catch(() => undefined))?.isDirectory(),
  );
}
