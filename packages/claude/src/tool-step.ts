import type { FileChange, Message, Presentation, StepStatus } from '@ai-pier/core';

type Tool = Extract<Presentation, { kind: 'tool' }>;
export type Block = Record<string, unknown>;
export function object(value: unknown): Block {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Block) : {};
}
export function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function attachment(block: Block): Extract<Presentation, { kind: 'attachment' }> {
  const source = object(block.source);
  return {
    kind: 'attachment',
    name:
      string(block.title) ??
      string(block.filename) ??
      string(source.file_id) ??
      string(block.file_id),
    mediaType: string(source.media_type),
    url: source.type === 'url' ? string(source.url) : undefined,
  };
}

/** Return the public result content. Encrypted search/code payloads, base64 and signatures have no display form. */
function resultContent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(resultContent);
  if (typeof value !== 'object' || value === null) return value;
  const block = object(value);
  if (block.type === 'text') return block.text;
  if (block.type === 'image' || block.type === 'document' || block.type === 'container_upload')
    return {
      type: block.type,
      ...attachment(block),
      ...(block.type === 'document' &&
        object(block.source).type === 'text' && { text: string(object(block.source).data) }),
    };
  const detail: Block = {};
  for (const key of [
    'type',
    'error_code',
    'tool_name',
    'url',
    'title',
    'page_age',
    'retrieved_at',
    'file_id',
    'stdout',
    'stderr',
    'return_code',
    'is_file_update',
    'lines',
    'content',
    'old_start',
    'old_lines',
    'new_start',
    'new_lines',
    'start_line',
    'num_lines',
    'total_lines',
    'file_type',
    'diff',
    'message',
    'text',
  ]) {
    if (Object.hasOwn(block, key)) detail[key] = resultContent(block[key]);
  }
  return detail;
}

function changesFromIntent(tool: Tool): FileChange[] | undefined {
  const args = object(tool.input);
  const path = string(args.file_path) ?? string(args.notebook_path);
  if (!path) return;
  if (tool.name === 'Write') return [{ path, kind: 'write', after: string(args.content) }];
  if (tool.name === 'NotebookEdit')
    return [{ path, kind: string(args.edit_mode) ?? 'edit', after: string(args.new_source) }];
  if (tool.name !== 'Edit' && tool.name !== 'MultiEdit') return;
  const edits =
    tool.name === 'MultiEdit' && Array.isArray(args.edits) ? args.edits.map(object) : [args];
  return edits.map((edit) => ({
    path,
    kind: 'edit',
    before: string(edit.old_string),
    after: string(edit.new_string),
  }));
}

export function toolCall(block: Block, nativeType: string): Tool {
  const name = string(block.name) || nativeType;
  const server = nativeType === 'mcp_tool_use' ? string(block.server_name) : undefined;
  const nativeRead = nativeType === 'tool_use' && (name === 'Read' || name === 'NotebookRead');
  const input = object(block.input);
  return {
    kind: 'tool',
    ...(!server &&
      ['Bash', 'PowerShell'].includes(name) && {
        actionKind: 'command' as const,
        command: {
          text: string(object(block.input).command) ?? name,
          title: string(object(block.input).description),
        },
      }),
    ...(nativeRead && {
      actionKind: 'read' as const,
      readPath: string(name === 'NotebookRead' ? input.notebook_path : input.file_path),
    }),
    name: server ? `${server}/${name}` : name,
    callId: string(block.id),
    input: block.input,
    status: 'unknown',
  };
}

export function applyResult(tool: Tool, block: Block, meta: Block) {
  const content = object(block.content);
  const exitCode = typeof content.return_code === 'number' ? content.return_code : undefined;
  const denial = string(meta.non_execution_kind);
  let status: StepStatus = 'completed';
  if (denial === 'interrupted' || denial === 'cancelled') status = 'interrupted';
  else if (
    block.is_error === true ||
    denial ||
    meta.call_ended === 'not_started' ||
    meta.input_invalid === true ||
    String(content.type ?? '').endsWith('_error') ||
    (exitCode !== undefined && exitCode !== 0)
  )
    status = 'failed';
  tool.status = status;
  const output = resultContent(block.content);
  tool.output =
    denial || meta.call_ended || meta.input_invalid
      ? { content: output, reason: denial ?? meta.call_ended ?? 'invalid_input' }
      : output;
  if (exitCode !== undefined) tool.exitCode = exitCode;
  // Input is the requested edit. Only show it as a completed change after the native result confirms it.
  if (status === 'completed' && !meta.input_changed && !meta.rewritten_by_plugin)
    tool.changes = changesFromIntent(tool);
}

export type ToolMessage = Message & { presentation: Tool };
