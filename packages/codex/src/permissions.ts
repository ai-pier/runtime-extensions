import { PierError, type PermissionMode } from '@ai-pier/core';

export const codexPermissionModes: PermissionMode[] = [
  {
    id: 'read-only',
    label: '只读模式',
    description:
      '在只读沙箱内运行，禁止写入文件与审批提权（Read-only sandbox, no writes or escalation）。',
  },
  {
    id: 'ask-user',
    label: '请求批准',
    description: '在工作区内运行，超出沙箱的操作由你审批。',
  },
  {
    id: 'auto-review',
    label: '帮我批准',
    description: '在工作区内运行，超出沙箱的操作由 Codex 自动评审。',
  },
  {
    id: 'full-access',
    label: '完全访问',
    description: '允许 Agent 执行操作，无需逐项授权。',
    requiresConfirmation: true,
  },
];

export function codexPermissionSettings(mode?: string) {
  if (!mode) return {};
  if (mode === 'read-only')
    return {
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'readOnly' },
    };
  if (mode === 'full-access')
    return {
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'dangerFullAccess' },
    };
  if (mode === 'ask-user' || mode === 'auto-review')
    return {
      approvalPolicy: 'on-request',
      approvalsReviewer: mode === 'ask-user' ? 'user' : 'auto_review',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    };
  throw new PierError('permission_mode_unavailable', 'Codex 不支持此权限模式。', 409);
}

export function codexThreadPermissionSettings(mode?: string) {
  if (!mode) return {};
  if (mode === 'read-only')
    return {
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
    };
  if (mode === 'full-access')
    return {
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'danger-full-access',
    };
  if (mode === 'ask-user' || mode === 'auto-review')
    return {
      approvalPolicy: 'on-request',
      approvalsReviewer: mode === 'ask-user' ? 'user' : 'auto_review',
      sandbox: 'workspace-write',
    };
  throw new PierError('permission_mode_unavailable', 'Codex 不支持此权限模式。', 409);
}

export function codexLiveSwitchUnsupportedError(): PierError {
  return new PierError(
    'permission_mode_unavailable',
    'Codex 原生协议仅支持在轮次之间切换权限模式，无法在当前轮次进行中修改沙箱或审批策略；请先处理当前审批或等待本轮结束后再切换。',
    409,
  );
}
