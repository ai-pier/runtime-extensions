import { createHash } from 'node:crypto';
import { codexToolItem } from '@ai-pier/codex-runtime/protocol';
import {
  PierError,
  type FileChange,
  type Message,
  type Presentation,
  type StepStatus,
  type ToolBody,
  type ToolBodyRef,
} from '@ai-pier/core';
import { visualizationParts } from './visualization.ts';
import { imagesOf } from './images.ts';
import { isRolloutTool } from './legacy.ts';
import { asyncQuestions, questionReplies } from './questions.ts';
import type { FullThread } from './protocol.ts';

type Item = FullThread['turns'][number]['items'][number];
type Turn = FullThread['turns'][number];
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const num = (value: unknown) => (typeof value === 'number' ? value : undefined);
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function lines(value: unknown, separator = '\n'): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .map((part) => (typeof part === 'string' ? part : str(object(part).text)))
    .filter(Boolean)
    .join(separator);
}
function status(native: unknown, success: unknown): StepStatus {
  if (success === false || native === 'failed' || native === 'error' || native === 'declined')
    return 'failed';
  if (success === true || native === 'completed' || native === 'success') return 'completed';
  if (native === 'inProgress' || native === 'running') return 'running';
  if (native === 'interrupted' || native === 'cancelled' || native === 'canceled')
    return 'interrupted';
  return 'unknown';
}

// Binary content is represented as media metadata. Do not send model/provider-private encrypted reasoning or base64 blobs to the UI.
function publicValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicValue);
  if (!value || typeof value !== 'object')
    return typeof value === 'string' && /^data:[^,]*;base64,/i.test(value) ? '[内嵌媒体]' : value;
  const record = object(value);
  const safe: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(record)) {
    if (['encrypted_content', 'encryptedContent', 'signature', '_meta'].includes(key)) continue;
    if (
      (key === 'data' || key === 'base64') &&
      ['image', 'audio', 'document', 'base64'].includes(str(record.type))
    )
      continue;
    Object.defineProperty(safe, key, { value: publicValue(field), enumerable: true });
  }
  return safe;
}
function files(value: unknown): FileChange[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const c = object(raw);
    const k = object(c.kind);
    return typeof c.path === 'string'
      ? [
          {
            path: c.path,
            kind: str(k.type) || undefined,
            diff: typeof c.diff === 'string' ? c.diff : undefined,
            movePath: str(k.move_path) || undefined,
          },
        ]
      : [];
  });
}
function planSteps(value: unknown) {
  const plan = object(value).plan;
  if (!Array.isArray(plan)) return undefined;
  return plan.flatMap((raw) => {
    const v = object(raw);
    return typeof v.step === 'string' && typeof v.status === 'string'
      ? [{ text: v.step, status: v.status }]
      : [];
  });
}
// The native display form can switch quoting mid-argument. Decode that single word without shell expansion.
function commandTitle(command: unknown) {
  const knownShell =
    /^(?:(?:\/bin|\/usr\/bin|\/usr\/local\/bin|\/opt\/homebrew\/bin)\/)?(?:sh|bash|dash|zsh|ash|ksh)$/;
  if (Array.isArray(command)) {
    const [shell, flag, body] = command;
    return command.length === 3 &&
      typeof shell === 'string' &&
      knownShell.test(shell) &&
      (flag === '-lc' || flag === '-c') &&
      typeof body === 'string'
      ? body
      : command.map(str).join(' ');
  }
  const literal = str(command);
  const wrapper = /^(\S+) -(?:lc|c) /u.exec(literal);
  if (!wrapper || !knownShell.test(wrapper[1])) return literal;
  const body = literal.slice(wrapper[0].length);
  if (!body.startsWith("'") && !body.startsWith('"')) return literal;
  const fragment = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\(['"\\])/gy;
  let pos = 0,
    result = '';
  while (pos < body.length) {
    const part = fragment.exec(body);
    if (!part) return literal;
    result +=
      part[1] ??
      part[2]?.replace(/\\(["`$\\\n])/g, (_, ch: string) => (ch === '\n' ? '' : ch)) ??
      part[3];
    pos = fragment.lastIndex;
  }
  return result;
}
function display(p: Item, turn: Turn, threadId: string): Message[] {
  const timestamp =
    num(p.startedAtMs) ?? (turn.startedAt == null ? undefined : turn.startedAt * 1000);
  const base = {
    id: turn.id + '/' + p.id,
    turnId: turn.id,
    nativeType: p.type,
    ...(p.type === 'userMessage' && {
      sourceMessageId: str(p.clientId) || str(p.sourceMessageId) || p.id,
    }),
    ...(p.type === 'agentMessage' && { sourceMessageId: str(p.sourceMessageId) || p.id }),
    ...(p.type === 'agentMessage' &&
      (p.phase === 'final_answer' || p.phase === 'commentary') && {
        phase: p.phase as 'commentary' | 'final_answer',
      }),
    ...(typeof p.completedAtMs === 'number' && {
      completedAt: new Date(p.completedAtMs).toISOString(),
    }),
    ...(timestamp === undefined ? {} : { at: new Date(timestamp).toISOString() }),
  };
  const msg = (role: Message['role'], text: string, presentation?: Presentation): Message => ({
    ...base,
    role,
    text,
    ...(presentation ? { presentation } : {}),
  });
  const execution = codexToolItem(p);
  const tool = (name: string, input?: unknown, output?: unknown, changes?: FileChange[]): Message =>
    msg('tool', name, {
      kind: 'tool',
      name,
      callId: p.id,
      ...(execution?.kind === 'command' && {
        actionKind: 'command' as const,
        command: {
          text: commandTitle(p.command),
        },
      }),
      status: execution?.status ?? status(p.status, p.success),
      input: publicValue(input),
      output: publicValue(output),
      durationMs: num(p.durationMs),
      exitCode: num(p.exitCode),
      changes,
    });
  const notice = (title: string, detail?: unknown): Message =>
    msg('system', title, { kind: 'notice', title, detail: publicValue(detail) });
  if (execution?.kind === 'command') {
    return [
      tool(
        '执行命令',
        {
          ...execution.input,
          actions: p.commandActions,
          source: p.source,
          scriptPath: p.scriptPath,
        },
        execution.output,
      ),
    ];
  }
  if (execution?.kind === 'fileChange')
    return [tool('修改文件', undefined, undefined, files(execution.input.changes))];
  switch (p.type) {
    case 'userMessage': {
      const content = Array.isArray(p.content) ? p.content : [];
      const text = content
        .map((v) => {
          if (v?.type === 'skill' || v?.type === 'mention') return '@' + str(v.name);
          if (!['text', 'input_text', 'inputText'].includes(v?.type)) return '';
          const value = str(v.text);
          return (
            questionReplies(value)
              ?.map((reply) => reply.answer)
              .join('\n') ?? value
          );
        })
        .filter(Boolean)
        .join('\n');
      const messages = text ? [msg('user', text)] : [];
      const photos = imagesOf(p, turn.id, threadId);
      for (const [i, raw] of content.entries()) {
        const a = object(raw);
        const type = str(a.type);
        if (!['image', 'localImage', 'audio', 'localAudio'].includes(type)) continue;
        const mediaType = type.toLowerCase().includes('audio') ? 'audio' : 'image';
        const fact = photos.find((f) => f.index === i);
        const name = fact?.name || str(a.path) || (mediaType === 'image' ? '图片' : '音频');
        messages.push({
          ...msg('user', name, {
            kind: 'attachment',
            name,
            mediaType,
            ...(fact && { imageKey: fact.key, imageSource: fact.source }),
          }),
          id: base.id + '/attachment/' + i,
        });
      }
      return messages;
    }
    case 'agentMessage': {
      const messages: Message[] = [];
      const prompts = asyncQuestions(p);
      // Codex repeats the structured questions as a Markdown projection in the same item.
      const projection = prompts
        ?.map((q) => [q.title, ...(q.options ?? []).map((o) => '- ' + o)].join('\n'))
        .join('\n\n');
      const text =
        prompts && p.text === projection ? prompts.map((q) => q.title).join('\n\n') : p.text;
      if (typeof text === 'string' && text) {
        for (const [i, part] of visualizationParts(text, threadId, turn.id, p.id).entries()) {
          let out: Message;
          if ('text' in part) out = msg('assistant', part.text);
          else if ('ref' in part)
            out = msg('assistant', part.ref.title, {
              kind: 'visualization',
              htmlKey: part.ref.key,
              mode: part.ref.mode,
              title: part.ref.title,
            });
          else
            out = msg('assistant', '可视化引用无效', { kind: 'notice', title: '可视化引用无效' });
          messages.push({ ...out, id: i === 0 ? base.id : base.id + '/part/' + i });
        }
      }
      if (prompts) {
        for (const [index, q] of prompts.entries()) {
          messages.push({
            ...msg('assistant', q.title, {
              kind: 'notice',
              title: q.title,
              detail: q.options ?? undefined,
            }),
            id: base.id + '/question/' + index,
          });
        }
      }
      return messages;
    }
    case 'reasoning': {
      const visible = lines(p.summary, '\n\n').trim();
      // An empty public summary is common in thread/read. The reasoning item itself
      // does not assert redaction and carries no displayable transcript content.
      return visible.trim() ? [msg('assistant', visible, { kind: 'reasoning' })] : [];
    }
    case 'plan':
      return [msg('assistant', str(p.text), { kind: 'plan' })];
    case 'dynamicToolCall': {
      const name = [str(p.namespace), str(p.tool)].filter(Boolean).join('.');
      if (
        str(p.tool).split('.').at(-1) === 'update_plan' &&
        status(p.status, p.success) === 'completed'
      ) {
        const steps = planSteps(p.arguments);
        if (steps?.length)
          return [
            msg('assistant', str(object(p.arguments).explanation) || '计划更新', {
              kind: 'plan',
              steps,
            }),
          ];
      }
      return [tool(name || '工具调用', p.arguments, p.contentItems)];
    }
    case 'mcpToolCall':
      return [
        tool(
          [str(p.server), str(p.tool)].filter(Boolean).join(' / '),
          p.arguments,
          p.error ?? p.result,
        ),
      ];
    case 'functionCallOutput':
      return [tool([str(p.namespace), str(p.name)].filter(Boolean).join('.'), undefined, p.output)];
    case 'collabAgentToolCall':
      return [
        tool(
          str(p.tool) || '子 Agent 调用',
          {
            prompt: p.prompt,
            senderThreadId: p.senderThreadId,
            receiverThreadIds: p.receiverThreadIds,
            model: p.model,
            reasoningEffort: p.reasoningEffort,
          },
          p.agentsStates,
        ),
      ];
    case 'subAgentActivity':
      return [
        notice('子 Agent 活动', {
          kind: p.kind,
          threadId: p.agentThreadId,
          path: p.agentPath,
          model: p.model,
          reasoningEffort: p.reasoningEffort,
        }),
      ];
    case 'webSearch':
      return [tool('网页搜索', { query: p.query, action: p.action }, p.results)];
    case 'imageView':
    case 'imageGeneration': {
      const [fact] = imagesOf(p, turn.id, threadId);
      const name = fact?.name || (p.type === 'imageView' ? '查看图片' : '生成图片');
      if (p.failure) return [tool('生成图片', p.revisedPrompt, p.failure)];
      const preview = msg('tool', name, {
        kind: 'attachment',
        name,
        mediaType: 'image',
        ...(fact && { imageKey: fact.key, imageSource: fact.source }),
      });
      if (p.type === 'imageGeneration') return [preview];
      const readPath = fact && 'file' in fact.asset ? fact.asset.file : undefined;
      const read = msg('tool', 'Read', {
        kind: 'tool',
        actionKind: 'read',
        name: 'Read',
        callId: p.id,
        readPath,
        input: { file_path: readPath },
        status:
          num(p.completedAtMs) !== undefined || turn.status === 'completed'
            ? 'completed'
            : 'unknown',
      });
      // Keep the original attachment ID and native resource key when adding the action that produced it.
      return [{ ...read, id: base.id + '/read' }, preview];
    }
    case 'sleep':
      return [tool('等待', { durationMs: p.durationMs })];
    case 'enteredReviewMode':
      return [notice('开始评审', p.review)];
    case 'exitedReviewMode':
      return [notice('结束评审', p.review)];
    case 'hookPrompt':
      return [notice('Hook 提示', lines(p.fragments))];
    case 'contextCompaction':
      return [notice('Codex 已压缩上下文')];
    default:
      return [notice('Codex 事件 · ' + p.type)];
  }
}

function toolBody({ command, input, output, changes }: ToolBody): ToolBody {
  return { command, input, output, changes };
}

function bodyRevision(payload: string) {
  return createHash('sha256').update('pier.codex.tool.v1\0').update(payload).digest('hex');
}

const terminal = (status: string) => ['completed', 'failed', 'interrupted'].includes(status);

function deferTool(message: Message, item: Item, turn: Turn): Message {
  const tool = message.presentation;
  if (
    tool?.kind !== 'tool' ||
    tool.status === 'running' ||
    !(terminal(turn.status) || terminal(tool.status))
  )
    return message;
  const { command, input, output, changes, ...summary } = tool;
  const payload = JSON.stringify({ command, input, output, changes });
  // Small records are cheaper to deliver inline than through an extra request.
  if (Buffer.byteLength(payload) <= 1024) return message;
  return {
    ...message,
    presentation: {
      ...summary,
      ...(command && {
        command: {
          text: command.text.length > 160 ? command.text.slice(0, 160) + '…' : command.text,
        },
      }),
      ...(changes?.length && {
        changes: changes.map(({ path, kind, movePath }) => ({ path, kind, movePath })),
      }),
      bodyRef: { turnId: turn.id, itemId: item.id, revision: bodyRevision(payload) },
    },
  };
}

export function readToolBody(item: Item, ref: ToolBodyRef, threadId: string): ToolBody {
  const tool = display(item, { id: ref.turnId, status: 'unknown', items: [] }, threadId).find(
    ({ presentation }) => presentation?.kind === 'tool',
  )?.presentation;
  if (tool?.kind !== 'tool' || item.id !== ref.itemId)
    throw new PierError('tool_body_unavailable', '没有找到这条工具记录。', 404);
  const body = toolBody(tool);
  if (bodyRevision(JSON.stringify(body)) !== ref.revision)
    throw new PierError('tool_body_changed', '这条工具记录已更新，请刷新会话。', 409);
  return body;
}

function hasAssistantWords(message: Message): boolean {
  return (
    message.role === 'assistant' &&
    (message.presentation?.kind === 'visualization' ||
      (!message.presentation && !!message.text.trim()))
  );
}

/**
 * Legacy Codex rollouts predating explicit message phases omit `phase` on `agentMessage`.
 * Never override an explicit phase; for unphased items within an exchange segment, mark
 * messages followed by tools or later assistant replies as `commentary` and the closing
 * assistant reply of a completed turn as `final_answer`.
 */
function assignFallbackPhases(
  entries: readonly { item: Item; messages: Message[] }[],
  turnStatus: string,
): void {
  let segStart = 0;
  while (segStart < entries.length) {
    let segEnd = segStart + 1;
    while (segEnd < entries.length && entries[segEnd].item.type !== 'userMessage') {
      segEnd++;
    }
    let lastToolIdx = -1;
    let lastWordsIdx = -1;
    let hasExplicitFinal = false;
    let hasUnphasedWords = false;
    for (let i = segStart; i < segEnd; i++) {
      const { item, messages } = entries[i];
      if (messages.some((m) => m.presentation?.kind === 'tool')) {
        lastToolIdx = i;
      }
      if (item.type === 'agentMessage' && messages.some(hasAssistantWords)) {
        lastWordsIdx = i;
        if (item.phase === 'final_answer') {
          hasExplicitFinal = true;
        } else if (item.phase !== 'commentary') {
          hasUnphasedWords = true;
        }
      }
    }
    if (hasUnphasedWords) {
      for (let i = segStart; i < segEnd; i++) {
        const { item, messages } = entries[i];
        if (item.type !== 'agentMessage') continue;
        if (item.phase === 'commentary' || item.phase === 'final_answer') continue;
        if (!messages.some(hasAssistantWords)) continue;
        let derived: Message['phase'];
        if ((lastToolIdx >= 0 && i < lastToolIdx) || i < lastWordsIdx) {
          derived = 'commentary';
        } else if (turnStatus === 'completed' && !hasExplicitFinal) {
          derived = 'final_answer';
        }
        if (derived) {
          for (const msg of messages) {
            if (hasAssistantWords(msg)) msg.phase = derived;
          }
        }
      }
    }
    segStart = segEnd;
  }
}

export function history(t: FullThread, toolBodies?: 'on-demand'): Message[] {
  return t.turns.flatMap((turn) => {
    const entries = turn.items.map((item) => {
      const items = display(item, turn, t.id);
      if (
        ['mcpToolCall', 'dynamicToolCall', 'functionCallOutput'].includes(item.type) &&
        items[0]?.presentation?.kind === 'tool'
      ) {
        for (const image of imagesOf(item, turn.id, t.id)) {
          const first = items[0];
          items.push({
            ...first,
            id: first.id + '/image/' + image.index,
            role: 'tool',
            text: image.name,
            presentation: {
              kind: 'attachment',
              name: image.name,
              mediaType: 'image',
              imageKey: image.key,
              imageSource: image.source,
            },
          });
        }
      }
      const messages =
        toolBodies === 'on-demand' &&
        (t.historyMode === 'paginated' || (t.historyMode === 'legacy' && isRolloutTool(item)))
          ? items.map((message) => deferTool(message, item, turn))
          : items;
      return { item, messages };
    });
    assignFallbackPhases(entries, turn.status);
    const messages = entries.flatMap((entry) => entry.messages);
    if (turn.status === 'failed' || turn.status === 'interrupted') {
      const title = turn.status === 'failed' ? '本轮执行失败' : '本轮已中断';
      messages.push({
        id: turn.id + '/outcome',
        turnId: turn.id,
        nativeType: 'turn/' + turn.status,
        role: 'system',
        text: title,
        presentation: {
          kind: 'notice',
          title,
          status: turn.status,
          detail: str(object(turn.error).message) || undefined,
        },
        ...(turn.completedAt == null
          ? {}
          : { at: new Date(turn.completedAt * 1000).toISOString() }),
      });
    }
    return messages;
  });
}
