import { createHash } from 'node:crypto';
import type { Approval, Decision } from '@ai-pier/core';
import { acpPermissionRequest, type AcpPermissionRequest } from './protocol.ts';

export interface PendingAcpApproval {
  requestId: string | number;
  sessionId: string;
  toolCallId?: string;
  createdAt: string;
  card: Approval;
  optionFor: Partial<Record<Decision, string>>;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function approvalTitle(name: string, kind: string, label: string) {
  if (kind === 'execute' || name === 'run_command') return `${label} 请求执行命令`;
  if (
    kind === 'edit' ||
    name === 'write_file' ||
    name === 'edit_file' ||
    name === 'write_to_file' ||
    name === 'replace_file_content' ||
    name === 'multi_replace_file_content'
  ) {
    return `${label} 请求修改文件`;
  }
  if (kind === 'delete') return `${label} 请求删除文件`;
  return name ? `${label} 请求执行 ${name}` : `${label} 请求操作权限`;
}

function approvalDescription(request: AcpPermissionRequest, cwd?: string): string {
  const { toolCall } = request.params;
  const input = asObject(toolCall.rawInput ?? toolCall.args);
  const command = str(input.CommandLine) || str(input.command);
  const path =
    str(input.Path) ||
    str(input.TargetFile) ||
    str(input.path) ||
    toolCall.locations?.map((loc) => str(loc.path)).find(Boolean) ||
    '';
  const summary = str(input.toolSummary) || str(toolCall.title);
  const parts = [
    cwd,
    command || path || (summary && summary !== toolCall.name ? summary : ''),
    command && summary && summary !== command ? summary : '',
  ].filter(Boolean);
  if (parts.length > 0) return parts.join('\n');
  if (Object.keys(input).length > 0) {
    try {
      return JSON.stringify(input).slice(0, 1000);
    } catch (error) {
      if (error instanceof TypeError) return str(toolCall.name) || '权限请求';
      throw error;
    }
  }
  return str(toolCall.name) || '权限请求';
}

function isExplicitPermissionKind(kind: string | undefined): boolean {
  return /^(allow|reject)_(once|always)(?:_|$)/i.test(kind ?? '');
}

function isPersistentAllowOption(opt: AcpPermissionRequest['params']['options'][number]): boolean {
  return (
    /^allow_always(?:_|$)/i.test(opt.kind ?? '') ||
    /\balways\b/i.test(`${opt.optionId} ${opt.name}`)
  );
}

function matchesKind(kind: string | undefined, matcher: string | RegExp): boolean {
  if (!kind) return false;
  return typeof matcher === 'string' ? kind === matcher : matcher.test(kind);
}

function pickOption(
  options: AcpPermissionRequest['params']['options'],
  preferredKinds: readonly (string | RegExp)[],
  fallbackPattern: RegExp,
  exclude?: (opt: AcpPermissionRequest['params']['options'][number]) => boolean,
) {
  for (const matcher of preferredKinds) {
    const match = options.find((opt) => matchesKind(opt.kind, matcher));
    if (match) return match.optionId;
  }
  // A label such as "Don't allow" or a persistent allow_always_* kind must not
  // fall through into an incompatible text fallback.
  return options.find(
    (opt) =>
      !isExplicitPermissionKind(opt.kind) &&
      !exclude?.(opt) &&
      (fallbackPattern.test(opt.optionId) || fallbackPattern.test(opt.name)),
  )?.optionId;
}

export function pickAutoApproveOption(
  frame: unknown,
): { requestId: string | number; sessionId: string; optionId: string } | undefined {
  const parsed = acpPermissionRequest.safeParse(frame);
  if (!parsed.success) return undefined;
  const { sessionId, options } = parsed.data.params;
  const optionId = pickOption(
    options,
    ['allow_always', 'allow_always_config', /^allow_always_/i, 'allow_once', /^allow_once_/i],
    /allow|accept|approve/i,
  );
  if (!optionId) return undefined;
  return { requestId: parsed.data.id, sessionId, optionId };
}

/**
 * Single source of truth for auto-approving an already-projected pending ACP
 * approval (e.g. when hot-switching into full-access): prefers `always`
 * (`allow_always`), falling back to `accept` (`allow_once`).
 */
export function autoApproveOptionId(
  pending: Pick<PendingAcpApproval, 'optionFor'>,
): string | undefined {
  return pending.optionFor.always ?? pending.optionFor.accept;
}

export function buildPendingApproval(
  frame: unknown,
  cwd?: string,
  label = 'ACP',
  {
    allowAlwaysAsAccept = false,
    includeAlways = false,
  }: { allowAlwaysAsAccept?: boolean; includeAlways?: boolean } = {},
): PendingAcpApproval | undefined {
  const parsed = acpPermissionRequest.safeParse(frame);
  if (!parsed.success) return undefined;
  const req = parsed.data;
  const { sessionId, toolCall, options } = req.params;
  const declineId = pickOption(
    options,
    ['reject_once', 'reject_always', /^reject_/i],
    /deny|reject|decline/i,
  );
  const optionFor: Partial<Record<Decision, string>> = {};
  const choices: Decision[] = [];

  if (includeAlways) {
    // Distinguish "allow once" from persistent "allow always" options so persistent
    // grants (including allow_always_config / allow_always_*) never silently map to accept.
    const onceId = pickOption(
      options,
      ['allow_once', /^allow_once_/i],
      /allow|accept|approve/i,
      isPersistentAllowOption,
    );
    const alwaysId = pickOption(
      options,
      ['allow_always', 'allow_always_config', /^allow_always_/i],
      /\balways\b/i,
      (opt) => /^reject_/i.test(opt.kind ?? ''),
    );
    if (onceId) {
      optionFor.accept = onceId;
      choices.push('accept');
    }
    if (alwaysId && alwaysId !== onceId) {
      optionFor.always = alwaysId;
      choices.push('always');
    }
    // Only collapse an always-only grant into `accept` when explicitly opted in.
    if (!onceId && alwaysId && allowAlwaysAsAccept) {
      optionFor.accept = alwaysId;
      choices.push('accept');
    }
  } else {
    const acceptId = pickOption(
      options,
      allowAlwaysAsAccept
        ? ['allow_once', /^allow_once_/i, 'allow_always', 'allow_always_config', /^allow_always_/i]
        : ['allow_once', /^allow_once_/i],
      /allow|accept|approve/i,
      allowAlwaysAsAccept ? undefined : isPersistentAllowOption,
    );
    if (acceptId) {
      optionFor.accept = acceptId;
      choices.push('accept');
    }
  }

  if (declineId) {
    optionFor.decline = declineId;
    choices.push('decline');
  }
  if (!choices.length) return undefined;

  const title = approvalTitle(str(toolCall.name), str(toolCall.kind), label);
  const description = approvalDescription(req, cwd);
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        req.method,
        sessionId,
        req.id,
        toolCall.toolCallId ?? '',
        title,
        description,
        choices,
      ]),
    )
    .digest('base64url');

  return {
    requestId: req.id,
    sessionId,
    toolCallId: toolCall.toolCallId,
    createdAt: new Date().toISOString(),
    card: { key, title, description, choices },
    optionFor,
  };
}
