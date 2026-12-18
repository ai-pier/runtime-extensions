import { crc32 } from 'node:zlib';
import { PierError } from '@ai-pier/core';
import {
  decode,
  frameSchema,
  wireSchema,
  type ConversationFrame,
  type ConversationWire,
} from './protocol.ts';

type Fragment = Extract<ConversationWire, { kind: 'fragment' }>;
interface Assembly {
  identity: Fragment;
  chunks: Map<number, Buffer>;
  bytes: number;
  timer: NodeJS.Timeout;
}

/** Public wire-3 UTF-8 fragments: bounded, CRC-checked, atomic logical frames. */
export function createWireAssembler(onFault: (error: PierError) => void) {
  const assemblies = new Map<string, Assembly>();
  let stagedBytes = 0;
  function fault(message: string): never {
    throw new PierError('zcode_protocol', message, 502);
  }
  function remove(key: string, entry: Assembly) {
    clearTimeout(entry.timer);
    stagedBytes -= entry.bytes;
    assemblies.delete(key);
  }
  return {
    accept(value: unknown): ConversationFrame | undefined {
      const wire = decode(wireSchema, value, 'wire-3 frame');
      if (wire.kind === 'complete') {
        if (wire.frame.topic !== wire.topic || wire.frame.subscriptionId !== wire.subscriptionId)
          fault('ZCode physical/logical frame identities differ.');
        return wire.frame;
      }
      if (wire.fragmentIndex >= wire.fragmentCount || wire.fragmentCount > wire.logicalBytes)
        fault('Invalid ZCode fragment dimensions.');
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(wire.dataBase64))
        fault('Invalid ZCode fragment base64.');
      const chunk = Buffer.from(wire.dataBase64, 'base64');
      if (!chunk.length) fault('Empty ZCode wire fragment.');
      const key = `${wire.topic}\0${wire.subscriptionId}\0${wire.logicalFrameId}`;
      let entry = assemblies.get(key);
      if (!entry) {
        if (assemblies.size >= 32) fault('Too many concurrent ZCode logical frames.');
        const timer = setTimeout(() => {
          const current = assemblies.get(key);
          if (current) remove(key, current);
          onFault(new PierError('zcode_protocol', 'ZCode logical frame assembly timed out.', 502));
        }, 30000);
        entry = { identity: wire, chunks: new Map(), bytes: 0, timer };
        assemblies.set(key, entry);
      }
      const first = entry.identity;
      if (
        first.logicalFrameOrdinal !== wire.logicalFrameOrdinal ||
        first.deliveryKind !== wire.deliveryKind ||
        first.fragmentCount !== wire.fragmentCount ||
        first.logicalBytes !== wire.logicalBytes ||
        first.checksum.value !== wire.checksum.value
      )
        fault('ZCode fragment metadata changed within an assembly.');
      if (entry.chunks.has(wire.fragmentIndex)) fault('Duplicate ZCode wire fragment.');
      entry.chunks.set(wire.fragmentIndex, chunk);
      entry.bytes += chunk.length;
      stagedBytes += chunk.length;
      if (entry.bytes > wire.logicalBytes || stagedBytes > 32 * 1024 * 1024)
        fault('ZCode fragment assembly exceeded its byte budget.');
      if (entry.chunks.size !== wire.fragmentCount) return;
      remove(key, entry);
      if (entry.bytes !== wire.logicalBytes) fault('ZCode logical frame byte count differs.');
      const bytes = Buffer.concat(
        Array.from({ length: wire.fragmentCount }, (_, index) => {
          const item = entry.chunks.get(index);
          if (!item) fault('Missing ZCode wire fragment.');
          return item;
        }),
      );
      if (crc32(bytes).toString(16).padStart(8, '0') !== wire.checksum.value)
        fault('ZCode logical frame CRC32 differs.');
      let decoded: unknown;
      try {
        decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        fault('ZCode logical frame is not valid UTF-8 JSON.');
      }
      const frame = decode(frameSchema, decoded, 'logical frame');
      if (frame.topic !== wire.topic || frame.subscriptionId !== wire.subscriptionId)
        fault('ZCode assembled frame identities differ.');
      return frame;
    },
    close() {
      for (const [key, entry] of assemblies) remove(key, entry);
    },
  };
}
