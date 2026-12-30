import { PierError, type NativeChange } from '@ai-pier/core';
import type { DshAcpClient } from './acp-client.ts';
import { settlePromptSuccess } from './live-controls.ts';
import type { LiveSessionState, LiveTurnState } from './live-projection.ts';

/** Default inactivity timeout before reaping an idle DSH ACP subprocess (5 minutes). */
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 5_000;

export interface IdleReaperOptions {
  /** Idle timeout in milliseconds. Values <= 0 disable automatic reaping. */
  readonly timeoutMs: number;
  /** Guard evaluated right before reaping; must return true only when completely idle. */
  readonly canReap: () => boolean;
  /** Async cleanup callback invoked when the idle timer expires and `canReap()` is true. */
  readonly onReap: () => Promise<void>;
}

/**
 * Single-shot, unref'd idle timer for reclaiming quiescent DSH ACP child processes
 * without periodic polling or interrupting active turns / pending approvals.
 */
export class DshIdleReaper {
  private readonly timeoutMs: number;
  private readonly canReap: () => boolean;
  private readonly onReap: () => Promise<void>;
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(options: IdleReaperOptions) {
    this.timeoutMs = options.timeoutMs;
    this.canReap = options.canReap;
    this.onReap = options.onReap;
  }

  get isScheduled(): boolean {
    return this.timer !== undefined;
  }

  cancel(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  schedule(): void {
    this.cancel();
    if (this.disposed || this.timeoutMs <= 0) return;
    if (!this.canReap()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || !this.canReap()) return;
      void this.onReap().catch((error: unknown) => {
        process.emitWarning(`DSH idle subprocess reap failed: ${String(error)}`, {
          code: 'DSH_ACP',
        });
      });
    }, this.timeoutMs);
    this.timer.unref();
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }
}

/**
 * Tracks all in-flight quiescent ACP client reap tasks across generations so `close()`
 * awaits every draining subprocess and late callbacks from retired clients are ignored.
 */
export class ReapingClientTracker {
  private readonly clients = new WeakSet<DshAcpClient>();
  private readonly inFlight = new Set<Promise<void>>();

  track(client: DshAcpClient, task: Promise<void>): Promise<void> {
    this.clients.add(client);
    const tracked = task.finally(() => {
      this.inFlight.delete(tracked);
    });
    this.inFlight.add(tracked);
    return tracked;
  }

  isReaping(client: DshAcpClient): boolean {
    return this.clients.has(client);
  }

  async waitAll(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }
}

/**
 * Gracefully close all activated sessions on a quiescent ACP client and terminate its subprocess,
 * marking sessions inactive so future sends transparently reconnect and resume.
 */
export async function reapQuiescentClient(
  client: DshAcpClient,
  sessions: Iterable<LiveSessionState>,
): Promise<void> {
  const toClose: string[] = [];
  for (const session of sessions) {
    if (session.activatedOnClient) {
      session.activatedOnClient = false;
      toClose.push(session.nativeId);
    }
  }
  if (!client.isClosed) {
    for (const nativeId of toClose) {
      await client.closeSession(nativeId).catch((error: unknown) => {
        process.emitWarning(`DSH idle session/close failed: ${String(error)}`, {
          code: 'DSH_ACP',
        });
      });
    }
  }
  await client.close();
}

export async function interruptActiveTurn(params: {
  client: DshAcpClient;
  session: LiveSessionState;
  turn: LiveTurnState;
  timeoutMs: number | undefined;
  publish: (change: NativeChange) => void;
}): Promise<void> {
  const { client, session, turn, publish } = params;
  turn.cancelling = true;
  for (const pending of turn.approvals.values()) {
    pending.resolve({ outcome: { outcome: 'cancelled' } });
  }
  turn.approvals.clear();
  client.cancelSession(session.nativeId, turn.promptRequestId);

  const timeoutMs = params.timeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      turn.completion,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (timedOut && session.activeTurn === turn && turn.status === 'running') {
    const settledTurnId = settlePromptSuccess(session, turn, 'cancelled', publish);
    session.busy = false;
    publish({ nativeId: session.nativeId, scope: 'session', changedTurn: settledTurnId });
    await client.close();
    throw new PierError(
      'interrupt_timeout',
      '等待 DeepSeek Harness 中断确认超时，已终止无响应子进程。',
      504,
    );
  }
}

export async function teardownLiveSessions(
  activeClient: DshAcpClient | undefined,
  sessions: Iterable<LiveSessionState>,
): Promise<void> {
  for (const session of sessions) {
    const turn = session.activeTurn;
    if (turn) {
      for (const pending of turn.approvals.values()) {
        pending.resolve({ outcome: { outcome: 'cancelled' } });
      }
      turn.approvals.clear();
      turn.resolveCompletion();
    }
    if (activeClient && !activeClient.isClosed && session.activatedOnClient) {
      await activeClient.closeSession(session.nativeId).catch((error: unknown) => {
        process.emitWarning(`DSH session/close during teardown failed: ${String(error)}`, {
          code: 'DSH_ACP',
        });
      });
    }
  }
}
