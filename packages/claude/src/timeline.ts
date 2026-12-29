import { claudeImages } from './images.ts';
import { blocksFrom } from './synthetic-messages.ts';
import { projectTurns, terminalStops, type HistoryRow } from './turns.ts';
export { latestOpenTurn, unfinishedTurns } from './turns.ts';
import { PierError, type Message, type Presentation } from '@ai-pier/core';
import { askUserQuestion } from '../../question-answers.ts';
import {
  applyResult,
  attachment,
  object,
  string,
  toolCall,
  type Block,
  type ToolMessage,
} from './tool-step.ts';

type PlanStepStatus = 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed' | 'cancelled';

interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

interface TrackedTask {
  id: string;
  text: string;
  status: PlanStepStatus;
}

type ToolPresentation = Extract<Presentation, { kind: 'tool' }>;

type PendingTaskOp =
  | {
      kind: 'task_create';
      epoch: number;
      outcome: 'pending' | 'completed' | 'failed';
      message: Message;
      tool: ToolPresentation;
      provisionalId: string;
      inputText: string;
      resolvedId?: string;
      resolvedText?: string;
      resolvedStatus?: PlanStepStatus;
    }
  | {
      kind: 'task_update';
      epoch: number;
      outcome: 'pending' | 'completed' | 'failed';
      message: Message;
      tool: ToolPresentation;
      taskId: string;
      isDelete: boolean;
      nextSubject?: string;
      nextStatus?: PlanStepStatus;
    };

type PendingPlan =
  | {
      kind: 'todo';
      message: Message;
      tool: ToolPresentation;
    }
  | PendingTaskOp;

function applyTaskOp(state: TrackedTask[], op: PendingTaskOp): boolean {
  if (op.kind === 'task_create') {
    state.push({
      id: op.resolvedId ?? op.provisionalId,
      text: op.resolvedText ?? op.inputText,
      status: op.resolvedStatus ?? 'pending',
    });
    return true;
  }
  const idx = op.taskId ? state.findIndex((task) => task.id === op.taskId) : -1;
  if (idx >= 0) {
    if (op.isDelete) {
      state.splice(idx, 1);
      return true;
    }
    if (op.nextSubject) state[idx].text = op.nextSubject;
    if (op.nextStatus) state[idx].status = op.nextStatus;
    return true;
  }
  if (!op.isDelete && op.taskId && op.nextSubject) {
    state.push({
      id: op.taskId,
      text: op.nextSubject,
      status: op.nextStatus ?? 'pending',
    });
    return true;
  }
  return false;
}

function normalizePlanStatus(raw: unknown): PlanStepStatus {
  const token =
    typeof raw === 'string'
      ? raw
          .trim()
          .replace(/([a-z])([A-Z])/g, '$1_$2')
          .toLowerCase()
          .replace(/[\s-]+/g, '_')
      : '';
  switch (token) {
    case 'in_progress':
    case 'inprogress':
    case 'running':
    case 'active':
    case 'working':
      return 'in_progress';
    case 'completed':
    case 'complete':
    case 'done':
    case 'finished':
    case 'success':
      return 'completed';
    case 'skipped':
    case 'skip':
      return 'skipped';
    case 'failed':
    case 'fail':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
    case 'aborted':
      return 'cancelled';
    case 'pending':
    case 'todo':
    case 'not_started':
    case 'queued':
    default:
      return 'pending';
  }
}

function parseTodos(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const item = object(entry);
    const text = (
      string(item.content) ||
      string(item.activeForm) ||
      string(item.subject) ||
      string(item.text) ||
      ''
    ).trim();
    if (!text) return [];
    return [{ text, status: normalizePlanStatus(item.status) }];
  });
}

function extractResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        const p = object(part);
        return p.type === 'text' ? (string(p.text) ?? '') : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  const obj = object(content);
  return string(obj.text) ?? string(obj.message) ?? '';
}

function extractResultObjects(content: unknown, rowResult?: unknown): Block[] {
  const candidates: Block[] = [];
  const pushIfObject = (value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      candidates.push(value as Block);
    } else if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            candidates.push(parsed as Block);
          }
        } catch {
          // Ignore non-JSON tool result text.
        }
      }
    }
  };
  pushIfObject(content);
  if (Array.isArray(content)) {
    for (const part of content) {
      const p = object(part);
      if (p.type === 'text' && typeof p.text === 'string') pushIfObject(p.text);
      else pushIfObject(part);
    }
  }
  pushIfObject(rowResult);
  return candidates;
}

function extractCreatedTask(
  content: unknown,
  rowResult?: unknown,
): { id?: string; subject?: string; status?: string } {
  for (const obj of extractResultObjects(content, rowResult)) {
    const task = object(obj.task);
    const rawId = task.id ?? obj.taskId ?? obj.id;
    const id =
      typeof rawId === 'string' && rawId.trim()
        ? rawId.trim()
        : typeof rawId === 'number' && Number.isFinite(rawId)
          ? String(rawId)
          : undefined;
    const subject = (string(task.subject) ?? string(obj.subject))?.trim() || undefined;
    const status = (string(task.status) ?? string(obj.status))?.trim() || undefined;
    if (id || subject) return { id, subject, status };
  }
  const text = extractResultText(content);
  const match =
    /\bTask\s+#?([A-Za-z0-9_-]+)\s+created\b/i.exec(text) ??
    /\bCreated\s+task\s+#?([A-Za-z0-9_-]+)\b/i.exec(text);
  return match ? { id: match[1] } : {};
}

function revertToTool(message: Message, tool: ToolPresentation) {
  message.role = 'tool';
  message.nativeType = 'tool_use';
  message.text = tool.name;
  message.presentation = tool;
}

const isCall = (type: string) =>
  type === 'tool_use' || type === 'server_tool_use' || type === 'mcp_tool_use';
const isResult = (type: string) => type === 'tool_result' || type.endsWith('_tool_result');

function describe(
  block: Block,
  type: string,
): { text: string; presentation?: Presentation } | undefined {
  switch (type) {
    case 'text': {
      const text = string(block.text);
      return text ? { text } : undefined;
    }
    case 'thinking':
    case 'redacted_thinking': {
      // Anthropic exposes displayable thinking in `thinking`. Signatures and redacted data are opaque.
      const text =
        type === 'thinking' && block.display !== 'omitted' ? string(block.thinking) : undefined;
      return {
        text: text ?? '',
        presentation: { kind: 'reasoning', ...(!text && { redacted: true }) },
      };
    }
    case 'image':
    case 'document':
    case 'container_upload': {
      const file = attachment(block);
      return { text: file.name ?? (type === 'image' ? '图片' : '文件'), presentation: file };
    }
    case 'compaction':
      return { text: '', presentation: { kind: 'notice', title: '上下文已压缩' } };
    case 'tool_reference':
      return {
        text: string(block.tool_name) ?? '',
        presentation: { kind: 'notice', title: '工具引用' },
      };
    case 'fallback':
      return {
        text: '',
        presentation: {
          kind: 'notice',
          title: '模型切换',
          detail: {
            from: string(block.from),
            to: string(block.to),
            trigger: string(block.trigger),
          },
        },
      };
    default:
      return { text: '', presentation: { kind: 'notice', title: type } };
  }
}

function rowHasCall(blocks: readonly Block[]): boolean {
  return blocks.some((block) => isCall(string(block.type) ?? ''));
}

/**
 * Derive assistant message phase from Claude's native block structure and stop_reason.
 * Claude Code can persist a single provider response as either one combined row or
 * consecutive per-block rows (e.g. thinking -> text -> tool_use) sharing message.id.
 */
function assistantPhases(rows: readonly HistoryRow[]): Array<Message['phase']> {
  const phases: Array<Message['phase']> = new Array(rows.length);
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (
      row.type !== 'assistant' ||
      row.is_meta ||
      row.history_gap ||
      row.isCompactSummary ||
      row.apiFailure
    ) {
      i++;
      continue;
    }
    const groupStart = i;
    const firstMsg = object(row.message);
    const groupMessageId = string(firstMsg.id);
    let prevStop = string(firstMsg.stop_reason);
    i++;
    while (i < rows.length) {
      const next = rows[i];
      if (
        next.type !== 'assistant' ||
        next.is_meta ||
        next.history_gap ||
        next.isCompactSummary ||
        next.apiFailure
      ) {
        break;
      }
      const nextMsg = object(next.message);
      const nextMessageId = string(nextMsg.id);
      if (groupMessageId && nextMessageId) {
        if (nextMessageId !== groupMessageId) break;
      } else {
        if (groupMessageId || nextMessageId) break;
        if (prevStop === 'tool_use' || (prevStop && terminalStops.has(prevStop))) break;
      }
      prevStop = string(nextMsg.stop_reason) ?? prevStop;
      i++;
    }
    let lastToolRow = -1;
    for (let j = groupStart; j < i; j++) {
      const msg = object(rows[j].message);
      if (string(msg.stop_reason) === 'tool_use' || rowHasCall(blocksFrom(msg))) {
        lastToolRow = j;
      }
    }
    for (let j = groupStart; j < i; j++) {
      phases[j] = j <= lastToolRow ? 'commentary' : 'final_answer';
    }
  }
  return phases;
}

export function convertMessages(
  rows: HistoryRow[],
  id: string,
  projection = projectTurns(rows),
): Message[] {
  const messages: Message[] = [];
  const pending = new Map<string, ToolMessage>();
  const pendingPlans = new Map<string, PendingPlan>();
  const phases = assistantPhases(rows);
  let baseTasks: TrackedTask[] = [];
  const pendingTaskOps: PendingTaskOp[] = [];
  let nextTaskSeq = 1;
  let taskEpoch = 0;

  const bumpTaskSeq = (taskId: string) => {
    if (/^\d+$/.test(taskId)) {
      const parsed = Number.parseInt(taskId, 10);
      if (Number.isSafeInteger(parsed) && parsed >= nextTaskSeq) nextTaskSeq = parsed + 1;
    }
  };
  const allocateTaskId = () => {
    const used = new Set(baseTasks.map((task) => task.id));
    for (const op of pendingTaskOps) {
      if (op.outcome === 'failed') continue;
      if (op.kind === 'task_create') used.add(op.resolvedId ?? op.provisionalId);
      else if (op.taskId) used.add(op.taskId);
    }
    while (used.has(String(nextTaskSeq))) nextTaskSeq++;
    return String(nextTaskSeq++);
  };
  const recomputePendingTasks = () => {
    const state = baseTasks.map((task) => ({ ...task }));
    for (const op of pendingTaskOps) {
      if (op.outcome === 'failed') {
        revertToTool(op.message, op.tool);
        continue;
      }
      const mutated = applyTaskOp(state, op);
      if (mutated && state.length > 0) {
        op.message.role = 'assistant';
        op.message.nativeType = 'plan';
        op.message.text = '';
        op.message.presentation = {
          kind: 'plan',
          steps: state.map(({ text, status }) => ({ text, status })),
        };
      } else {
        revertToTool(op.message, op.tool);
      }
    }
    while (pendingTaskOps.length > 0 && pendingTaskOps[0].outcome !== 'pending') {
      const settled = pendingTaskOps.shift()!;
      if (settled.outcome === 'completed') {
        applyTaskOp(baseTasks, settled);
      }
    }
  };

  for (const [rowIndex, row] of rows.entries()) {
    if (row.session_id !== id)
      throw new PierError('source_identity_mismatch', 'Claude 历史不属于这段会话', 502);
    const turnId = projection.turnIds[rowIndex];
    const failure = row.apiFailure;
    if (failure) {
      messages.push({
        id: row.uuid + ':0',
        sourceMessageId: row.uuid,
        role: 'system',
        nativeType: 'api_error',
        at: row.timestamp,
        turnId,
        text: failure,
        presentation: { kind: 'notice', title: failure, status: 'failed' },
      });
      continue;
    }
    if (row.history_gap) {
      baseTasks = [];
      pendingTaskOps.length = 0;
      nextTaskSeq = 1;
      taskEpoch++;
      messages.push({
        id: row.uuid + ':history-gap',
        role: 'system',
        nativeType: 'history_gap',
        at: row.timestamp,
        text: '',
        presentation: {
          kind: 'notice',
          title: '历史分段',
          detail: '原生压缩记录缺少前后关联，以下内容属于独立历史段。',
        },
      });
      continue;
    }
    const input = projection.inputs.get(row);
    const blocks = input?.blocks ?? blocksFrom(object(row.message));
    if (row.isCompactSummary) {
      messages.push({
        id: row.uuid + ':0',
        role: 'system',
        nativeType: 'compact_summary',
        contextCompacted: true,
        at: row.timestamp,
        turnId,
        text: '',
        presentation: { kind: 'notice', title: '上下文已压缩' },
      });
      continue;
    }
    const rowPhase = phases[rowIndex];
    const singleResultRow = blocks.filter((b) => isResult(string(b.type) ?? '')).length === 1;
    const rowToolResult = singleResultRow ? (row.toolUseResult ?? row.tool_use_result) : undefined;
    for (const [index, block] of blocks.entries()) {
      const type = string(block.type) ?? 'unknown';
      const base = {
        id: row.uuid + ':' + index,
        sourceMessageId: row.uuid,
        at: row.timestamp,
        nativeType: type,
        ...(type === 'compaction' && { contextCompacted: true }),
        turnId,
      };
      const notices = input?.notices.get(index);
      if (notices) {
        for (const [ordinal, notice] of notices.entries()) {
          const id = ordinal ? base.id + '/notice/' + ordinal : base.id;
          messages.push({ ...base, ...notice, id, role: 'system' });
        }
      } else if (isCall(type)) {
        const tool = toolCall(block, type);
        const nativeName = type === 'tool_use' ? string(block.name) : undefined;
        if (nativeName === 'TodoWrite') {
          const steps = parseTodos(object(block.input).todos);
          if (steps.length > 0) {
            const message: Message = {
              ...base,
              role: 'assistant',
              nativeType: 'plan',
              text: '',
              presentation: { kind: 'plan', steps },
            };
            messages.push(message);
            if (tool.callId) pendingPlans.set(tool.callId, { kind: 'todo', message, tool });
            continue;
          }
        } else if (nativeName === 'TaskCreate') {
          const input = object(block.input);
          const text = (string(input.subject) || string(input.description) || '').trim();
          if (text) {
            const message: Message = { ...base, role: 'tool', text: tool.name, presentation: tool };
            messages.push(message);
            const op: PendingTaskOp = {
              kind: 'task_create',
              epoch: taskEpoch,
              outcome: tool.callId ? 'pending' : 'completed',
              message,
              tool,
              provisionalId: allocateTaskId(),
              inputText: text,
            };
            pendingTaskOps.push(op);
            if (tool.callId) pendingPlans.set(tool.callId, op);
            recomputePendingTasks();
            continue;
          }
        } else if (nativeName === 'TaskUpdate') {
          const input = object(block.input);
          const rawTaskId = input.taskId;
          const taskId =
            typeof rawTaskId === 'string'
              ? rawTaskId.trim()
              : typeof rawTaskId === 'number' && Number.isFinite(rawTaskId)
                ? String(rawTaskId)
                : '';
          const rawStatus = string(input.status)?.trim();
          const isDelete = rawStatus?.toLowerCase() === 'deleted';
          const nextSubject = string(input.subject)?.trim() || undefined;
          const nextStatus = rawStatus && !isDelete ? normalizePlanStatus(rawStatus) : undefined;
          if (taskId) {
            const message: Message = { ...base, role: 'tool', text: tool.name, presentation: tool };
            messages.push(message);
            const op: PendingTaskOp = {
              kind: 'task_update',
              epoch: taskEpoch,
              outcome: tool.callId ? 'pending' : 'completed',
              message,
              tool,
              taskId,
              isDelete,
              nextSubject,
              nextStatus,
            };
            if (!isDelete && nextSubject) bumpTaskSeq(taskId);
            pendingTaskOps.push(op);
            if (tool.callId) pendingPlans.set(tool.callId, op);
            recomputePendingTasks();
            continue;
          }
        }
        const message: ToolMessage = { ...base, role: 'tool', text: tool.name, presentation: tool };
        messages.push(message);
        if (tool.callId) pending.set(tool.callId, message);
      } else if (isResult(type)) {
        const callId = string(block.tool_use_id);
        const meta = object(row.tool_result_meta?.find((result) => result.id === callId));
        const pendingPlan = callId ? pendingPlans.get(callId) : undefined;
        if (pendingPlan) {
          applyResult(pendingPlan.tool, block, meta);
          pendingPlans.delete(callId!);
          const resultObjs = extractResultObjects(block.content, rowToolResult);
          if (
            pendingPlan.kind === 'task_update' &&
            pendingPlan.tool.status === 'completed' &&
            resultObjs.some((obj) => obj.success === false)
          ) {
            pendingPlan.tool.status = 'failed';
          }
          if (pendingPlan.kind === 'todo') {
            if (pendingPlan.tool.status !== 'completed') {
              revertToTool(pendingPlan.message, pendingPlan.tool);
            } else {
              for (const obj of resultObjs) {
                if (Array.isArray(obj.newTodos)) {
                  const updated = parseTodos(obj.newTodos);
                  if (updated.length > 0) {
                    pendingPlan.message.presentation = { kind: 'plan', steps: updated };
                  } else {
                    revertToTool(pendingPlan.message, pendingPlan.tool);
                  }
                  break;
                }
              }
            }
          } else {
            if (pendingPlan.tool.status !== 'completed') {
              pendingPlan.outcome = 'failed';
              if (pendingPlan.epoch !== taskEpoch) {
                revertToTool(pendingPlan.message, pendingPlan.tool);
              }
            } else {
              pendingPlan.outcome = 'completed';
              if (pendingPlan.kind === 'task_create') {
                const created = extractCreatedTask(block.content, rowToolResult);
                if (created.id) {
                  pendingPlan.resolvedId = created.id;
                  if (pendingPlan.epoch === taskEpoch) bumpTaskSeq(created.id);
                }
                if (created.subject) pendingPlan.resolvedText = created.subject;
                if (created.status)
                  pendingPlan.resolvedStatus = normalizePlanStatus(created.status);
              }
            }
            if (pendingPlan.epoch === taskEpoch) {
              recomputePendingTasks();
            }
          }
        } else {
          const call = callId ? pending.get(callId) : undefined;
          const tool = call?.presentation ?? {
            kind: 'tool',
            name: type,
            callId,
            status: 'unknown',
          };
          applyResult(tool, block, meta);
          if (callId) pending.delete(callId);
          if (!call) messages.push({ ...base, role: 'tool', text: tool.name, presentation: tool });
          if (
            call?.nativeType === 'tool_use' &&
            tool.name === 'AskUserQuestion' &&
            tool.status === 'completed'
          ) {
            const result = object(rowToolResult);
            const text = extractResultText(block.content);
            const card = askUserQuestion(object(tool.input).questions, text, result);
            if (card) Object.assign(call, card);
            else if (typeof result.response === 'string' && !text.includes(result.response.trim()))
              tool.output = { content: tool.output, response: result.response };
          }
          if (
            call?.nativeType === 'tool_use' &&
            tool.name === 'TaskList' &&
            tool.status === 'completed'
          ) {
            let synced = false;
            for (const obj of extractResultObjects(block.content, rowToolResult)) {
              if (!Array.isArray(obj.tasks)) continue;
              for (const rawTask of obj.tasks) {
                const entry = object(rawTask);
                const rawId = entry.id;
                const taskId =
                  typeof rawId === 'string' && rawId.trim()
                    ? rawId.trim()
                    : typeof rawId === 'number' && Number.isFinite(rawId)
                      ? String(rawId)
                      : '';
                const text = (
                  string(entry.subject) ||
                  string(entry.description) ||
                  string(entry.text) ||
                  ''
                ).trim();
                const rawStatus = string(entry.status)?.trim();
                if (!taskId || !text || rawStatus?.toLowerCase() === 'deleted') continue;
                const status = normalizePlanStatus(rawStatus);
                const existing = baseTasks.find((task) => task.id === taskId);
                if (existing) {
                  existing.text = text;
                  existing.status = status;
                } else {
                  baseTasks.push({ id: taskId, text, status });
                  bumpTaskSeq(taskId);
                }
                synced = true;
              }
              break;
            }
            if (synced && pendingTaskOps.length > 0) {
              recomputePendingTasks();
            }
          }
        }
        for (const image of claudeImages(block, id, row.uuid, index)) {
          messages.push({
            ...base,
            id: base.id + '/image/' + image.ordinal,
            nativeType: 'tool_result.image',
            role: 'tool',
            text: image.name,
            presentation: {
              kind: 'attachment',
              name: image.name,
              mediaType: image.mime,
              imageSource: 'viewed',
              imageKey: image.key,
            },
          });
        }
      } else {
        const item = describe(block, type);
        if (item?.presentation?.kind === 'attachment' && type === 'image') {
          const [image] = claudeImages(block, id, row.uuid, index);
          if (image)
            Object.assign(item.presentation, {
              imageKey: image.key,
              imageSource: row.type === 'user' ? 'input' : 'generated',
              name: image.name,
            });
        }
        if (item) {
          messages.push({
            ...base,
            role: row.is_meta || (input && !input.isPrompt) ? 'system' : row.type,
            ...(rowPhase && type === 'text' && { phase: rowPhase }),
            ...item,
          });
        }
      }
    }
  }
  return messages;
}
