import { isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  normalizeReplyEfforts,
  PierError,
  type ReplyEffort,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
  type StdioMcpServer,
} from '@ai-pier/core';
import { isValidDshNativeId } from './config.ts';

const configValueSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().nullish(),
});

const configGroupSchema = z.object({
  group: z.string(),
  name: z.string(),
  options: z.array(configValueSchema),
});

export const dshConfigOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  category: z.string().nullish(),
  type: z.string().optional(),
  currentValue: z.string().nullish(),
  options: z.array(z.union([configValueSchema, configGroupSchema])).optional(),
});

export type DshConfigOption = z.infer<typeof dshConfigOptionSchema>;

export const dshInitializeResultSchema = z.looseObject({
  protocolVersion: z.number().int().optional(),
  agentInfo: z
    .object({
      name: z.string().optional(),
      version: z.string().optional(),
    })
    .nullish(),
  agentCapabilities: z
    .looseObject({
      mcpCapabilities: z.looseObject({ http: z.boolean().optional() }).nullish(),
      promptCapabilities: z
        .looseObject({
          image: z.boolean().optional(),
          audio: z.boolean().optional(),
          embeddedContext: z.boolean().optional(),
        })
        .nullish(),
      sessionCapabilities: z
        .looseObject({
          close: z.record(z.string(), z.unknown()).nullish(),
          list: z.record(z.string(), z.unknown()).nullish(),
          resume: z.record(z.string(), z.unknown()).nullish(),
        })
        .nullish(),
    })
    .nullish(),
  authMethods: z.array(z.unknown()).optional(),
});

export const dshSessionNewResultSchema = z.looseObject({
  sessionId: z.string().refine(isValidDshNativeId, 'invalid nativeId format'),
  configOptions: z.array(dshConfigOptionSchema).optional(),
});

export const dshSessionResumeResultSchema = z.looseObject({
  configOptions: z.array(dshConfigOptionSchema).optional(),
});

export const dshSetConfigResultSchema = z.looseObject({
  configOptions: z.array(dshConfigOptionSchema).default([]),
});

export const dshPromptResultSchema = z.looseObject({
  stopReason: z.string().default('end_turn'),
});

export const dshSessionListResultSchema = z.looseObject({
  sessions: z
    .array(
      z.looseObject({
        sessionId: z.string().min(1),
        cwd: z.string().default(''),
      }),
    )
    .default([]),
  nextCursor: z.string().nullish(),
});

export const dshSessionUpdateParamsSchema = z.object({
  sessionId: z.string().min(1),
  update: z.looseObject({
    sessionUpdate: z.string().min(1),
  }),
});

export const dshPermissionOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().min(1),
  kind: z.string().optional(),
});

export const dshPermissionRequestParamsSchema = z.looseObject({
  sessionId: z.string().min(1),
  toolCall: z.looseObject({
    toolCallId: z.string().optional(),
    name: z.string().nullish(),
    title: z.string().nullish(),
    kind: z.string().nullish(),
    rawInput: z.unknown().optional(),
    locations: z.array(z.looseObject({ path: z.string().nullish() })).nullish(),
  }),
  options: z.array(dshPermissionOptionSchema).default([]),
});

export type DshSessionUpdateParams = z.infer<typeof dshSessionUpdateParamsSchema>;
export type DshPermissionRequestParams = z.infer<typeof dshPermissionRequestParamsSchema>;

export interface DshPermissionResponse {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
}

/** Standard ACP stdio MCP server payload expected by upstream @deepseek-ai/dsh-acp (omits `type`). */
export interface DshAcpStdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface DshNegotiatedCapabilities {
  readonly protocolVersion: number;
  readonly supportsImageInput: boolean;
  readonly supportsHttpMcp: boolean;
  readonly supportsResume: boolean;
  readonly supportsList: boolean;
  readonly supportsClose: boolean;
  readonly agentName: string;
  readonly agentVersion?: string;
}

export interface ParsedDshConfigCatalog {
  readonly replyModels: ReplyModels;
  readonly modelValueByKey: ReadonlyMap<string, string>;
  readonly effortValueByKey: ReadonlyMap<string, string>;
  readonly hasModelOption: boolean;
  readonly hasEffortOption: boolean;
}

export function toDshAcpMcpServers(
  servers: Readonly<Record<string, StdioMcpServer>>,
): DshAcpStdioMcpServer[] {
  const result: DshAcpStdioMcpServer[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (!isAbsolute(server.command)) {
      throw new PierError(
        'pier_mcp_invalid',
        `Pier MCP stdio command for "${name}" must be an absolute path.`,
        400,
      );
    }
    const env = Object.entries(server.env ?? {}).map(([k, v]) => ({ name: k, value: v }));
    result.push({ name, command: server.command, args: [...server.args], env });
  }
  return result;
}

function decodeModelPair(rawValue: string): { provider?: string; model: string } {
  try {
    const parsed: unknown = JSON.parse(rawValue);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
    ) {
      return { provider: parsed[0], model: parsed[1] };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { model: rawValue };
}

export function parseDshConfigOptions(
  configOptions: readonly DshConfigOption[] | undefined,
  acceptsImages: boolean,
): ParsedDshConfigCatalog {
  const list = configOptions ?? [];
  const modelOpt = list.find((opt) => opt.id === 'model' || opt.category === 'model');
  const effortOpt = list.find(
    (opt) => opt.id === 'reasoning_effort' || opt.category === 'thought_level',
  );

  const effortValueByKey = new Map<string, string>();
  const rawEfforts: Array<{ id: string; description: string }> = [];
  let hasProviderDefaultEffort = false;
  if (effortOpt?.options) {
    for (const item of effortOpt.options) {
      if ('options' in item) continue;
      if (item.value === '') {
        hasProviderDefaultEffort = true;
        effortValueByKey.set('auto', '');
        effortValueByKey.set('', '');
        rawEfforts.push({ id: 'auto', description: item.description ?? item.name });
      } else {
        effortValueByKey.set(item.value, item.value);
        effortValueByKey.set(item.value.toLowerCase(), item.value);
        rawEfforts.push({ id: item.value, description: item.description ?? item.name });
      }
    }
  }
  const normalizedEfforts: ReplyEffort[] = normalizeReplyEfforts(rawEfforts);

  const modelValueByKey = new Map<string, string>();
  const models: ReplyModel[] = [];
  let currentModelId: string | undefined;

  const registerChoice = (choice: z.infer<typeof configValueSchema>, groupId?: string): void => {
    const pair = decodeModelPair(choice.value);
    const provider = pair.provider ?? groupId;
    const canonicalId = provider ? `${provider}/${pair.model}` : pair.model;
    const aliases = [...new Set([pair.model, choice.value].filter((v) => v !== canonicalId))];
    modelValueByKey.set(canonicalId, choice.value);
    modelValueByKey.set(choice.value, choice.value);
    if (!modelValueByKey.has(pair.model)) modelValueByKey.set(pair.model, choice.value);
    const isCurrent = modelOpt?.currentValue === choice.value;
    if (isCurrent) currentModelId = canonicalId;
    models.push({
      id: canonicalId,
      name: choice.name,
      ...(aliases.length > 0 && { aliases }),
      ...(choice.description && { description: choice.description }),
      ...(isCurrent && { isDefault: true }),
      efforts: normalizedEfforts,
      ...(normalizedEfforts.length > 0 && {
        defaultEffort: hasProviderDefaultEffort ? 'auto' : normalizedEfforts[0]!.id,
      }),
      acceptsImages,
    });
  };

  if (modelOpt?.options) {
    for (const entry of modelOpt.options) {
      if ('options' in entry) {
        for (const child of entry.options) registerChoice(child, entry.group);
      } else {
        registerChoice(entry);
      }
    }
  }

  let currentEffort: string | undefined;
  if (effortOpt && effortOpt.currentValue !== undefined && effortOpt.currentValue !== null) {
    currentEffort = effortOpt.currentValue === '' ? 'auto' : effortOpt.currentValue;
  }

  const current: ReplySettings | undefined =
    currentModelId || currentEffort
      ? {
          ...(currentModelId && { model: currentModelId }),
          ...(currentEffort && { effort: currentEffort }),
        }
      : undefined;

  return {
    replyModels: {
      ...(current && { current }),
      controls: {
        model: models.length > 0,
        effort: normalizedEfforts.length > 0,
      },
      models,
    },
    modelValueByKey,
    effortValueByKey,
    hasModelOption: Boolean(modelOpt),
    hasEffortOption: Boolean(effortOpt),
  };
}

/** Return a session-independent copy of advertised config options with `currentValue` stripped. */
export function stripConfigCurrentValues(
  configOptions: readonly DshConfigOption[] | undefined,
): DshConfigOption[] | undefined {
  if (!configOptions || configOptions.length === 0) return undefined;
  return configOptions.map((opt) => ({
    ...opt,
    currentValue: undefined,
  }));
}

export function mapJsonRpcError(method: string, error: unknown): PierError {
  if (error instanceof PierError) return error;
  const errObj =
    error && typeof error === 'object' ? (error as { code?: unknown; message?: unknown }) : {};
  const code = typeof errObj.code === 'number' ? errObj.code : undefined;
  const message =
    typeof errObj.message === 'string' && errObj.message.trim()
      ? errObj.message.trim()
      : error instanceof Error
        ? error.message
        : `DSH ACP ${method} failed.`;
  if (code === -32000 || /authentication required/i.test(message)) {
    return new PierError(
      'dsh_auth_required',
      'DeepSeek Harness 未登录或凭据已失效，请先在本机完成认证。',
      503,
    );
  }
  if (code === -32002 || /unknown session|session is not resumable/i.test(message)) {
    return new PierError('session_not_found', message, 404);
  }
  if (code === -32602) {
    if (/already in flight|already active/i.test(message)) {
      return new PierError('session_in_use', message, 409);
    }
    return new PierError('invalid_request', message, 400);
  }
  if (/timeout|timed out/i.test(message)) {
    return new PierError('request_timeout', `DeepSeek Harness ${method} 请求超时。`, 504);
  }
  if (/ACP disconnected|ACP client closing|ACP 连接已关闭/i.test(message)) {
    const exitMatch = /\(exit_code:(\d+)\)/.exec(message);
    if (exitMatch) {
      return new PierError(
        'dsh_disconnected',
        `DeepSeek Harness ACP 子进程异常退出（退出码 ${exitMatch[1]}），请检查本机 dsh 状态后重试。`,
        503,
      );
    }
    const signalMatch = /\(signal:([A-Z0-9_]+)\)/.exec(message);
    if (signalMatch) {
      return new PierError(
        'dsh_disconnected',
        `DeepSeek Harness ACP 子进程因信号 ${signalMatch[1]} 终止，请重试。`,
        503,
      );
    }
    return new PierError('dsh_disconnected', 'DeepSeek Harness ACP 连接已断开。', 503);
  }
  return new PierError('dsh_protocol', `DeepSeek Harness ${method} 失败：${message}`, 502);
}
