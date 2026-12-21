import { realpath } from 'node:fs/promises';
import { LRUCache } from 'lru-cache';
import type { Adapter, TurnSummary } from '@ai-pier/core';
import { observeClaude } from './watch.ts';
import type { createProfileReader } from './profile-reader.ts';
import type { Inventory } from './activity.ts';
/**
 * Terminal corrections are keyed per native turn and only consulted while a
 * turn is projected. Bound the registry so a long-lived daemon observing a
 * high-volume profile cannot accumulate one entry per historical turn forever.
 */
const RESULT_STATUS_LIMIT = 16_384;

export function trackTurns(
  profile: string,
  history: ReturnType<typeof createProfileReader>,
  readInventory: () => Promise<Inventory>,
) {
  const observers = new Set<Awaited<ReturnType<typeof observeClaude>>>();
  const inFlight = new Map<
    string,
    { refs: number; turnIds: Set<string>; pending: Map<string, TurnSummary> }
  >();
  // Some CLI results (e.g. error_max_turns) have no corresponding assistant stop in JSONL.
  const resultStatuses = new LRUCache<string, 'completed' | 'failed'>({
    max: RESULT_STATUS_LIMIT,
  });
  function withResult(nativeId: string, turn: TurnSummary): TurnSummary {
    const active = inFlight.get(nativeId);
    if (active?.turnIds.has(turn.id)) return { ...turn, status: 'running' };
    const status = resultStatuses.get(nativeId + ':' + turn.id);
    return status && turn.status !== 'failed' ? { ...turn, status } : turn;
  }
  function publishTerminal(nativeId: string, turn: TurnSummary) {
    if (turn.status === 'completed' || turn.status === 'failed' || turn.status === 'interrupted') {
      const active = inFlight.get(nativeId);
      if (active) {
        active.pending.set(turn.id, turn);
        return;
      }
      for (const observer of observers) observer.terminal(nativeId, turn.id, turn.status);
    }
  }
  function holdSession(initialNativeId: string, initialTurnId?: string) {
    const ids = new Set<string>();
    let released = false;
    const add = (id: string) => {
      if (released || ids.has(id)) return;
      ids.add(id);
      const entry = inFlight.get(id);
      if (entry) {
        entry.refs += 1;
        if (initialTurnId) entry.turnIds.add(initialTurnId);
      } else {
        inFlight.set(id, {
          refs: 1,
          turnIds: new Set(initialTurnId ? [initialTurnId] : []),
          pending: new Map(),
        });
      }
    };
    add(initialNativeId);
    const release = () => {
      if (released) return;
      released = true;
      for (const id of ids) {
        const entry = inFlight.get(id);
        if (!entry) continue;
        entry.refs -= 1;
        if (entry.refs > 0) continue;
        inFlight.delete(id);
        for (const turn of entry.pending.values()) {
          publishTerminal(id, withResult(id, turn));
        }
      }
    };
    return { add, release };
  }
  async function confirmInput(
    nativeId: string,
    cwd: string,
    requestId: string | undefined,
    text: string,
    imageCount: number,
    failed?: boolean,
    previous?: Set<string>,
  ) {
    const { session, turns, messages } = await history.read(nativeId);
    if (session.cwd !== cwd && (await realpath(session.cwd)) !== (await realpath(cwd))) return;
    // The prompt UUID owns the turn. A result frame has its own, unrelated UUID.
    const candidates = turns.filter(({ id }) =>
      requestId
        ? id === requestId
        : !previous?.has(id) && messages.some((m) => m.role === 'user' && m.turnId === id),
    );
    if (candidates.length !== 1) return;
    const [turn] = candidates;
    const input = messages.filter((m) => m.role === 'user' && m.turnId === turn.id);
    if (
      !input.some((m) => (requestId ? m.sourceMessageId === requestId : !text || m.text === text))
    )
      return;
    if (
      imageCount &&
      input.filter(
        (message) =>
          message.presentation?.kind === 'attachment' &&
          message.presentation.imageSource === 'input',
      ).length < imageCount
    )
      return;
    if (failed === undefined) {
      inFlight.get(nativeId)?.turnIds.add(turn.id);
    } else {
      inFlight.get(nativeId)?.turnIds.delete(turn.id);
    }
    if (failed && turn.status !== 'failed') resultStatuses.set(nativeId + ':' + turn.id, 'failed');
    if (
      failed === false &&
      turn.status === 'running' &&
      messages.some((m) => m.turnId === turn.id && m.phase === 'final_answer' && m.text)
    )
      resultStatuses.set(nativeId + ':' + turn.id, 'completed');
    const confirmed = withResult(nativeId, turn);
    if (failed !== undefined) publishTerminal(nativeId, confirmed);
    return confirmed;
  }
  const observe: NonNullable<Adapter['observe']> = async (publish) => {
    const observer = await observeClaude(
      profile,
      readInventory,
      async (nativeId, baseline) => {
        const turns = await history.terminals(nativeId, baseline);
        const active = inFlight.get(nativeId);
        if (!active) {
          return turns.map((turn) => {
            const status = resultStatuses.get(nativeId + ':' + turn.id);
            return status && turn.status !== 'failed' ? { ...turn, status } : turn;
          });
        }
        // The result can still report a CLI-level failure after the assistant has stopped.
        for (const turn of turns) active.pending.set(turn.id, turn);
        return [];
      },
      publish,
    );
    observers.add(observer);
    return () => {
      observers.delete(observer);
      observer.close();
    };
  };
  function changed(nativeId: string) {
    for (const observer of observers) observer.hint(nativeId, 'session');
  }
  function close() {
    for (const observer of observers) observer.close();
    observers.clear();
  }
  return { inFlight, withResult, holdSession, confirmInput, observe, close, changed };
}
