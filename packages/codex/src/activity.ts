import { open, realpath, stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import type { Activity } from '@ai-pier/core';
import { summary, type Thread } from './protocol.ts';
import { heldCodexWriters } from './writer-locks.ts';

const TAIL_BYTES = 96 * 1024;
// Turn-scoped activity becomes stale after twenty minutes.
const WORKING_FRESH_MS = 20 * 60_000;
interface TailFact {
  state: 'open' | 'idle' | 'failed' | 'interrupted';
  at?: string;
  turnId?: string;
  lastActivityAt?: string;
}
export interface CodexActivityObservation {
  activity: Activity;
  writerHeld: boolean;
  activeTurnId?: string;
}
const unknown: Activity = { state: 'unknown' };

export function nativeStatus(t: Thread): Activity | undefined {
  if (t.status.type === 'systemError') return { state: 'failed' };
  if (t.status.type !== 'active') return undefined;
  if (t.status.activeFlags?.includes('waitingOnApproval')) return { state: 'waiting-approval' };
  if (t.status.activeFlags?.includes('waitingOnUserInput')) return { state: 'waiting-input' };
  return { state: 'running' };
}

function tailFact(raw: string): TailFact | undefined {
  // Ignore a partial final record and tool completions attributed to an older turn.
  const rows = raw.slice(0, raw.lastIndexOf('\n') + 1).split('\n');
  let lifecycle: TailFact | undefined;
  let continuation: TailFact | undefined;
  for (const row of rows) {
    if (!row.includes('"event_msg"')) continue;
    let frame;
    try {
      frame = JSON.parse(row);
    } catch {
      continue;
    }
    if (frame?.type !== 'event_msg') continue;
    const event = frame.payload;
    const at = typeof frame.timestamp === 'string' ? frame.timestamp : undefined;
    const turnId = typeof event?.turn_id === 'string' ? event.turn_id : undefined;
    switch (event?.type) {
      case 'task_complete':
      case 'turn_complete':
      case 'turn_aborted':
        if (!lifecycle?.turnId || !turnId || lifecycle.turnId === turnId) {
          const state =
            event.type === 'turn_aborted' ? 'interrupted' : event.error ? 'failed' : 'idle';
          lifecycle = { state, at, turnId };
        }
        break;
      case 'task_started':
      case 'turn_started':
        lifecycle = { state: 'open', at, turnId };
        break;
      case 'item_completed':
        if (!lifecycle) continuation = { state: 'open', at, turnId };
        else if (lifecycle.state === 'open' && lifecycle.turnId === turnId)
          lifecycle.lastActivityAt = at;
        break;
    }
  }
  return lifecycle ?? continuation;
}

function observation(
  t: Thread,
  fact: TailFact | undefined,
  writerHeld: boolean,
): CodexActivityObservation {
  const native = nativeStatus(t);
  if (native) return { activity: native, writerHeld };
  if (fact && fact.state !== 'open')
    return { activity: { state: fact.state, since: fact.at }, writerHeld };
  if (writerHeld && freshOpenTurn(t, fact)) {
    return {
      activity: { state: 'running', since: fact.at },
      writerHeld,
      activeTurnId: fact.turnId,
    };
  }
  return { activity: t.status.type === 'idle' ? { state: 'idle' } : unknown, writerHeld };
}

function freshOpenTurn(t: Thread, fact: TailFact | undefined): fact is TailFact {
  if (t.status.type !== 'notLoaded' || fact?.state !== 'open') return false;
  const at = Date.parse(fact.lastActivityAt ?? fact.at ?? '');
  return Number.isFinite(at) && Date.now() - at <= WORKING_FRESH_MS;
}

export async function rolloutFile(home: string, t: Thread) {
  if (!t.path || !/^[\w-]+$/.test(t.id)) return undefined;
  const path = await realpath(t.path);
  const parts = relative(await realpath(home), path).split(sep);
  if (!['sessions', 'archived_sessions'].includes(parts[0])) return undefined;
  const name = basename(path, '.jsonl');
  if (basename(path) !== name + '.jsonl') return undefined;
  // A rotated Codex rollout can end in <thread id>_<rollout id>. Native metadata
  // supplies the path, so never choose between old and current rollouts by filename order.
  const suffix = /_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  return name.endsWith('-' + t.id) || name.replace(suffix, '').endsWith('-' + t.id)
    ? path
    : undefined;
}

export class ActivityReader {
  private readonly home: string;
  private readonly cache = new Map<string, { revision: string; fact?: TailFact }>();
  constructor(home: string) {
    this.home = home;
  }

  async hasWriter(nativeId: string) {
    return (await heldCodexWriters(this.home, [nativeId])).has(nativeId);
  }

  async observe(t: Thread): Promise<CodexActivityObservation> {
    const [fact, writerHeld] = await Promise.all([
      this.readTail(t),
      t.status.type === 'notLoaded' ? this.hasWriter(t.id) : false,
    ]);
    return observation(t, fact, writerHeld);
  }

  async sessions(threads: Thread[]) {
    const records: { thread: Thread; fact?: TailFact }[] = [];
    // Bounded descriptor usage even when a profile has thousands of native sessions.
    for (let i = 0; i < threads.length; i += 12) {
      records.push(
        ...(await Promise.all(
          threads.slice(i, i + 12).map(async (thread) => ({
            thread,
            fact: await this.readTail(thread),
          })),
        )),
      );
    }
    const candidates = records.filter(({ thread, fact }) => freshOpenTurn(thread, fact));
    const held = await heldCodexWriters(
      this.home,
      candidates.map(({ thread }) => thread.id),
    );
    return records.map(({ thread, fact }) => ({
      ...summary(thread),
      activity: observation(thread, fact, held.has(thread.id)).activity,
    }));
  }

  private async readTail(t: Thread): Promise<TailFact | undefined> {
    if (t.status.type !== 'notLoaded' && t.status.type !== 'idle') return;
    try {
      const file = await rolloutFile(this.home, t);
      if (!file) return;
      const st = await stat(file, { bigint: true });
      const revision = [st.ino, st.size, st.mtimeNs].join('.');
      const cached = this.cache.get(file);
      if (cached?.revision === revision) return cached.fact;
      const handle = await open(file, 'r');
      try {
        const length = Math.min(TAIL_BYTES, Number(st.size));
        const buf = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buf, 0, length, Number(st.size) - length);
        const fact = tailFact(buf.subarray(0, bytesRead).toString('utf8'));
        this.cache.set(file, { revision, fact });
        return fact;
      } finally {
        await handle.close();
      }
    } catch (error) {
      // A rollout disappearing is normal for rotated histories and archived sessions.
      if (
        ['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        return;
      throw error;
    }
  }
}
