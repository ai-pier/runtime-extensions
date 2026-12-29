import { realpath } from 'node:fs/promises';
import {
  PierError,
  type ForkAdapterOptions,
  type ReplyImage,
  type ReplySettings,
  type Receipt,
} from '@ai-pier/core';
import { z } from 'zod';
import { readPiSnapshot } from './jsonl.ts';
import { assertSupportedPiSettings, configurePi } from './models.ts';
import type { PiSessionRecord } from './catalog.ts';
import type { Owned } from './session.ts';
import type { PiOwnership } from './ownership.ts';
import type { PiEvents } from './events.ts';
interface ForkContext {
  admissions: Set<string>;
  writable(nativeId: string): Promise<Owned>;
  state(owned: Owned): Promise<{ sessionId: string; sessionFile: string }>;
  confirm(
    owned: Owned,
    expected?: { rawId: string; file: string; cwd: string },
  ): Promise<PiSessionRecord>;
  open(cwd: string, file?: string): Promise<Owned>;
  dispose(owned: Owned, release: boolean): Promise<void>;
  prompt(
    owned: Owned,
    text: string,
    images: readonly ReplyImage[] | undefined,
    settings: ReplySettings | undefined,
    onStream?: Parameters<PiEvents['begin']>[1],
  ): Promise<Receipt>;
  managed: Map<string, Owned>;
  ownership: PiOwnership;
}
/** Native branch switching is a single-writer transaction, separate from prompt admission. */
export function createPiFork(context: ForkContext) {
  const { admissions, writable, state, confirm, open, dispose, prompt, managed, ownership } =
    context;
  async function fork(
    nativeId: string,
    entryId: string | undefined,
    forkOptions: ForkAdapterOptions,
  ): Promise<Receipt> {
    assertSupportedPiSettings(forkOptions.settings);
    if (entryId !== undefined && (!entryId || entryId.length > 512))
      throw new PierError('invalid_request', 'fork requires an exact native entry ID.', 400);
    if (admissions.has(nativeId))
      throw new PierError('session_in_use', 'Owned Pi admission is in progress.', 409);
    admissions.add(nativeId);
    const original = await writable(nativeId).catch((error: unknown) => {
      admissions.delete(nativeId);
      throw error;
    });
    original.busy = true;
    const record = original.record!;
    try {
      const before = await readPiSnapshot(record.file);
      // The sole writer switches itself first. Only then may another child open the released source.
      const result = await original.rpc.request(
        entryId !== undefined ? 'fork' : 'clone',
        entryId !== undefined ? { entryId } : {},
      );
      if (result.cancelled !== false)
        throw new PierError('pi_fork_cancelled', 'Native fork was cancelled or invalid.', 409);
      const nextState = await state(original);
      if (
        nextState.sessionId === record.rawId ||
        (await realpath(nextState.sessionFile)) === record.file
      )
        throw new PierError('pi_session_identity', 'Fork did not create a new session.', 409);
      original.candidate = undefined;
      const next = await confirm(original);
      if (
        next.cwd !== record.cwd ||
        (await readPiSnapshot(record.file)).revision !== before.revision
      )
        throw new PierError('pi_session_identity', 'Fork changed the source session.', 409);
      ownership.register(next.nativeId, next.file);
      original.registered = true;
      managed.delete(nativeId);
      managed.set(next.nativeId, original);
      ownership.release(nativeId);
      ownership.acquire(nativeId, record.file);
      const sourceOwner = await open(record.cwd, record.file);
      try {
        await confirm(sourceOwner, record);
        sourceOwner.registered = true;
        managed.set(nativeId, sourceOwner);
      } catch (error) {
        await dispose(sourceOwner, false);
        throw error;
      }
      original.busy = false;
      if (forkOptions.text || forkOptions.images?.length)
        return await prompt(
          original,
          forkOptions.text ?? '',
          forkOptions.images,
          forkOptions.settings,
          forkOptions.onStream && ((update) => forkOptions.onStream!(next.nativeId, update)),
        );
      await configurePi(original.rpc, forkOptions.settings, false);
      return { nativeId: next.nativeId };
    } catch (error) {
      if (!(error instanceof PierError) || error.code !== 'pi_fork_cancelled')
        await dispose(original, false);
      throw error;
    } finally {
      original.busy = false;
      admissions.delete(nativeId);
    }
  }
  return fork;
}
