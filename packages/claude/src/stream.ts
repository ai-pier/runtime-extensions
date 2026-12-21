import type { NativeStreamUpdate } from '@ai-pier/core';
import { channel } from 'node:diagnostics_channel';

const MAX_PENDING_MESSAGES = 64;
const diagnostics = channel('ai-pier.claude.stream');

interface PendingMessage {
  textBlocks: Set<number>;
  confirmedRows: Set<string>;
  lastTextIndex: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Translate the native CLI stream into source-scoped incremental text observations. */
export function nativeTextStream(sessionId: string, publish: (event: NativeStreamUpdate) => void) {
  let current: string | undefined;
  const pending = new Map<string, PendingMessage>();

  function forgetIfComplete(id: string) {
    if (id !== current && !pending.get(id)?.textBlocks.size) pending.delete(id);
  }

  return (value: unknown) => {
    const row = record(value);
    if (
      !row ||
      row.session_id !== sessionId ||
      row.parent_tool_use_id != null ||
      row.parent_agent_id != null
    )
      return;
    if (row.type === 'stream_event') {
      const event = record(row.event);
      if (!event) return;
      if (event.type === 'message_start') {
        const previous = current;
        const id = record(event.message)?.id;
        current = typeof id === 'string' && id.length > 0 && id.length <= 256 ? id : undefined;
        if (previous) forgetIfComplete(previous);
        if (current && !pending.has(current)) {
          pending.set(current, {
            textBlocks: new Set(),
            confirmedRows: new Set(),
            lastTextIndex: -1,
          });
          if (pending.size > MAX_PENDING_MESSAGES) {
            const oldest = pending.keys().next().value!;
            const evicted = pending.get(oldest)!.textBlocks.size;
            pending.delete(oldest);
            diagnostics.publish({ stage: 'pending-limit', blocks: evicted });
          }
        }
      } else if (event.type === 'message_stop' && current) {
        const stopped = current;
        current = undefined;
        // The CLI can emit the persisted assistant row after the provider stop.
        forgetIfComplete(stopped);
      } else if (
        current &&
        Number.isSafeInteger(event.index) &&
        Number(event.index) >= 0 &&
        Number(event.index) < 10000
      ) {
        const index = Number(event.index);
        const message = pending.get(current)!;
        const messageId = current + ':' + index;
        if (event.type === 'content_block_start') {
          const block = record(event.content_block);
          if (block?.type !== 'text' || index <= message.lastTextIndex) return;
          message.lastTextIndex = index;
          message.textBlocks.add(index);
          publish({
            type: 'start',
            messageId,
            ...(typeof block.text === 'string' && block.text && { text: block.text }),
          });
        } else if (event.type === 'content_block_delta') {
          const delta = record(event.delta);
          if (
            message.textBlocks.has(index) &&
            delta?.type === 'text_delta' &&
            typeof delta.text === 'string' &&
            delta.text
          )
            publish({ type: 'delta', messageId, text: delta.text });
        }
      }
    } else if (
      row.type === 'assistant' &&
      typeof row.uuid === 'string' &&
      row.uuid.length > 0 &&
      row.uuid.length <= 256
    ) {
      const message = record(row.message);
      const id = message?.id;
      if (!message || typeof id !== 'string' || !Array.isArray(message.content)) return;
      const entry = pending.get(id);
      if (!entry?.textBlocks.size || entry.confirmedRows.has(row.uuid)) return;
      // Native assistant rows can group blocks or report them individually.
      // Only text blocks consume streamed text positions, in provider order.
      let remaining = message.content.filter(
        (part: unknown) => record(part)?.type === 'text',
      ).length;
      if (!remaining) return;
      entry.confirmedRows.add(row.uuid);
      for (const index of entry.textBlocks) {
        if (!remaining) break;
        entry.textBlocks.delete(index);
        publish({ type: 'complete', messageId: id + ':' + index, sourceMessageId: row.uuid });
        remaining--;
      }
      forgetIfComplete(id);
    }
  };
}
