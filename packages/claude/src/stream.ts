import type { NativeStreamUpdate } from '@ai-pier/core';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Translate the native CLI stream into source-scoped incremental text observations. */
export function nativeTextStream(sessionId: string, publish: (event: NativeStreamUpdate) => void) {
  let current: string | undefined;
  const blocks = new Map<string, Map<number, string>>();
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
        const id = record(event.message)?.id;
        current = typeof id === 'string' && id.length > 0 && id.length <= 256 ? id : undefined;
        if (current && !blocks.has(current)) blocks.set(current, new Map());
      } else if (event.type === 'message_stop' && current) {
        blocks.delete(current);
        current = undefined;
      } else if (
        current &&
        Number.isSafeInteger(event.index) &&
        Number(event.index) >= 0 &&
        Number(event.index) < 10000
      ) {
        const index = Number(event.index),
          entries = blocks.get(current)!;
        if (event.type === 'content_block_start') {
          const block = record(event.content_block);
          if (block?.type !== 'text' || entries.has(index)) return;
          const messageId = current + ':' + index;
          entries.set(index, messageId);
          publish({
            type: 'start',
            messageId,
            ...(typeof block.text === 'string' && block.text && { text: block.text }),
          });
        } else if (event.type === 'content_block_delta') {
          const delta = record(event.delta),
            messageId = entries.get(index);
          if (
            messageId &&
            delta?.type === 'text_delta' &&
            typeof delta.text === 'string' &&
            delta.text
          )
            publish({ type: 'delta', messageId, text: delta.text });
        }
      }
    } else if (row.type === 'assistant' && typeof row.uuid === 'string') {
      const message = record(row.message);
      const id = message?.id;
      if (!message || typeof id !== 'string') return;
      // Claude emits an assistant row per content block. In particular a thinking
      // row can precede the text block of the same provider message.
      if (
        !Array.isArray(message.content) ||
        !message.content.some((part) => record(part)?.type === 'text')
      )
        return;
      const entries = blocks.get(id);
      if (!entries) return;
      for (const messageId of entries.values())
        publish({ type: 'complete', messageId, sourceMessageId: row.uuid });
      entries.clear();
    }
  };
}
