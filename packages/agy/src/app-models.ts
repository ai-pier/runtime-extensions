import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  PierError,
  validateReplySettings,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import { createAgyModelCache, type AgyModelCache } from './model-cache.ts';
import { currentSelection, parseModelsFromCli, resolveAcpSelection } from './protocol.ts';

const execFileAsync = promisify(execFile);
const appModelSlugPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidAppModelSlug(slug: string | undefined): slug is string {
  return typeof slug === 'string' && appModelSlugPattern.test(slug);
}

export function createAppModelCache(options: {
  executable: string;
  env?: NodeJS.ProcessEnv;
  onError?: (error: unknown) => void;
}): AgyModelCache {
  return createAgyModelCache({
    load: async () => {
      try {
        const { stdout } = await execFileAsync(options.executable, ['models'], {
          env: options.env,
          timeout: 15_000,
          maxBuffer: 2 * 1024 * 1024,
        });
        return parseModelsFromCli(stdout);
      } catch (error) {
        options.onError?.(error);
        throw error;
      }
    },
  });
}

const agentApiTierModels: readonly ReplyModel[] = [
  {
    id: 'pro',
    name: 'Pro (Tier)',
    description: 'Antigravity App Pro 档位（由 App 选择默认 Pro 模型）',
    efforts: [],
    acceptsImages: true,
  },
  {
    id: 'flash',
    name: 'Flash (Tier)',
    description: 'Antigravity App Flash 档位（均衡速度与能力）',
    efforts: [],
    acceptsImages: true,
  },
  {
    id: 'flash_lite',
    name: 'Flash Lite (Tier)',
    description: 'Antigravity App Flash Lite 档位（最快响应）',
    efforts: [],
    acceptsImages: true,
  },
];

export function mergeAppModels(
  cliCatalog: ReplyModels | undefined,
  fallbackSlug?: string,
): ReplyModels {
  const models: ReplyModel[] = [];
  const seen = new Set<string>();
  for (const model of cliCatalog?.models ?? []) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    models.push({ ...model, acceptsImages: true });
  }
  for (const tier of agentApiTierModels) {
    if (seen.has(tier.id)) continue;
    seen.add(tier.id);
    models.push({ ...tier });
  }
  const current = currentSelection(models, fallbackSlug) ?? cliCatalog?.current;
  return {
    controls: {
      model: true,
      effort: models.some((m) => m.efforts.length > 0),
    },
    ...(current && { current }),
    models,
  };
}

export function resolveAppModelSlug(
  catalog: ReplyModels,
  settings?: ReplySettings,
  hasImages = false,
): string | undefined {
  if (!settings) return undefined;
  if (settings.permissionMode) {
    throw new PierError(
      'permission_mode_unavailable',
      'Antigravity App 暂不支持通过桥接切换权限模式。',
      409,
    );
  }
  if (!settings.model && !settings.effort) return undefined;
  validateReplySettings(catalog, settings, hasImages);
  const selected = resolveAcpSelection(catalog, settings);
  const baseId = selected.model ?? catalog.current?.model;
  if (!baseId) return undefined;
  const entry = catalog.models.find((m) => m.id === baseId);
  if (!entry) return baseId;
  const effort =
    selected.effort ?? (settings.model ? entry.defaultEffort : catalog.current?.effort);
  if (effort) {
    const variant = `${entry.id}-${effort}`;
    if (entry.aliases?.includes(variant)) return variant;
  }
  return entry.id;
}
