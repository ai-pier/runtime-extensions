import { z } from 'zod';
import {
  PierError,
  type Adapter,
  type DetailReadOptions,
  type HistoryObservationRequest,
  type HistoryRequest,
  type NativeDetail,
  type NativeHistoryPage,
  type NativeObservation,
  type NativeToolBody,
  type ReplySettings,
  type ToolBodyRef,
  type TranscriptPage,
} from '@ai-pier/core';
import type { PiCatalog } from './catalog.ts';
import type { PiEvents } from './events.ts';
import {
  activePiEntries,
  piObservedTurns,
  projectPiBranch,
  projectPiHistory,
  readPiImage,
  readPiToolBody,
} from './history.ts';
import { readPiSnapshot } from './jsonl.ts';
import type { PiRpc } from './rpc.ts';

export interface PiReadableOwner {
  rpc: PiRpc;
  events: PiEvents;
  selection?: ReplySettings;
  busy?: boolean;
}

export interface PiReaderOptions {
  catalog: PiCatalog;
  sessionDir: string;
  ensureOpen(): void;
  managed: ReadonlyMap<string, PiReadableOwner>;
}

const inventorySchema = z.object({ leafId: z.string().nullable() }).passthrough();
const assistantSchema = z
  .object({
    role: z.literal('assistant'),
    model: z.string().optional(),
    provider: z.string().optional(),
  })
  .passthrough();
const modelChangeSchema = z
  .object({
    type: z.literal('model_change'),
    provider: z.string().min(1),
    modelId: z.string().min(1),
  })
  .passthrough();
const thinkingChangeSchema = z
  .object({
    type: z.literal('thinking_level_change'),
    thinkingLevel: z.string().min(1),
  })
  .passthrough();

/** Native disk snapshots are the history source; only an exact live owner can prove a leaf. */
export function createPiReader(options: PiReaderOptions) {
  const { catalog, sessionDir, ensureOpen, managed } = options;

  async function load(nativeId: string) {
    ensureOpen();
    const record = await catalog.resolve(nativeId);
    const owned = managed.get(nativeId);
    let leafId: string | null | undefined;
    if (owned && !owned.busy && !owned.events.disconnected) {
      const inventory = inventorySchema.safeParse(await owned.rpc.request('get_entries'));
      if (!inventory.success)
        throw new PierError('pi_protocol', 'Invalid owned native branch inventory.', 502);
      leafId = inventory.data.leafId;
    }
    // Read after the leaf query: synchronous native appends preceding that query must be visible.
    // The chosen leaf and this one snapshot are shared by detail, observation and pagination.
    const snapshot = await readPiSnapshot(record.file);
    if (snapshot.header.id !== record.rawId || snapshot.header.cwd !== record.cwd)
      throw new PierError('pi_session_identity', 'Native header changed during the read.', 409);
    return {
      record,
      owned,
      snapshot,
      leafId: leafId === undefined ? snapshot.leafId : leafId,
      source: { nativeId, cwd: record.cwd, source: sessionDir },
    };
  }

  type Loaded = Awaited<ReturnType<typeof load>>;

  function withOwnedStatus(
    page: TranscriptPage,
    owned: PiReadableOwner | undefined,
  ): TranscriptPage {
    const turn = owned?.events.turn;
    if (!turn?.id || owned?.events.disconnected) return page;
    return {
      ...page,
      turns: page.turns?.map((summary) =>
        summary.id === turn.id
          ? { ...summary, status: turn.terminal?.status ?? 'running' }
          : summary,
      ),
    };
  }

  function detailFrom(loaded: Loaded, readOptions: DetailReadOptions = {}): NativeDetail {
    const { record, owned, snapshot, source, leafId } = loaded;
    const available = !!owned && !owned.busy && !owned.events.disconnected;
    const questions = available ? owned.events.questions.list() : [];
    const turn = available ? owned.events.turn : undefined;
    const active = !!turn && !turn.terminal;
    const status = owned?.events.status;
    const state = active
      ? questions.length
        ? ('waiting-input' as const)
        : ('running' as const)
      : status === 'completed'
        ? ('idle' as const)
        : (status ?? 'unknown');
    let lastReplyModel: string | undefined;
    let persistedModel: string | undefined;
    let persistedEffort: string | undefined;
    for (const entry of activePiEntries(snapshot, leafId)) {
      if (entry.type === 'model_change') {
        const parsed = modelChangeSchema.safeParse(entry);
        if (parsed.success) persistedModel = `${parsed.data.provider}/${parsed.data.modelId}`;
        continue;
      }
      if (entry.type === 'thinking_level_change') {
        const parsed = thinkingChangeSchema.safeParse(entry);
        if (parsed.success) persistedEffort = parsed.data.thinkingLevel;
        continue;
      }
      if (entry.type !== 'message') continue;
      const parsed = assistantSchema.safeParse(entry.message);
      if (parsed.success && parsed.data.model) {
        lastReplyModel = parsed.data.model;
        if (!persistedModel && parsed.data.provider) {
          persistedModel = `${parsed.data.provider}/${parsed.data.model}`;
        }
      }
    }
    const selectionModel = owned?.selection?.model ?? persistedModel;
    const selectionEffort = owned?.selection?.effort ?? persistedEffort;
    const replySelection: ReplySettings | undefined =
      selectionModel || selectionEffort
        ? {
            ...(selectionModel && { model: selectionModel }),
            ...(selectionEffort && { effort: selectionEffort }),
          }
        : undefined;
    return {
      ...withOwnedStatus(projectPiHistory(snapshot, source, readOptions, leafId), owned),
      session: {
        nativeId: record.nativeId,
        cwd: record.cwd,
        title: record.title,
        updatedAt: record.updatedAt,
        activity: { state },
      },
      access: available
        ? { mode: 'reply' }
        : {
            mode: 'read-only',
            reason: 'External or released Pi writer; no exclusive live owner.',
            reasonCode: 'session_in_use',
          },
      provider: 'native',
      pendingQuestions: questions,
      canFork: available && !active,
      ...(available && { canConfigureReply: true }),
      ...(replySelection && { replySelection }),
      ...(active && turn.id && { interruptibleTurnId: turn.id }),
      ...(lastReplyModel && { lastReplyModel }),
    };
  }

  async function read(
    nativeId: string,
    readOptions: DetailReadOptions = {},
  ): Promise<NativeDetail> {
    return detailFrom(await load(nativeId), readOptions);
  }

  async function readObserved(
    nativeId: string,
    request: HistoryObservationRequest,
  ): Promise<NativeObservation> {
    const loaded = await load(nativeId);
    const turns = piObservedTurns(loaded.snapshot, loaded.leafId);
    const checkpoint = new Map(request.checkpoint?.map((turn) => [turn.id, turn.revision]));
    const changed = new Set(request.changedTurns);
    const selected = new Set(
      turns
        .filter(
          (turn) =>
            !request.checkpoint ||
            request.rewritten ||
            changed.has(turn.id) ||
            checkpoint.get(turn.id) !== turn.revision,
        )
        .map((turn) => turn.id),
    );
    const branch = projectPiBranch(loaded.snapshot, {}, loaded.leafId);
    const projection = withOwnedStatus(
      {
        messages: branch.messages.filter(
          (message) => message.turnId && selected.has(message.turnId),
        ),
        turns: branch.turns.filter((turn) => selected.has(turn.id)),
      },
      loaded.owned,
    );
    return {
      // Reconciliation requires complete initial/rewrite coverage and every changed turn.
      // This observation is not a cursor page; bounded interactive reads remain separate.
      detail: { ...detailFrom(loaded), ...projection, history: undefined },
      history: {
        turns,
        readTurns: turns.filter((turn) => selected.has(turn.id)).map((turn) => turn.id),
      },
    };
  }

  async function readHistory(
    nativeId: string,
    request: HistoryRequest,
  ): Promise<NativeHistoryPage> {
    const loaded = await load(nativeId);
    return {
      source: { nativeId, cwd: loaded.record.cwd },
      ...withOwnedStatus(
        projectPiHistory(loaded.snapshot, loaded.source, request, loaded.leafId),
        loaded.owned,
      ),
    };
  }

  async function readToolBody(nativeId: string, ref: ToolBodyRef): Promise<NativeToolBody> {
    const loaded = await load(nativeId);
    return readPiToolBody(loaded.snapshot, loaded.source, ref, loaded.leafId);
  }

  async function readImage(nativeId: string, key: string): Promise<Uint8Array> {
    const loaded = await load(nativeId);
    return readPiImage(loaded.snapshot, key, loaded.leafId);
  }

  return { read, readObserved, readHistory, readToolBody, readImage } satisfies Pick<
    Adapter,
    'read' | 'readObserved' | 'readHistory' | 'readToolBody' | 'readImage'
  >;
}
