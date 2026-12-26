import { open, type FileHandle } from 'node:fs/promises';
import { PierError } from '@ai-pier/core';
import {
  PROSE_MAX_CHARS,
  projectCachedProseMessages,
  readBoundedProseHandle,
  safeClipUtf16,
  type IndexedProseMessage,
  type ProseTranscriptResult,
  type ProseWindowOptions,
} from '../../prose-stream.ts';
import { blocksFrom, classifyMessage } from './synthetic-messages.ts';
import { object, string } from './tool-step.ts';

export { projectCachedProseMessages as projectClaudeCachedProse };
export type ReadClaudeProseOptions = ProseWindowOptions;

const PREFIX_PEEK_BYTES = 512;

function mayContainClaudeProse(prefix: string, userOnly: boolean): boolean {
  if (
    prefix.includes('"isSidechain":true') ||
    prefix.includes('"isMeta":true') ||
    prefix.includes('"is_meta":true') ||
    prefix.includes('"isCompactSummary":true') ||
    prefix.includes('"isVisibleInTranscriptOnly":true') ||
    prefix.includes('"isApiErrorMessage":true') ||
    prefix.includes('"type":"tool_result"') ||
    prefix.includes('"toolUseResult":')
  ) {
    return false;
  }
  const typeMatch = /"type"\s*:\s*"([^"]+)"/.exec(prefix);
  if (!typeMatch) return true;
  const type = typeMatch[1];
  if (type === 'user') return true;
  if (type === 'assistant') return !userOnly;
  return false;
}

function createClaudeScanner(sessionId: string, userOnly: boolean) {
  let currentTurnId: string | undefined;
  let turnOrder = 0;

  return (line: Buffer, lineOffset: number, out: IndexedProseMessage[]): void => {
    const prefix = line.subarray(0, Math.min(PREFIX_PEEK_BYTES, line.length)).toString('utf8');
    if (!mayContainClaudeProse(prefix, userOnly)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.toString('utf8'));
    } catch {
      return;
    }
    const row = object(parsed);
    const type = string(row.type);
    if (type !== 'user' && (userOnly || type !== 'assistant')) return;
    if (row.isSidechain === true) return;
    const rowSessionId = string(row.sessionId) ?? string(row.session_id);
    if (rowSessionId && rowSessionId !== sessionId) {
      throw new PierError('source_identity_mismatch', 'Claude 历史不属于这段会话', 502);
    }
    const uuid = string(row.uuid) ?? `line-${lineOffset}`;
    const at = string(row.timestamp);

    if (type === 'user') {
      const classified = classifyMessage({
        type: 'user',
        message: row.message,
        origin: row.origin,
        isMeta: row.isMeta,
        is_meta: row.is_meta === true,
        isCompactSummary: row.isCompactSummary === true,
        isVisibleInTranscriptOnly: row.isVisibleInTranscriptOnly,
        sourceToolUseID: row.sourceToolUseID,
        toolUseResult: row.toolUseResult,
        tool_use_result: row.tool_use_result,
        parent_agent_id: row.parent_agent_id ?? row.parentAgentId,
        parent_tool_use_id: row.parent_tool_use_id ?? row.parentToolUseId,
      });
      if (!classified.isPrompt) return;
      let added = false;
      for (const [index, block] of classified.blocks.entries()) {
        if (block.type !== 'text' || classified.notices.has(index)) continue;
        const text = string(block.text);
        if (!text?.trim()) continue;
        if (!added) {
          turnOrder += 1;
          currentTurnId = uuid;
          added = true;
        }
        out.push({
          offset: lineOffset + index * 0.0001,
          turnOrder,
          message: {
            id: `${uuid}:${index}`,
            sourceMessageId: uuid,
            role: 'user',
            nativeType: 'text',
            text: safeClipUtf16(text, PROSE_MAX_CHARS),
            ...(at && { at }),
            ...(currentTurnId && { turnId: currentTurnId }),
          },
        });
      }
      return;
    }

    if (
      row.isMeta === true ||
      row.is_meta === true ||
      row.isCompactSummary === true ||
      row.isVisibleInTranscriptOnly === true ||
      row.isApiErrorMessage === true ||
      string(row.parent_agent_id) ||
      string(row.parentAgentId) ||
      string(row.parent_tool_use_id) ||
      string(row.parentToolUseId)
    ) {
      return;
    }
    const msg = object(row.message);
    if (string(msg.model) === '<synthetic>') return;
    for (const [index, block] of blocksFrom(msg).entries()) {
      if (block.type !== 'text') continue;
      const text = string(block.text);
      if (!text?.trim()) continue;
      out.push({
        offset: lineOffset + index * 0.0001,
        turnOrder,
        message: {
          id: `${uuid}:${index}`,
          sourceMessageId: uuid,
          role: 'assistant',
          nativeType: 'text',
          text: safeClipUtf16(text, PROSE_MAX_CHARS),
          ...(at && { at }),
          ...(currentTurnId && { turnId: currentTurnId }),
        },
      });
    }
  };
}

export async function readClaudeProseTranscript(
  filePath: string,
  sessionId: string,
  options: ReadClaudeProseOptions = {},
): Promise<ProseTranscriptResult> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { messages: [], truncated: false };
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size === 0n) return { messages: [], truncated: false };
    return await readBoundedProseHandle(handle, Number(info.size), options, {
      acceptTrailingPartial: true,
      mayContainProse: mayContainClaudeProse,
      createScanner: (userOnly) => createClaudeScanner(sessionId, userOnly),
    });
  } finally {
    await handle.close();
  }
}
