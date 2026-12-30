import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { Access, Activity, NativeDetail, NativeSession } from '@ai-pier/core';
import { normalizeTimestamp } from '@ai-pier/adapter-acp/core';
import {
  PROSE_MAX_CHARS,
  projectCachedProseMessages,
  readBoundedProseHandle,
  safeClipUtf16,
  type IndexedProseMessage,
  type InternalDetailReadOptions,
  type ProseTranscriptResult,
  type ProseWindowOptions,
} from '../../prose-stream.ts';
import { extractUserInput, type RawTranscriptRow } from './transcript.ts';
import { peekCachedTranscriptSnapshot } from './transcript-reader.ts';
import {
  advanceTurnBoundary,
  INITIAL_TURN_BOUNDARY_STATE,
  type TurnBoundaryState,
} from './transcript-turn-boundary.ts';

export type { InternalDetailReadOptions, ProseTranscriptResult };
export type ReadAgyProseOptions = ProseWindowOptions;

/**
 * Conservative pre-check used ONLY when a raw line exceeds 256 KiB before full buffering.
 * Never rejects uncertain prefixes or nested `tool_calls` key orderings.
 */
function mayContainAgyProse(prefix: string, userOnly: boolean): boolean {
  if (prefix.includes('USER_INPUT') || prefix.includes('USER_EXPLICIT')) return true;
  if (!userOnly) {
    // Preserve all rows that affect the shared turn-boundary state machine
    // (PLANNER_RESPONSE / GENERIC / SYSTEM_MESSAGE) so `afterFinal` never drifts.
    if (
      prefix.includes('PLANNER_RESPONSE') ||
      prefix.includes('GENERIC') ||
      prefix.includes('SYSTEM_MESSAGE')
    ) {
      return true;
    }
    return true;
  }
  if (/"type"\s*:\s*"GENERIC"/.test(prefix)) return false;
  if (/"type"\s*:\s*"PLANNER_RESPONSE"/.test(prefix)) return false;
  return true;
}

function createAgyScanner(userOnly: boolean) {
  let currentTurnId = 'turn-0';
  let turnOrder = 0;
  let boundaryState: TurnBoundaryState = INITIAL_TURN_BOUNDARY_STATE;

  return (line: Buffer, lineOffset: number, out: IndexedProseMessage[]): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.toString('utf8'));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const row = parsed as RawTranscriptRow;
    const type = typeof row.type === 'string' ? row.type : '';
    const hasStep = typeof row.step_index === 'number';
    const stepTag = hasStep ? `step-${row.step_index}` : `offset-${lineOffset}`;
    const at = typeof row.created_at === 'string' ? normalizeTimestamp(row.created_at) : undefined;

    const decision = advanceTurnBoundary(boundaryState, row);
    boundaryState = decision.next;

    if (decision.boundary === 'user') {
      currentTurnId = hasStep ? `turn-${row.step_index}` : `turn-offset-${lineOffset}`;
      turnOrder += 1;
      const { text } = extractUserInput(typeof row.content === 'string' ? row.content : '');
      if (!text.trim()) return;
      out.push({
        offset: lineOffset,
        turnOrder,
        message: {
          id: `${currentTurnId}/${stepTag}`,
          turnId: currentTurnId,
          sourceMessageId: stepTag,
          nativeType: 'userMessage',
          role: 'user',
          text: safeClipUtf16(text, PROSE_MAX_CHARS),
          ...(at && { at }),
        },
      });
      return;
    }

    if (decision.boundary === 'system-wakeup') {
      currentTurnId = hasStep ? `turn-${row.step_index}` : `turn-offset-${lineOffset}`;
      turnOrder += 1;
      return;
    }

    if (
      !userOnly &&
      type === 'PLANNER_RESPONSE' &&
      typeof row.content === 'string' &&
      row.content.length > 0
    ) {
      const phase =
        Array.isArray(row.tool_calls) && row.tool_calls.length > 0 ? 'commentary' : 'final_answer';
      out.push({
        offset: lineOffset,
        turnOrder,
        message: {
          id: `${currentTurnId}/${stepTag}`,
          turnId: currentTurnId,
          sourceMessageId: stepTag,
          nativeType: 'agentMessage',
          phase,
          role: 'assistant',
          text: safeClipUtf16(row.content, PROSE_MAX_CHARS),
          ...(at && { at }),
        },
      });
    }
  };
}

export async function readAgyProseTranscript(
  profile: string,
  nativeId: string,
  options: ReadAgyProseOptions = {},
): Promise<ProseTranscriptResult | undefined> {
  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size === 0n) return undefined;
    const cached = peekCachedTranscriptSnapshot(
      filePath,
      `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
    );
    if (cached) return projectCachedProseMessages(cached.messages, options.recentTurns);
    return await readBoundedProseHandle(handle, Number(info.size), options, {
      acceptTrailingPartial: true,
      mayContainProse: mayContainAgyProse,
      createScanner: createAgyScanner,
    });
  } finally {
    await handle.close();
  }
}

export function buildAgyProseDetail(input: {
  session: NativeSession;
  access: Access;
  activity: Activity;
  prose?: ProseTranscriptResult;
}): NativeDetail {
  return {
    session: {
      nativeId: input.session.nativeId,
      title: input.session.title,
      cwd: input.session.cwd,
      updatedAt: input.session.updatedAt,
      activity: input.activity,
    },
    access: input.access,
    canFork: false,
    messages: input.prose?.messages ?? [],
    turns: [],
    ...(input.prose?.truncated && { history: { before: 'prose-truncated' } }),
    canReview: false,
  };
}
