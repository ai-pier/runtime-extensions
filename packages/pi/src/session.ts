import type { ReplySettings } from '@ai-pier/core';
import type { PiSessionRecord } from './catalog.ts';
import type { PiRpc } from './rpc.ts';
import type { PiEvents } from './events.ts';

export type Owned = {
  candidate?: { rawId: string; file: string; cwd: string };
  rpc: PiRpc;
  events: PiEvents;
  record?: PiSessionRecord;
  selection?: ReplySettings;
  registered: boolean;
  busy: boolean;
};
