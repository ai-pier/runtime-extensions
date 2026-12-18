import { PierError } from '@ai-pier/core';
import type { ConversationFrame, ConversationSnapshot } from './protocol.ts';

function protocol(message: string): never {
  throw new PierError('zcode_protocol', message, 502);
}

export function applyFrame(
  before: ConversationSnapshot | undefined,
  frame: ConversationFrame,
  nativeId: string,
): ConversationSnapshot {
  if (frame.toSeq < frame.fromSeq) protocol('ZCode frame sequence is reversed.');
  if (frame.payload.kind === 'snapshot') {
    const next = frame.payload.snapshot;
    if (next.sessionId !== nativeId || next.seq !== frame.toSeq || frame.fromSeq !== 0)
      protocol('ZCode snapshot identity/watermark mismatch.');
    if (before && next.logEpoch === before.logEpoch && next.seq < before.seq)
      protocol('ZCode snapshot moved backwards.');
    return next;
  }
  if (!before || before.seq !== frame.fromSeq) protocol('ZCode frame continuity was lost.');
  let next: ConversationSnapshot = {
    ...before,
    seq: frame.toSeq,
    rows: { ...before.rows, window: before.rows.window.map((row) => ({ ...row })) },
  };
  for (const delta of frame.payload.deltas) {
    switch (delta.op) {
      case 'state.updated':
        next = { ...next, ...delta.patch };
        break;
      case 'row.appended':
      case 'row.upserted': {
        const index = next.rows.window.findIndex((row) => row.rowId === delta.row.rowId);
        if (delta.op === 'row.appended' && index >= 0) protocol('ZCode appended an existing row.');
        if (index >= 0) next.rows.window[index] = delta.row;
        else {
          next.rows.window.push(delta.row);
          next.rows.totalCount++;
        }
        next.rows.window.sort((a, b) => a.rowId - b.rowId);
        break;
      }
      case 'row.removed': {
        const removed = next.rows.window.filter((row) => row.rowId >= delta.fromRowId).length;
        next.rows.window = next.rows.window.filter((row) => row.rowId < delta.fromRowId);
        next.rows.totalCount = Math.max(next.rows.window.length, next.rows.totalCount - removed);
        break;
      }
      case 'row.delta': {
        const row = next.rows.window.find((item) => item.rowId === delta.rowId);
        if (!row) protocol('ZCode streamed a row outside the owned snapshot.');
        if (delta.path === 'text') {
          if (row.state !== 'streaming' || typeof row.text !== 'string')
            protocol('ZCode text delta does not target a streaming row.');
          row.text += delta.append;
          if (Buffer.byteLength(row.text) > 16 * 1024 * 1024)
            protocol('ZCode streaming text exceeded its budget.');
        }
        // Input/tool text does not determine control or turn completion.
        break;
      }
      case 'workflowRun.updated':
      case 'workflowRun.removed':
        protocol('ZCode sent workflow key deltas without client negotiation.');
    }
  }
  if (next.rows.window.length > 10000) protocol('ZCode conversation row budget exceeded.');
  return next;
}
