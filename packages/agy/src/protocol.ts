import type { z } from 'zod';
import type { PermissionMode, ReplyModel, ReplyModels, ReplySettings } from '@ai-pier/core';
import {
  currentSelection,
  decodeAcp as decode,
  parseModelsFromAcp,
} from '@ai-pier/adapter-acp/core';

export {
  acpSessionInfo,
  acpSessionListResult,
  acpModelEntry,
  acpModeEntry,
  acpConfigOptionValue,
  acpConfigOption,
  acpSessionInitResult,
  acpPromptResult,
  acpPermissionOption,
  acpPermissionRequest,
  acpSessionUpdateNotice,
  splitModelVariant,
  currentSelection,
  parseModelsFromAcp,
  resolveAcpSelection,
  toAcpMcpServers,
  buildAcpPromptParams,
  type AcpSessionInitResult,
  type AcpConfigOption,
  type AcpPermissionRequest,
  type AcpSessionUpdate,
} from '@ai-pier/adapter-acp/core';

export const agyFullAccessModeId = 'full-access';

export const agyPermissionModes: PermissionMode[] = [
  {
    id: 'default',
    label: '默认（请求批准）',
    description: '按 Agy CLI 权限设置，编辑和命令执行前请求批准。',
    isDefault: true,
  },
  {
    id: 'accept-edits',
    label: '自动接受编辑',
    description: '自动批准工作区内的文件编辑，命令与外部工具仍需审批。',
  },
  {
    id: 'auto',
    label: '自动模式',
    description: '自动批准工作区编辑和沙箱内安全命令；MCP 工具与不可逆操作仍会请求批准。',
  },
  {
    id: 'plan',
    label: '计划模式',
    description: '先规划方案，不直接执行修改操作。',
  },
  {
    id: agyFullAccessModeId,
    label: '完全访问',
    description: '自动批准文件编辑、命令与 MCP 工具调用，无需逐项授权（等效 Turbo）。',
    requiresConfirmation: true,
  },
];

export function decodeAcp<T>(schema: z.ZodType<T>, value: unknown, method: string): T {
  return decode(schema, value, method, { errorCode: 'agy_protocol', label: 'Agy CLI' });
}

/** Build ReplyModels from `agy models` stdout without creating a session on disk. */
export function parseModelsFromCli(stdout: string, currentSlug?: string): ReplyModels {
  const availableModels = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching ')) continue;
    const match = /^([a-z0-9][a-z0-9._-]+)\s+(.+)$/i.exec(line);
    if (!match) continue;
    availableModels.push({ modelId: match[1], name: match[2] });
  }
  return parseModelsFromAcp({ models: { availableModels, currentModelId: currentSlug } });
}

export function resolveAgyCliReplySelection(input: {
  models: readonly ReplyModel[];
  lastReplyModel?: string;
  entry?: {
    loaded?: boolean;
    skipPermissions?: boolean;
    preferredMode?: string;
    currentSettings?: ReplySettings;
  };
}): ReplySettings | undefined {
  const { models, lastReplyModel, entry } = input;
  const transcriptSelection = lastReplyModel ? currentSelection(models, lastReplyModel) : undefined;
  const baseSelection =
    entry?.currentSettings?.model || entry?.currentSettings?.effort
      ? entry.currentSettings
      : transcriptSelection || entry?.currentSettings
        ? { ...transcriptSelection, ...entry?.currentSettings }
        : undefined;
  const effectivePermissionMode = entry?.skipPermissions
    ? agyFullAccessModeId
    : entry?.loaded
      ? (baseSelection?.permissionMode ?? entry?.preferredMode)
      : (entry?.preferredMode ?? baseSelection?.permissionMode);
  if (!baseSelection && !effectivePermissionMode) return undefined;
  return {
    ...baseSelection,
    ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
  };
}

export function mergeAgyCatalogCurrent(
  catalog: ReplyModels,
  entry?: {
    loaded?: boolean;
    skipPermissions?: boolean;
    preferredMode?: string;
    currentSettings?: ReplySettings;
  },
): ReplyModels {
  const effectivePermissionMode = entry?.skipPermissions
    ? agyFullAccessModeId
    : entry?.loaded
      ? (entry?.currentSettings?.permissionMode ?? entry?.preferredMode)
      : (entry?.preferredMode ?? entry?.currentSettings?.permissionMode);
  if (!entry?.currentSettings && !effectivePermissionMode) return catalog;
  return {
    ...catalog,
    current: {
      ...catalog.current,
      ...entry?.currentSettings,
      ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
    },
  };
}
