import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Approval } from '@ai-pier/core';
import type { FullThread } from './protocol.ts';

export const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'mcpServer/elicitation/request',
  'execCommandApproval',
  'applyPatchApproval',
]);

const requestIdSchema = z.union([z.string(), z.number().int()]);

const fileSystemPathSchema = z.union([
  z.object({ type: z.literal('path'), path: z.string() }),
  z.object({ type: z.literal('glob_pattern'), pattern: z.string() }),
  z.object({
    type: z.literal('special'),
    value: z.looseObject({
      kind: z.string(),
      path: z.string().optional(),
      subpath: z.string().nullish(),
    }),
  }),
]);

const fileSystemEntrySchema = z.object({
  path: fileSystemPathSchema,
  access: z.string(),
});

const fileSystemPermissionsSchema = z.looseObject({
  read: z.array(z.string()).nullish(),
  write: z.array(z.string()).nullish(),
  globScanMaxDepth: z.number().int().nullish(),
  entries: z.array(fileSystemEntrySchema).nullish(),
});

const networkPermissionsSchema = z.looseObject({
  enabled: z.boolean().nullish(),
});

const permissionProfileSchema = z.looseObject({
  network: networkPermissionsSchema.nullish(),
  fileSystem: fileSystemPermissionsSchema.nullish(),
});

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

const legacyFileChangeSchema = z.looseObject({
  type: z.string().optional(),
  unified_diff: z.string().optional(),
  move_path: z.string().nullish(),
});

const legacyPatchApprovalRequest = z.object({
  id: requestIdSchema,
  method: z.literal('applyPatchApproval'),
  params: z
    .looseObject({
      conversationId: z.string().optional(),
      threadId: z.string().optional(),
      callId: z.string().nullish(),
      fileChanges: z.record(z.string(), legacyFileChangeSchema.optional()).nullish(),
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
type PermissionProfile = z.infer<typeof permissionProfileSchema>;
type FileSystemPath = z.infer<typeof fileSystemPathSchema>;

export interface ParsedCard {
  id: string | number;
  card: Approval;
  respond: (choice: 'accept' | 'decline') => unknown;
}

const UNSUPPORTED_ACCEPT_HINT =
  '该请求包含扩展权限、网络策略或原生交互项，Pier 暂不支持直接批准；可在此拒绝、中断当前轮次、Fork 新会话继续，或在原 Codex 客户端处理。';
const EMPTY_FILE_CHANGE_HINT =
  '原生文件修改请求未附带具体变更明细，Pier 暂不支持直接批准；可在此拒绝、中断当前轮次、Fork 新会话继续，或在原 Codex 客户端查看详情。';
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

function formatFileSystemPath(path: FileSystemPath): string {
  if (path.type === 'path') return path.path;
  if (path.type === 'glob_pattern') return `glob:${path.pattern}`;
  const { kind, path: specialPath, subpath } = path.value;
  const base = specialPath ? `${kind}:${specialPath}` : kind;
  return subpath ? `${base}/${subpath}` : base;
}

function formatPermissionProfile(profile: PermissionProfile | null | undefined): {
  lines: string[];
  hasUnknownKeys: boolean;
} {
  if (!profile) return { lines: [], hasUnknownKeys: false };
  const lines: string[] = [];
  const topKeys = Object.keys(profile).filter(
    (k) => k !== 'network' && k !== 'fileSystem' && profile[k] != null,
  );
  let hasUnknownKeys = topKeys.length > 0;
  if (profile.network) {
    const netUnknown = Object.keys(profile.network).filter(
      (k) => k !== 'enabled' && profile.network?.[k] != null,
    );
    if (netUnknown.length > 0) hasUnknownKeys = true;
    if (profile.network.enabled === true) lines.push('申请网络访问权限');
    else if (profile.network.enabled === false) lines.push('网络访问：禁用');
  }
  if (profile.fileSystem) {
    const fs = profile.fileSystem;
    const fsUnknown = Object.keys(fs).filter(
      (k) => !['read', 'write', 'globScanMaxDepth', 'entries'].includes(k) && fs[k] != null,
    );
    if (fsUnknown.length > 0) hasUnknownKeys = true;
    if (fs.read?.length) lines.push(`申请读取路径：${fs.read.join(', ')}`);
    if (fs.write?.length) lines.push(`申请写入路径：${fs.write.join(', ')}`);
    if (fs.entries?.length) {
      const formatted = fs.entries.map(
        (entry) => `${entry.access}:${formatFileSystemPath(entry.path)}`,
      );
      lines.push(`申请文件系统权限：${formatted.join('；')}`);
    }
  }
  return { lines, hasUnknownKeys };
}

function buildGrantedPermissions(
  profile: PermissionProfile | null | undefined,
  hasUnknownKeys: boolean,
): Record<string, unknown> | undefined {
  if (!profile || hasUnknownKeys) return undefined;
  const granted: Record<string, unknown> = {};
  if (profile.network != null) {
    granted.network = { enabled: profile.network.enabled ?? null };
  }
  if (profile.fileSystem != null) {
    const fs = profile.fileSystem;
    granted.fileSystem = {
      read: fs.read ?? null,
      write: fs.write ?? null,
      ...(fs.globScanMaxDepth != null && { globScanMaxDepth: fs.globScanMaxDepth }),
      ...(fs.entries != null && { entries: fs.entries }),
    };
  }
  return Object.keys(granted).length > 0 ? granted : undefined;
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
    const perm = formatPermissionProfile(p.additionalPermissions);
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
      ...perm.lines,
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
    const item =
      p.turnId && p.itemId
        ? thread.turns
            .find((turn) => turn.id === p.turnId)
            ?.items.find((entry) => entry.id === p.itemId)
        : undefined;
    const changes = Array.isArray(item?.changes) ? item.changes : [];
    const understandable = Boolean(p.grantRoot) || changes.length > 0;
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
      ...changes.map((c) => [c?.path, c?.diff].filter((v) => typeof v === 'string').join('\n')),
      p.reason,
      !understandable ? EMPTY_FILE_CHANGE_HINT : !canAccept ? UNSUPPORTED_ACCEPT_HINT : null,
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
    const perm = formatPermissionProfile(p.permissions);
    const granted = buildGrantedPermissions(p.permissions, perm.hasUnknownKeys);
    const canAccept = Boolean(granted) && perm.lines.length > 0;
    const choices: Approval['choices'] = canAccept ? ['accept', 'decline'] : ['decline'];
    const description = [
      p.cwd || thread.cwd,
      ...(perm.lines.length ? perm.lines : ['请求额外文件系统或网络权限']),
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
  const changeLines = Object.entries(p.fileChanges ?? {}).map(([path, change]) => {
    const move = change?.move_path ? ` -> ${change.move_path}` : '';
    const header = change?.type ? `${change.type}: ${path}${move}` : `${path}${move}`;
    return change?.unified_diff ? `${header}\n${change.unified_diff}` : header;
  });
  const hasDetail = Boolean(p.grantRoot) || changeLines.length > 0;
  const choices: Approval['choices'] = hasDetail ? ['accept', 'decline'] : ['decline'];
  const description = [
    thread.cwd,
    p.grantRoot ? '授权写入目录 ' + p.grantRoot : null,
    ...changeLines,
    p.reason,
    !hasDetail ? EMPTY_FILE_CHANGE_HINT : null,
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
