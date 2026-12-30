import { z } from 'zod';
import {
  PierError,
  type PermissionMode,
  type ReplyImage,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
  type StdioMcpServer,
} from '@ai-pier/core';

export const acpSessionInfo = z.looseObject({
  sessionId: z.string().min(1),
  cwd: z.string().default(''),
  title: z.string().nullish(),
  updatedAt: z.string().nullish(),
  additionalDirectories: z.array(z.string()).nullish(),
  _meta: z.record(z.string(), z.unknown()).nullish(),
});

export function extractAdditionalDirectories(item: {
  additionalDirectories?: readonly string[] | null;
  _meta?: Readonly<Record<string, unknown>> | null;
}): string[] {
  const fromTop = Array.isArray(item.additionalDirectories)
    ? item.additionalDirectories.filter(
        (dir): dir is string => typeof dir === 'string' && dir.trim().length > 0,
      )
    : [];
  const metaDirs = item._meta?.additionalDirectories;
  const fromMeta = Array.isArray(metaDirs)
    ? metaDirs.filter((dir): dir is string => typeof dir === 'string' && dir.trim().length > 0)
    : [];
  return [...new Set([...fromTop, ...fromMeta])];
}

export const acpSessionListResult = z.object({
  sessions: z.array(acpSessionInfo).default([]),
  nextCursor: z.string().nullish(),
});

export const acpModelEntry = z.object({
  modelId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
});

export const acpModeEntry = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
});

export const acpConfigOptionValue = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().nullish(),
});

export const acpConfigOptionGroup = z.object({
  group: z.string(),
  name: z.string(),
  options: z.array(acpConfigOptionValue),
});

export const acpConfigOption = z.object({
  id: z.string(),
  name: z.string().optional(),
  category: z.string().nullish(),
  type: z.string().optional(),
  currentValue: z.string().nullish(),
  options: z
    .array(z.union([acpConfigOptionValue, acpConfigOptionGroup]))
    .transform((items) => items.flatMap((item) => ('options' in item ? item.options : [item])))
    .optional(),
});

export const acpSessionInitResult = z.looseObject({
  sessionId: z.string().min(1).optional(),
  models: z
    .object({
      availableModels: z.array(acpModelEntry).default([]),
      currentModelId: z.string().nullish(),
    })
    .nullish(),
  modes: z
    .object({
      currentModeId: z.string().nullish(),
      availableModes: z.array(acpModeEntry).default([]),
    })
    .nullish(),
  configOptions: z.array(acpConfigOption).nullish(),
});

export const acpInitializeResult = acpSessionInitResult.extend({
  protocolVersion: z.number().int().optional(),
  agentCapabilities: z.record(z.string(), z.unknown()).nullish(),
  agentInfo: z.object({ name: z.string().optional(), version: z.string().optional() }).nullish(),
});

export const acpPromptResult = z.looseObject({
  stopReason: z.string().default('end_turn'),
  usage: z.record(z.string(), z.unknown()).nullish(),
});

export const acpPermissionOption = z.object({
  optionId: z.string().min(1),
  name: z.string().min(1),
  kind: z.string().optional(),
});

export const acpPermissionRequest = z.object({
  id: z.union([z.string(), z.number().int()]),
  method: z.literal('session/request_permission'),
  params: z.looseObject({
    sessionId: z.string().min(1),
    toolCall: z.looseObject({
      toolCallId: z.string().optional(),
      name: z.string().nullish(),
      title: z.string().nullish(),
      kind: z.string().nullish(),
      args: z.unknown().optional(),
      rawInput: z.unknown().optional(),
      locations: z.array(z.looseObject({ path: z.string().nullish() })).nullish(),
    }),
    options: z.array(acpPermissionOption).default([]),
  }),
});

export const acpSessionUpdateNotice = z.object({
  method: z.literal('session/update'),
  params: z.object({
    sessionId: z.string().min(1),
    update: z.looseObject({
      sessionUpdate: z.string(),
    }),
  }),
});

export type AcpSessionInitResult = z.infer<typeof acpSessionInitResult>;
export type AcpConfigOption = z.infer<typeof acpConfigOption>;
export type AcpPermissionRequest = z.infer<typeof acpPermissionRequest>;
export type AcpSessionUpdate = z.infer<typeof acpSessionUpdateNotice>['params']['update'];

export function decodeAcp<T>(
  schema: z.ZodType<T>,
  value: unknown,
  method: string,
  { errorCode = 'acp_protocol', label = 'ACP' }: { errorCode?: string; label?: string } = {},
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new PierError(errorCode, `${label} 返回了无法识别的 ${method} 响应。`, 502);
  }
  return parsed.data;
}

const effortSuffixes = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const effortPattern = /^(.+)-(none|low|medium|high|xhigh|max)$/;
const tieredSuffixPattern = /^(.+)-tiered$/;
const effortLabelPattern = /\s+\((None|Low|Medium|High|XHigh|Extra|Max)\)$/i;

const effortDescriptions: Readonly<Record<string, string>> = {
  none: '关闭深度思考，最快响应',
  low: '轻度思考，适合简单问题',
  medium: '均衡思考深度与响应速度',
  high: '较深推理，适合复杂编码与分析',
  xhigh: '极深推理，适合高难度任务',
  max: '最大思考深度',
};

function effortDescription(id: string, name?: string) {
  return effortDescriptions[id] ?? name ?? id;
}

function stripTieredSuffix(base: string): string {
  const tiered = tieredSuffixPattern.exec(base);
  return tiered ? tiered[1] : base;
}

export function splitModelVariant(slug: string): { base: string; effort?: string } {
  const match = effortPattern.exec(slug);
  if (!match) return { base: slug };
  return { base: match[1], effort: match[2] };
}

function preferredDefaultEffort(efforts: readonly { id: string }[]): string | undefined {
  for (const preferred of ['high', 'medium', 'low', 'xhigh', 'max', 'none']) {
    if (efforts.some((item) => item.id === preferred)) return preferred;
  }
  return efforts[0]?.id;
}

function sortEfforts(efforts: { id: string; description: string }[]) {
  const order = new Map<string, number>(effortSuffixes.map((id, index) => [id, index]));
  return [...efforts].sort(
    (a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99) || a.id.localeCompare(b.id),
  );
}

function groupModelVariants(
  available: readonly z.infer<typeof acpModelEntry>[],
  currentSlug?: string,
): ReplyModels {
  const grouped = new Map<
    string,
    {
      id: string;
      name: string;
      efforts: Map<string, string>;
      aliases: Set<string>;
    }
  >();
  for (const { modelId: slug, name: label } of available) {
    const suffix = effortPattern.exec(slug);
    const labelSuffix = effortLabelPattern.exec(label);
    if (suffix && labelSuffix) {
      const [, base, effort] = suffix;
      const baseName = label.slice(0, label.length - labelSuffix[0].length).trim();
      let entry = grouped.get(base);
      if (!entry) {
        entry = { id: base, name: baseName || base, efforts: new Map(), aliases: new Set() };
        grouped.set(base, entry);
      }
      entry.efforts.set(effort, effortDescription(effort, labelSuffix[1]));
      entry.aliases.add(slug);
    } else if (!grouped.has(slug)) {
      grouped.set(slug, { id: slug, name: label.trim(), efforts: new Map(), aliases: new Set() });
    }
  }
  const models: ReplyModel[] = [...grouped.values()].map((entry) => {
    const efforts = sortEfforts(
      [...entry.efforts.entries()].map(([id, description]) => ({ id, description })),
    );
    const defaultEffort = preferredDefaultEffort(efforts);
    return {
      id: entry.id,
      name: entry.name,
      ...(entry.aliases.size > 0 && { aliases: [...entry.aliases] }),
      efforts,
      ...(defaultEffort && { defaultEffort }),
      acceptsImages: true,
    };
  });
  const current = currentSelection(models, currentSlug);
  return {
    controls: { model: true, effort: true },
    ...(current && { current }),
    models,
  };
}

/** Build ReplyModels from ACP session/new, session/load, or session/resume result. */
export function parseModelsFromAcp(
  result: Pick<AcpSessionInitResult, 'models' | 'modes' | 'configOptions'>,
  fallbackModelSlug?: string,
): ReplyModels {
  const options = result.configOptions ?? [];
  const modelOpt = options.find((opt) => opt.id === 'model' || opt.category === 'model');
  const effortOpt = options.find(
    (opt) => opt.id === 'thought_level' || opt.category === 'thought_level',
  );
  const modeOpt = options.find((opt) => opt.id === 'mode' || opt.category === 'mode');
  const available = result.models?.availableModels ?? [];

  if (!modelOpt?.options?.length) {
    const parsed = groupModelVariants(
      available,
      result.models?.currentModelId ?? fallbackModelSlug,
    );
    const currentMode = modeOpt?.currentValue ?? result.modes?.currentModeId ?? undefined;
    if (currentMode) {
      parsed.current = { ...parsed.current, permissionMode: currentMode };
    }
    return parsed;
  }

  const variantsByBase = new Map<string, { efforts: Map<string, string>; aliases: Set<string> }>();
  for (const item of available) {
    const { base, effort } = splitModelVariant(item.modelId);
    if (!effort) continue;
    let bucket = variantsByBase.get(base);
    if (!bucket) {
      bucket = { efforts: new Map(), aliases: new Set() };
      variantsByBase.set(base, bucket);
    }
    bucket.efforts.set(effort, effortDescription(effort));
    bucket.aliases.add(item.modelId);
  }

  const models: ReplyModel[] = modelOpt.options.map((opt) => {
    const bucket = variantsByBase.get(opt.value);
    const effortMap = new Map<string, string>(bucket?.efforts ?? []);
    if (opt.value === modelOpt.currentValue && effortOpt?.options?.length) {
      for (const level of effortOpt.options) {
        if (!effortMap.has(level.value)) {
          effortMap.set(level.value, effortDescription(level.value, level.name));
        }
      }
    }
    const efforts = sortEfforts(
      [...effortMap.entries()].map(([id, description]) => ({ id, description })),
    );
    const defaultEffort = preferredDefaultEffort(efforts);
    return {
      id: opt.value,
      name: opt.name,
      ...(opt.description && { description: opt.description }),
      ...(bucket?.aliases.size && { aliases: [...bucket.aliases] }),
      efforts,
      ...(defaultEffort && { defaultEffort }),
      acceptsImages: true,
    };
  });

  const currentModel =
    modelOpt.currentValue ??
    currentSelection(models, result.models?.currentModelId ?? fallbackModelSlug)?.model;
  const currentEffort =
    effortOpt?.currentValue ??
    currentSelection(models, result.models?.currentModelId ?? fallbackModelSlug)?.effort;
  const currentMode = modeOpt?.currentValue ?? result.modes?.currentModeId ?? undefined;
  const current: ReplySettings = {
    ...(currentModel && { model: currentModel }),
    ...(currentEffort && { effort: currentEffort }),
    ...(currentMode && { permissionMode: currentMode }),
  };

  return {
    controls: { model: true, effort: true },
    ...(Object.keys(current).length > 0 && { current }),
    models,
  };
}

export function parsePermissionModesFromAcp(
  result: Pick<AcpSessionInitResult, 'modes' | 'configOptions'>,
): PermissionMode[] {
  const mode = result.configOptions?.find((opt) => opt.id === 'mode' || opt.category === 'mode');
  const available = result.modes?.availableModes;
  const entries = available?.length
    ? available
    : (mode?.options ?? []).map(({ value, name, description }) => ({
        id: value,
        name,
        description,
      }));
  const current = result.modes?.currentModeId ?? mode?.currentValue;
  return entries.map(({ id, name, description }) => ({
    id,
    label: name,
    description: description ?? '',
    isDefault: id === current,
  }));
}

export function currentSelection(
  models: readonly ReplyModel[],
  slug?: string | null,
): ReplySettings | undefined {
  if (!slug) return undefined;
  const direct = models.find((m) => m.id === slug);
  if (direct) return { model: direct.id };
  const byAlias = models.find((m) => m.aliases?.includes(slug));
  if (byAlias) {
    const { effort } = splitModelVariant(slug);
    return { model: byAlias.id, ...(effort && { effort }) };
  }
  const { base, effort } = splitModelVariant(slug);
  const byBase = models.find((m) => m.id === base);
  if (byBase) return { model: byBase.id, ...(effort && { effort }) };
  const normalizedBase = stripTieredSuffix(base);
  if (normalizedBase !== base) {
    const byNormalized =
      models.find((m) => m.id === normalizedBase) ??
      models.find((m) => m.aliases?.includes(normalizedBase));
    if (byNormalized) return { model: byNormalized.id, ...(effort && { effort }) };
    if (effort) {
      const normalizedAlias = `${normalizedBase}-${effort}`;
      const byNormalizedAlias = models.find((m) => m.aliases?.includes(normalizedAlias));
      if (byNormalizedAlias) return { model: byNormalizedAlias.id, effort };
    }
  }
  if (effort) {
    return { model: normalizedBase, effort };
  }
  return { model: slug };
}

export function resolveAcpSelection(
  catalog: ReplyModels,
  settings?: ReplySettings,
): { model?: string; effort?: string; permissionMode?: string } {
  if (!settings) return {};
  let model = settings.model;
  let effort = settings.effort;
  if (model) {
    const split = splitModelVariant(model);
    const normalizedBase = stripTieredSuffix(split.base);
    const matched =
      catalog.models.find((m) => m.id === model) ??
      catalog.models.find((m) => m.aliases?.includes(model!)) ??
      (normalizedBase !== split.base
        ? (catalog.models.find((m) => m.id === normalizedBase) ??
          (split.effort
            ? catalog.models.find((m) => m.aliases?.includes(`${normalizedBase}-${split.effort}`))
            : undefined))
        : undefined);
    if (matched && matched.id !== model) {
      model = matched.id;
      if (!effort && split.effort) effort = split.effort;
    }
  }
  return {
    ...(model && { model }),
    ...(effort && { effort }),
    ...(settings.permissionMode && { permissionMode: settings.permissionMode }),
  };
}

export function toAcpMcpServers(servers?: Record<string, StdioMcpServer>) {
  if (!servers) return [];
  return Object.entries(servers).map(([name, server]) => ({
    name,
    command: server.command,
    args: [...server.args],
    env: Object.entries(server.env ?? {}).map(([key, value]) => ({ name: key, value })),
  }));
}

export function buildAcpPromptParams(
  sessionId: string,
  text: string,
  images: readonly ReplyImage[] = [],
) {
  const prompt: Record<string, unknown>[] = [];
  if (text) prompt.push({ type: 'text', text });
  for (const image of images) {
    prompt.push({ type: 'image', mimeType: image.mediaType, data: image.data });
  }
  return { sessionId, prompt };
}
