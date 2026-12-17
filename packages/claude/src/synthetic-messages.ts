import { Parser } from 'htmlparser2';
import type { Message, StepStatus } from '@ai-pier/core';
import { object, string, type Block } from './tool-step.ts';

export interface NativeMetadata {
  origin?: unknown;
  isMeta?: unknown;
  is_meta?: boolean;
  isCompactSummary?: boolean;
  isVisibleInTranscriptOnly?: unknown;
  sourceToolUseID?: unknown;
  toolUseResult?: unknown;
  tool_use_result?: unknown;
}

type Notice = Pick<Message, 'text' | 'nativeType' | 'presentation'>;

function notice(nativeType: string, title: string, text = title, status?: StepStatus): Notice {
  return {
    nativeType,
    text,
    presentation: { kind: 'notice', title, ...(status && { status }) },
  };
}

const commands = new Set(['command-name', 'command-message', 'command-args', 'skill-format']);
const labels = new Map([
  ['local-command-stdout', '本地命令输出'],
  ['local-command-stderr', '本地命令错误输出'],
  ['local-command-caveat', '本地命令提示'],
  ['bash-input', '终端命令'],
  ['bash-stdout', '终端输出'],
  ['bash-stderr', '终端错误输出'],
  ['teammate-message', '团队消息'],
  ['system-reminder', '系统提醒'],
  ['channel', '频道消息'],
  ['tick', '定时检查'],
  ['plugin-monitor-event', '插件通知'],
  ['fork-boilerplate', '子任务指令'],
]);
const taskTag = 'task-notification';
const roots = new Set([taskTag, ...commands, ...labels.keys()]);

interface Envelope {
  name: string;
  text: string;
  summary?: string;
  status?: string;
}

// CLI content is an XML fragment, sometimes with adjacent roots and unescaped shell
// output or Markdown inside <result>. Require actual root delimiters. Never search
// arbitrary prose or descend into a task result for protocol fields.
function envelopes(text: string): Envelope[] {
  const parts: Envelope[] = [];
  let depth = 0;
  let root: Envelope | undefined;
  let field: 'summary' | 'status' | undefined;
  let end = 0;
  let invalid = false;
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (depth === 0) {
          if (!roots.has(name) || text.slice(end, parser.startIndex).trim()) {
            invalid = true;
            parser.pause();
            return;
          }
          root = { name, text: '' };
          if (name === 'teammate-message') root.summary = attributes.summary;
        } else if (
          depth === 1 &&
          root?.name === taskTag &&
          (name === 'summary' || name === 'status')
        ) {
          field = name;
          if (root[field] !== undefined) invalid = true;
          root[field] = '';
        }
        depth++;
      },
      ontext(value) {
        if (!root) return;
        if (root.name !== taskTag) root.text += value;
        else if (depth === 2 && field) root[field] += value;
      },
      onclosetag(_name, implied) {
        depth--;
        if (depth === 1) field = undefined;
        if (depth === 0 && root) {
          if (implied) invalid = true;
          parts.push(root);
          root = undefined;
          end = parser.endIndex + 1;
        }
      },
    },
    { xmlMode: true },
  );
  parser.end(text);
  const tail = text.slice(end).trim();
  if (tail) {
    const last = parts.at(-1);
    if (last?.name === 'fork-boilerplate' && tail.startsWith('Your directive: ')) {
      last.text = tail.slice('Your directive: '.length);
    } else if (last?.name !== taskTag || !taskTrailers.some((s) => tail.startsWith(s))) {
      return [];
    }
  }
  return invalid ? [] : parts;
}

// These suffixes are appended outside the closing element by native task writers.
const taskTrailers = [
  'Read the output file to retrieve the result:',
  'The remote review produced the following findings:',
  'Remote review did not produce output (',
  'Last output:',
];

function taskNotice(part?: Envelope): Notice {
  const status = part?.status?.trim();
  const state: StepStatus =
    status === 'completed' || status === 'failed' || status === 'running'
      ? status
      : status === 'stopped' || status === 'killed' || status === 'interrupted'
        ? 'interrupted'
        : 'unknown';
  const summary = part?.summary?.trim().replace(/\s+/g, ' ');
  // Only the native summary is public. Descriptions can themselves quote a CLI
  // output path or call ID, so withhold those summaries in their entirety.
  const title =
    summary && !/(?:\/tmp\/claude-|\b(?:call_|toolu_)|<\/?[\w-]+>)/.test(summary)
      ? summary
      : '后台任务';
  return notice('task_notification', title, title, state);
}

function wrappedNotices(text: string): Notice[] | undefined {
  if (!text.startsWith('<')) return;
  const parts = envelopes(text);
  const first = parts[0];
  if (!first) return;
  if (parts.every(({ name }) => name === taskTag)) return parts.map(taskNotice);
  if (parts.every(({ name }) => commands.has(name))) {
    const command =
      parts.find(({ name }) => name === 'command-name') ??
      parts.find(({ name }) => name === 'command-message');
    if (!command && first.name !== 'command-args') return;
    const name = command?.text.trim();
    return [notice('local_command', name ? '本地命令 ' + name : '本地命令参数')];
  }
  if (!parts.every(({ name }) => labels.has(name))) return;
  const shown = parts.filter(({ text }) => text.trim());
  const primary = shown[0] ?? first;
  const title = primary.summary?.trim() || labels.get(primary.name)!;
  const body = shown
    .map(({ name, text }) => (shown.length > 1 ? labels.get(name) + '\n' : '') + text.trim())
    .join('\n');
  const internal = primary.name === 'local-command-caveat' || primary.name === 'system-reminder';
  return [notice(primary.name.replaceAll('-', '_'), title, internal ? title : body)];
}

const interruptions = new Set([
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]',
]);

export function blocksFrom(message: Block): Block[] {
  if (typeof message.content === 'string') return [{ type: 'text', text: message.content }];
  return Array.isArray(message.content) ? message.content.map(object) : [];
}

/** This decision is shared by the raw title reader and the SDK-selected transcript.
 * Keep original block ordinals for tool results, images and live-message reconciliation. */
export function classifyMessage(
  row: NativeMetadata & {
    type: string;
    message?: unknown;
    parent_agent_id?: unknown;
    parent_tool_use_id?: unknown;
  },
) {
  const blocks = blocksFrom(object(row.message));
  const notices = new Map<number, Notice[]>();
  const origin = string(object(row.origin).kind);
  const generated =
    row.type !== 'user' ||
    row.isMeta === true ||
    row.is_meta === true ||
    row.isVisibleInTranscriptOnly === true ||
    row.isCompactSummary === true ||
    !!string(row.sourceToolUseID) ||
    !!string(row.parent_tool_use_id) ||
    !!string(row.parent_agent_id) ||
    row.toolUseResult != null ||
    row.tool_use_result != null ||
    blocks[0]?.type === 'tool_result' ||
    (!!origin && origin !== 'human');
  let title: string | undefined;
  let attachment: string | undefined;
  let interrupted = false;
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'text') {
      const text = string(block.text)?.trim();
      if (!text) continue;
      const items = origin === 'human' && !generated ? undefined : wrappedNotices(text);
      if (items && (origin !== taskTag || items[0].nativeType === 'task_notification')) {
        notices.set(index, items);
      } else if (origin === taskTag) {
        notices.set(index, [taskNotice()]);
      } else if (row.type === 'user' && !origin && interruptions.has(text)) {
        interrupted = true;
        notices.set(index, [notice('interruption', '用户已中断', '用户已中断', 'interrupted')]);
      } else if (generated && row.type === 'user') {
        const item =
          origin === 'coordinator' || origin === 'channel'
            ? notice(origin, origin === 'channel' ? '频道消息' : '协调者消息', text)
            : notice('context', '系统上下文');
        notices.set(index, [item]);
      } else if (!generated) {
        title ??= text;
      }
    } else if (!generated && (block.type === 'image' || block.type === 'document')) {
      attachment ??= block.type === 'image' ? '图片会话' : '文档会话';
    }
  }
  title ??= attachment;
  return { blocks, notices, isPrompt: !!title, title, interrupted };
}
