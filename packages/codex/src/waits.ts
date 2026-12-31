import type { ActivityWaitItem } from '@ai-pier/core';

/**
 * Pure projection of Codex multi-agent collaboration into the cross-runtime
 * wait contract.
 *
 * Facts are grounded in the real app-server item shape
 * (`type: 'collabAgentToolCall'` with camelCase `tool`, `receiverThreadIds`,
 * `agentsStates`) and the rollout tool vocabulary (`spawn_agent`, `wait_agent`,
 * `close_agent`, ...). A collab agent is a child *thread*: it is opened by
 * `spawnAgent`, observed through `agentsStates`, and closed by `closeAgent`.
 * `wait` is the parent's blocking receipt for those threads; while it is in
 * progress the main turn is `running` and the threads are the waited actors.
 */

export interface CollabCall {
  tool: string;
  status?: string;
  at?: string;
  receiverThreadIds: string[];
  agentId?: string;
  label?: string;
  agentsStates?: unknown;
}

type CollabKind = 'spawn' | 'wait' | 'close' | 'resume' | 'send' | 'interrupt' | 'other';

interface ThreadState {
  id: string;
  label?: string;
  since?: string;
  status?: string;
  closed: boolean;
  waited: boolean;
  waitOpen: boolean;
}

const INACTIVE_STATUSES = new Set([
  'completed',
  'complete',
  'done',
  'idle',
  'errored',
  'error',
  'failed',
  'interrupted',
  'shutdown',
  'not_found',
  'notfound',
  'closed',
  'cancelled',
  'canceled',
]);

const ACTIVE_STATUSES = new Set([
  'pending',
  'pending_init',
  'pendinginit',
  'initializing',
  'init',
  'running',
  'active',
  'inprogress',
  'in_progress',
  'compact',
]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    // Encrypted/opaque arguments (e.g. gAAAAA… content) are not parseable;
    // identity then comes from receiver ids or catalog parent links instead.
    return undefined;
  }
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (typeof entry === 'string') return entry;
      const r = record(entry);
      return stringField(r.threadId) ?? stringField(r.id) ?? stringField(r.agentId);
    })
    .filter((id): id is string => Boolean(id));
}

function normalizeTool(raw: unknown): CollabKind {
  const rawTool = stringField(raw)?.toLowerCase() ?? '';
  const tool = rawTool.replace(/^collaboration(?:__|[:./])/, '').replace(/[-_\s]+/g, '');
  if (tool === 'spawnagent' || tool === 'spawn') return 'spawn';
  if (tool === 'wait' || tool === 'waitagent') return 'wait';
  if (tool === 'closeagent' || tool === 'close') return 'close';
  if (tool === 'resumeagent' || tool === 'resume') return 'resume';
  if (tool === 'sendinput' || tool === 'sendmessage' || tool === 'send') return 'send';
  if (tool === 'interruptagent' || tool === 'interrupt') return 'interrupt';
  return 'other';
}

function isCollabItemType(type: string): boolean {
  const lower = type.toLowerCase();
  return lower === 'collabagenttoolcall' || lower === 'collab_agent_tool_call';
}

function clip(value: string, max = 120): string {
  const trimmed = value.trim().replace(/\s+/g, ' ');
  return trimmed.length > max ? trimmed.slice(0, max - 1) + '…' : trimmed;
}

/** Extract collab calls from app-server turn items (camelCase or snake_case). */
export function collabCallsFromItems(items: readonly unknown[], fallbackAt?: string): CollabCall[] {
  const calls: CollabCall[] = [];
  for (const rawItem of items) {
    const item = record(rawItem);
    const type = stringField(item.type) ?? '';
    if (isCollabItemType(type)) {
      calls.push(collabCallFromCollabItem(item, fallbackAt));
      continue;
    }
    // Legacy rollout projection emits raw function calls as dynamicToolCall.
    // Only the collab-only tool names are accepted here: the shell cell tool is
    // also named `wait` and must never be mistaken for wait_agent.
    if (type === 'dynamicToolCall' || type === 'functionCall' || type === 'function_call') {
      const tool = stringField(item.tool) ?? stringField(item.name);
      if (tool && COLLAB_TOOL_NAMES.has(normalizeTool(tool))) {
        calls.push(collabCallFromGenericItem(item, tool, fallbackAt));
      }
    }
  }
  return calls;
}

const COLLAB_TOOL_NAMES = new Set<CollabKind>([
  'spawn',
  'wait',
  'close',
  'resume',
  'send',
  'interrupt',
]);

function collabCallFromCollabItem(item: Record<string, unknown>, fallbackAt?: string): CollabCall {
  const args = record(item.arguments);
  const agents = item.agentsStates ?? item.agents_states;
  const receiver = idList(item.receiverThreadIds ?? item.receiver_thread_ids);
  const agentId =
    stringField(item.agentId) ??
    stringField(item.agent_id) ??
    stringField(args.agentId) ??
    stringField(args.agent_id);
  const label =
    stringField(item.agentName) ??
    stringField(item.agent_name) ??
    stringField(args.taskName) ??
    stringField(args.task_name);
  return {
    tool: stringField(item.tool) ?? stringField(args.tool) ?? '',
    status: stringField(item.status),
    at:
      stringField(item.startedAt) ??
      stringField(item.completedAt) ??
      (typeof item.startedAtMs === 'number'
        ? new Date(item.startedAtMs).toISOString()
        : fallbackAt),
    receiverThreadIds: receiver,
    ...(agentId && { agentId }),
    ...(label && { label: clip(label) }),
    ...(agents !== undefined && { agentsStates: agents }),
  };
}

function collabCallFromGenericItem(
  item: Record<string, unknown>,
  tool: string,
  fallbackAt?: string,
): CollabCall {
  const rawArgs = item.arguments ?? item.args ?? item.input;
  const args = record(typeof rawArgs === 'string' ? parseJson(rawArgs) : rawArgs);
  const receiver = idList(
    args.receiverThreadIds ?? args.receiver_thread_ids ?? args.threadIds ?? item.receiverThreadIds,
  );
  const agentId =
    stringField(args.agentId) ??
    stringField(args.agent_id) ??
    stringField(args.threadId) ??
    stringField(args.thread_id);
  const label = stringField(args.taskName) ?? stringField(args.task_name) ?? stringField(args.name);
  const at =
    stringField(item.startedAt) ??
    (typeof item.startedAtMs === 'number' ? new Date(item.startedAtMs).toISOString() : fallbackAt);
  return {
    tool,
    status: stringField(item.status),
    ...(at && { at }),
    receiverThreadIds: receiver,
    ...(agentId && { agentId }),
    ...(label && { label: clip(label) }),
    ...(item.contentItems !== undefined && { agentsStates: item.contentItems }),
  };
}

/** Extract collab calls from raw rollout JSONL frames. */
export function collabCallsFromRolloutRows(rows: readonly unknown[]): CollabCall[] {
  const calls: CollabCall[] = [];
  for (const row of rows) {
    const frame = record(row);
    const frameAt = stringField(frame.timestamp);
    const payload = record(frame.payload);
    const candidates: unknown[] = [];
    if (stringField(payload.type)?.toLowerCase().includes('collab')) candidates.push(payload);
    if (payload.item) candidates.push(payload.item);
    // Legacy rollout records collab tools as ordinary response_item function calls.
    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      const name = stringField(payload.name) ?? stringField(payload.tool);
      if (name && COLLAB_TOOL_NAMES.has(normalizeTool(name))) candidates.push(payload);
    }
    for (const candidate of candidates) {
      const item = record(candidate);
      const type = stringField(item.type) ?? '';
      if (type.toLowerCase().includes('collab')) {
        calls.push(...collabCallsFromItems([item], frameAt));
        continue;
      }
      if (type === 'function_call' || type === 'custom_tool_call') {
        calls.push(...collabCallsFromItems([item], frameAt));
      }
    }
  }
  return calls;
}

function extractAgentStateStatus(value: unknown): string | undefined {
  if (typeof value === 'string') return stringField(value)?.toLowerCase();
  const state = record(value);
  const direct = stringField(state.status) ?? stringField(state.state);
  if (direct) return direct.toLowerCase();
  // Raw rollout JSONL serializes Rust AgentStatus enums as externally tagged
  // single-key objects (e.g. `{ completed: "..." }`, `{ errored: "..." }`).
  const keys = Object.keys(state);
  if (keys.length === 1) {
    const tag = keys[0].toLowerCase();
    if (INACTIVE_STATUSES.has(tag) || ACTIVE_STATUSES.has(tag)) return tag;
  }
  return undefined;
}

function mergeAgentStates(threads: Map<string, ThreadState>, agentsStates: unknown) {
  if (!agentsStates) return;
  const entries: Array<[string, unknown]> = [];
  if (Array.isArray(agentsStates)) {
    for (const entry of agentsStates) {
      const r = record(entry);
      const id = stringField(r.threadId) ?? stringField(r.id) ?? stringField(r.agentId);
      if (id) entries.push([id, r]);
    }
  } else {
    const map = record(agentsStates);
    for (const [id, value] of Object.entries(map)) {
      if (typeof value === 'string' || (value && typeof value === 'object')) {
        entries.push([id, value]);
      }
    }
  }
  for (const [id, rawState] of entries) {
    const thread = threads.get(id) ?? { id, closed: false, waited: false, waitOpen: false };
    const status = extractAgentStateStatus(rawState);
    if (status) thread.status = status;
    if (rawState && typeof rawState === 'object') {
      const state = record(rawState);
      const name =
        stringField(state.name) ?? stringField(state.agentName) ?? stringField(state.displayName);
      if (name && !thread.label) thread.label = clip(name);
    }
    threads.set(id, thread);
  }
}

function isCallOpen(status: string | undefined): boolean {
  if (!status) return true;
  return !INACTIVE_STATUSES.has(status.toLowerCase());
}

/**
 * Reduce ordered collab calls to the threads still waited on. A thread is
 * emitted when it has not been closed and its latest agent state is active or
 * unknown, or when a `wait` receipt is still in progress for it.
 */
export function scanCollabWaits(calls: readonly CollabCall[]): ActivityWaitItem[] {
  const threads = new Map<string, ThreadState>();

  for (const call of calls) {
    const kind = normalizeTool(call.tool);
    mergeAgentStates(threads, call.agentsStates);

    const targets = new Set(call.receiverThreadIds);
    if (call.agentId) targets.add(call.agentId);

    if (kind === 'spawn') {
      for (const id of targets) {
        const existing = threads.get(id);
        const thread: ThreadState = existing ?? {
          id,
          closed: false,
          waited: false,
          waitOpen: false,
        };
        thread.closed = false;
        if (!thread.since && call.at) thread.since = call.at;
        if (call.label && !thread.label) thread.label = call.label;
        threads.set(id, thread);
      }
      continue;
    }

    if (kind === 'close') {
      for (const id of targets) {
        const thread = threads.get(id) ?? {
          id,
          closed: false,
          waited: false,
          waitOpen: false,
        };
        thread.closed = true;
        threads.set(id, thread);
      }
      continue;
    }

    if (kind === 'wait') {
      const open = isCallOpen(call.status);
      for (const id of targets) {
        const thread = threads.get(id) ?? {
          id,
          closed: false,
          waited: false,
          waitOpen: false,
        };
        thread.waited = open;
        thread.waitOpen = open;
        if (open && !thread.since && call.at) thread.since = call.at;
        threads.set(id, thread);
      }
    }
  }

  const items: ActivityWaitItem[] = [];
  for (const thread of threads.values()) {
    if (thread.closed) continue;
    const status = thread.status?.toLowerCase();
    const inactive = status ? INACTIVE_STATUSES.has(status) : false;
    const active = status ? ACTIVE_STATUSES.has(status) : true;
    const waitedNow = thread.waitOpen || thread.waited;
    // A finished/idle agent is not waited on unless a wait receipt is still open.
    if (!waitedNow && inactive) continue;
    if (!waitedNow && status && !active) continue;
    items.push({
      kind: 'thread',
      id: thread.id,
      ...(thread.label && { label: thread.label }),
      ...(thread.since && { since: thread.since }),
    });
  }
  return items;
}

/** Minimal thread shape needed for catalog parent/child projection. */
export interface ChildThreadLike {
  id: string;
  name?: string | null;
  parentThreadId?: string | null;
  status?: { type?: string; activeFlags?: string[] } | null;
  /** Recent open-turn evidence for notLoaded catalog rows. */
  fresh?: boolean;
  since?: string;
}

/**
 * Project live child threads from the catalog itself. `parentThreadId` is part
 * of the native thread schema; an `active` child (or a notLoaded child with a
 * fresh open turn) is a concrete waited actor even when the list path never
 * decodes collab items.
 */
export function childThreadWaitItems(children: readonly ChildThreadLike[]): ActivityWaitItem[] {
  const items: ActivityWaitItem[] = [];
  for (const child of children) {
    const type = child.status?.type;
    const live = type === 'active' || (type === 'notLoaded' && child.fresh === true);
    if (!live) continue;
    items.push({
      kind: 'thread',
      id: child.id,
      ...(child.name && { label: clip(child.name) }),
      ...(child.since && { since: child.since }),
    });
  }
  return items;
}

/** Merge wait groups by native id; the same actor from two sources stays one row. */
export function mergeThreadWaits(
  ...groups: readonly (readonly ActivityWaitItem[])[]
): ActivityWaitItem[] {
  const byId = new Map<string, ActivityWaitItem>();
  const idless: ActivityWaitItem[] = [];
  for (const group of groups) {
    for (const item of group) {
      if (!item.id) {
        idless.push(item);
        continue;
      }
      const existing = byId.get(item.id);
      if (!existing) {
        byId.set(item.id, { ...item });
        continue;
      }
      const label = existing.label ?? item.label;
      const since = existing.since ?? item.since;
      const count = Math.max(existing.count ?? 1, item.count ?? 1);
      byId.set(item.id, { ...existing, ...(label && { label }), ...(since && { since }), count });
    }
  }
  return [...byId.values(), ...idless];
}
