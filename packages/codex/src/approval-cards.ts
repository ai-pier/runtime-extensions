import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Approval } from '@ai-pier/core';
import type { FullThread } from './protocol.ts';
import {
  grantedPermissionsFrom,
  interpretLegacyPatchChanges,
  interpretV2FileChanges,
  parsePermissionProfile,
  permissionProfileSchema,
} from './approval-semantics.ts';

export const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'mcpServer/elicitation/request',
  'execCommandApproval',
  'applyPatchApproval',
]);

const requestIdSchema = z.union([z.string(), z.number().int()]);

const networkContextSchema = z.looseObject({
  host: z.string(),
  protocol: z.string().nullish(),
});

const commandApprovalRequest = z.object({
  id: requestIdSchema,
  method: z.literal('item/commandExecution/requestApproval'),
  params: z.looseObject({
    threadId: z.string(),
    turnId: z.string().nullish(),
    itemId: z.string().nullish(),
    startedAtMs: z.number().nullish(),
    approvalId: z.string().nullish(),
    kind: z.string().nullish(),
    command: z.string().nullish(),
    cwd: z.string().nullish(),
    reason: z.string().nullish(),
    additionalPermissions: permissionProfileSchema.nullish(),
    networkApprovalContext: networkContextSchema.nullish(),
    availableDecisions: z.array(z.unknown()).nullish(),
  }),
});

const fileChangeApprovalRequest = z.object({
  id: requestIdSchema,
  method: z.literal('item/fileChange/requestApproval'),
  params: z.looseObject({
    threadId: z.string(),
    turnId: z.string().nullish(),
    itemId: z.string().nullish(),
    startedAtMs: z.number().nullish(),
    cwd: z.string().nullish(),
    reason: z.string().nullish(),
    grantRoot: z.string().nullish(),
    availableDecisions: z.array(z.unknown()).nullish(),
  }),
});

const permissionsApprovalRequest = z.object({
  id: requestIdSchema,
  method: z.literal('item/permissions/requestApproval'),
  params: z.looseObject({
    threadId: z.string(),
    turnId: z.string().nullish(),
    itemId: z.string().nullish(),
    startedAtMs: z.number().nullish(),
    cwd: z.string().nullish(),
    reason: z.string().nullish(),
    permissions: permissionProfileSchema.nullish(),
  }),
});

const mcpElicitationRequest = z.object({
  id: requestIdSchema,
  method: z.literal('mcpServer/elicitation/request'),
  params: z.looseObject({
    threadId: z.string(),
    turnId: z.string().nullish(),
    serverName: z.string().nullish(),
    mode: z.string().nullish(),
    title: z.string().nullish(),
    description: z.string().nullish(),
    message: z.string().nullish(),
    url: z.string().nullish(),
    elicitationId: z.string().nullish(),
  }),
});

const legacyExecApprovalRequest = z.object({
  id: requestIdSchema,
  method: z.literal('execCommandApproval'),
  params: z
    .looseObject({
      conversationId: z.string().optional(),
      threadId: z.string().optional(),
      callId: z.string().nullish(),
      approvalId: z.string().nullish(),
      command: z.array(z.string()).nullish(),
      cwd: z.string().nullish(),
      reason: z.string().nullish(),
    })
    .refine((p) => Boolean(p.conversationId || p.threadId)),
});

const legacyPatchApprovalRequest = z.object({
  id: requestIdSchema,
  method: z.literal('applyPatchApproval'),
  params: z
    .looseObject({
      conversationId: z.string().optional(),
      threadId: z.string().optional(),
      callId: z.string().nullish(),
      fileChanges: z.record(z.string(), z.record(z.string(), z.unknown()).optional()).nullish(),
      reason: z.string().nullish(),
      grantRoot: z.string().nullish(),
    })
    .refine((p) => Boolean(p.conversationId || p.threadId)),
});

export const approvalRequest = z.union([
  commandApprovalRequest,
  fileChangeApprovalRequest,
  permissionsApprovalRequest,
  mcpElicitationRequest,
  legacyExecApprovalRequest,
  legacyPatchApprovalRequest,
]);

export type ParsedApprovalRequest = z.infer<typeof approvalRequest>;

export interface ParsedCard {
  id: string | number;
  card: Approval;
  respond: (choice: 'accept' | 'decline') => unknown;
}

const KNOWN_FILE_CHANGE_PARAM_KEYS = new Set([
  'threadId',
  'turnId',
  'itemId',
  'startedAtMs',
  'cwd',
  'reason',
  'grantRoot',
  'availableDecisions',
]);
const KNOWN_PERMISSIONS_PARAM_KEYS = new Set([
  'threadId',
  'turnId',
  'itemId',
  'environmentId',
  'startedAtMs',
  'cwd',
  'reason',
  'permissions',
]);
const KNOWN_LEGACY_PATCH_PARAM_KEYS = new Set([
  'conversationId',
  'threadId',
  'callId',
  'fileChanges',
  'reason',
  'grantRoot',
]);

function unknownParamKeysOf(params: Record<string, unknown>, known: ReadonlySet<string>): string[] {
  return Object.entries(params)
    .filter(([key, value]) => !known.has(key) && value != null)
    .map(([key]) => key);
}

const UNSUPPORTED_ACCEPT_HINT =
  '该请求包含扩展权限、网络策略或未完全解析字段，Pier 暂不支持直接批准；可在此拒绝、中断当前轮次、Fork 新会话继续，或在原 Codex 客户端处理。';
const EMPTY_FILE_CHANGE_HINT =
  '原生文件修改请求未附带完整变更明细，Pier 暂不支持直接批准；可在此拒绝、中断当前轮次、Fork 新会话继续，或在原 Codex 客户端查看详情。';
const MCP_ELICITATION_HINT =
  '该请求需要 MCP 表单或外部授权交互，Pier 暂不支持直接提交；可在此拒绝、中断当前轮次、Fork 新会话继续，或在原 Codex 客户端完成。';

export function requestThreadId(req: ParsedApprovalRequest): string {
  if (req.method === 'execCommandApproval' || req.method === 'applyPatchApproval') {
    return req.params.conversationId ?? req.params.threadId ?? '';
  }
  return req.params.threadId;
}

export function requestTurnId(req: ParsedApprovalRequest): string | undefined {
  if (req.method === 'execCommandApproval' || req.method === 'applyPatchApproval') return undefined;
  return req.params.turnId ?? undefined;
}

function resolveDeclineWire(
  available?: readonly unknown[] | null,
): 'decline' | 'cancel' | undefined {
  if (!available) return 'decline';
  if (available.includes('decline')) return 'decline';
  if (available.includes('cancel')) return 'cancel';
  return undefined;
}

function approvalKey(fields: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('base64url');
}

export function cardFor(frame: unknown, thread: FullThread): ParsedCard | undefined {
  const parsed = approvalRequest.safeParse(frame);
  if (!parsed.success) return;
  const req = parsed.data;
  if (requestThreadId(req) !== thread.id) return;

  if (req.method === 'item/commandExecution/requestApproval') {
    const { params: p, id, method } = req;
    const perm = parsePermissionProfile(p.additionalPermissions);
    const networkLine = p.networkApprovalContext
      ? `网络目标：${p.networkApprovalContext.protocol ? `${p.networkApprovalContext.protocol}://` : ''}${p.networkApprovalContext.host}`
      : null;
    const understandable =
      Boolean(p.command) &&
      (!p.kind || p.kind === 'command') &&
      !p.additionalPermissions &&
      !p.networkApprovalContext;
    const canAccept =
      understandable && (!p.availableDecisions || p.availableDecisions.includes('accept'));
    const declineWire = resolveDeclineWire(p.availableDecisions);
    const choices: Approval['choices'] = [
      ...(canAccept ? (['accept'] as const) : []),
      ...(declineWire ? (['decline'] as const) : []),
    ];
    const description = [
      p.cwd || thread.cwd,
      p.command,
      networkLine,
      ...perm.displayLines,
      p.reason,
      !canAccept ? UNSUPPORTED_ACCEPT_HINT : null,
    ]
      .filter(Boolean)
      .join('\n');
    const title = p.networkApprovalContext
      ? 'Codex 请求网络访问权限'
      : p.kind === 'writeStdin'
        ? 'Codex 请求向终端发送输入'
        : p.additionalPermissions
          ? 'Codex 请求扩展权限执行命令'
          : 'Codex 请求执行命令';
    const key = approvalKey([
      method,
      p.threadId,
      p.turnId,
      p.itemId,
      p.startedAtMs,
      p.approvalId,
      id,
      description,
      choices,
    ]);
    return {
      id,
      card: { key, title, description, choices },
      respond: (choice) => ({
        decision: choice === 'decline' ? (declineWire ?? 'decline') : 'accept',
      }),
    };
  }

  if (req.method === 'item/fileChange/requestApproval') {
    const { params: p, id, method } = req;
    const unknownParamKeys = unknownParamKeysOf(p, KNOWN_FILE_CHANGE_PARAM_KEYS);
    const item =
      p.turnId && p.itemId
        ? thread.turns
            .find((turn) => turn.id === p.turnId)
            ?.items.find((entry) => entry.id === p.itemId)
        : undefined;
    const interpreted = interpretV2FileChanges(item?.changes);
    const understandable =
      unknownParamKeys.length === 0 &&
      interpreted.complete &&
      (Boolean(p.grantRoot) || interpreted.hasChanges);
    const canAccept =
      understandable && (!p.availableDecisions || p.availableDecisions.includes('accept'));
    const declineWire = resolveDeclineWire(p.availableDecisions);
    const choices: Approval['choices'] = [
      ...(canAccept ? (['accept'] as const) : []),
      ...(declineWire ? (['decline'] as const) : []),
    ];
    const description = [
      p.cwd || thread.cwd,
      p.grantRoot ? '授权写入目录 ' + p.grantRoot : null,
      ...interpreted.lines,
      unknownParamKeys.length ? `包含未识别审批字段：${unknownParamKeys.join(', ')}` : null,
      p.reason,
      !interpreted.hasChanges && !p.grantRoot
        ? EMPTY_FILE_CHANGE_HINT
        : !canAccept
          ? UNSUPPORTED_ACCEPT_HINT
          : null,
    ]
      .filter(Boolean)
      .join('\n');
    const key = approvalKey([
      method,
      p.threadId,
      p.turnId,
      p.itemId,
      p.startedAtMs,
      id,
      description,
      choices,
    ]);
    return {
      id,
      card: { key, title: 'Codex 请求修改文件', description, choices },
      respond: (choice) => ({
        decision: choice === 'decline' ? (declineWire ?? 'decline') : 'accept',
      }),
    };
  }

  if (req.method === 'item/permissions/requestApproval') {
    const { params: p, id, method } = req;
    const unknownParamKeys = unknownParamKeysOf(p, KNOWN_PERMISSIONS_PARAM_KEYS);
    const perm = parsePermissionProfile(p.permissions);
    const granted = unknownParamKeys.length === 0 ? grantedPermissionsFrom(perm) : undefined;
    const canAccept = Boolean(granted);
    const choices: Approval['choices'] = canAccept ? ['accept', 'decline'] : ['decline'];
    const description = [
      p.cwd || thread.cwd,
      ...(perm.displayLines.length ? perm.displayLines : ['请求额外文件系统或网络权限']),
      unknownParamKeys.length ? `包含未识别审批字段：${unknownParamKeys.join(', ')}` : null,
      p.reason,
      !canAccept ? UNSUPPORTED_ACCEPT_HINT : null,
    ]
      .filter(Boolean)
      .join('\n');
    const key = approvalKey([
      method,
      p.threadId,
      p.turnId,
      p.itemId,
      p.startedAtMs,
      id,
      description,
      choices,
    ]);
    return {
      id,
      card: { key, title: 'Codex 请求额外权限', description, choices },
      respond: (choice) => ({
        permissions: choice === 'accept' && granted ? granted : {},
        scope: 'turn',
      }),
    };
  }

  if (req.method === 'mcpServer/elicitation/request') {
    const { params: p, id, method } = req;
    const choices: Approval['choices'] = ['decline'];
    const title = p.serverName ? `Codex MCP 请求交互（${p.serverName}）` : 'Codex MCP 请求交互';
    const description = [
      p.serverName ? `MCP 服务：${p.serverName}` : null,
      p.mode ? `交互模式：${p.mode}` : null,
      p.title,
      p.message,
      p.description,
      p.url ? `链接：${p.url}` : null,
      MCP_ELICITATION_HINT,
    ]
      .filter(Boolean)
      .join('\n');
    const key = approvalKey([
      method,
      p.threadId,
      p.turnId,
      p.serverName,
      p.elicitationId,
      id,
      description,
      choices,
    ]);
    return {
      id,
      card: { key, title, description, choices },
      respond: () => ({ action: 'decline', content: null, _meta: null }),
    };
  }

  if (req.method === 'execCommandApproval') {
    const { params: p, id, method } = req;
    const command = p.command?.length ? p.command.join(' ') : null;
    const choices: Approval['choices'] = command ? ['accept', 'decline'] : ['decline'];
    const description = [
      p.cwd || thread.cwd,
      command,
      p.reason,
      !command ? UNSUPPORTED_ACCEPT_HINT : null,
    ]
      .filter(Boolean)
      .join('\n');
    const key = approvalKey([
      method,
      requestThreadId(req),
      p.callId,
      p.approvalId,
      id,
      description,
      choices,
    ]);
    return {
      id,
      card: { key, title: 'Codex 请求执行命令', description, choices },
      respond: (choice) => ({
        decision: choice === 'accept' ? 'approved' : { denied: { rejection: 'Declined by user.' } },
      }),
    };
  }

  const { params: p, id, method } = req;
  const unknownParamKeys = unknownParamKeysOf(p, KNOWN_LEGACY_PATCH_PARAM_KEYS);
  const interpreted = interpretLegacyPatchChanges(p.fileChanges);
  const understandable =
    unknownParamKeys.length === 0 &&
    interpreted.complete &&
    (Boolean(p.grantRoot) || interpreted.hasChanges);
  const choices: Approval['choices'] = understandable ? ['accept', 'decline'] : ['decline'];
  const description = [
    thread.cwd,
    p.grantRoot ? '授权写入目录 ' + p.grantRoot : null,
    ...interpreted.lines,
    unknownParamKeys.length ? `包含未识别审批字段：${unknownParamKeys.join(', ')}` : null,
    p.reason,
    !interpreted.hasChanges && !p.grantRoot
      ? EMPTY_FILE_CHANGE_HINT
      : !understandable
        ? UNSUPPORTED_ACCEPT_HINT
        : null,
  ]
    .filter(Boolean)
    .join('\n');
  const key = approvalKey([method, requestThreadId(req), p.callId, id, description, choices]);
  return {
    id,
    card: { key, title: 'Codex 请求修改文件', description, choices },
    respond: (choice) => ({
      decision: choice === 'accept' ? 'approved' : { denied: { rejection: 'Declined by user.' } },
    }),
  };
}
