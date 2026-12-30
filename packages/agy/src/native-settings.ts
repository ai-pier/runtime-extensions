import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ReplyModel, ReplyModels, ReplySettings } from '@ai-pier/core';
import { currentSelection, resolveAcpSelection } from './protocol.ts';

const effortLabelPattern = /\s+\((None|Low|Medium|High|XHigh|Extra|Max)\)$/i;

function normalizeEffortLabel(raw: string): string {
  const lower = raw.toLowerCase();
  return lower === 'extra' ? 'xhigh' : lower;
}

/**
 * Read the persisted default model label/slug from Agy CLI's native `settings.json`.
 * Returns `undefined` when missing, unreadable, or malformed so discovery never fails closed.
 */
export async function readNativeSettingsModel(profile: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(profile, 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const value = (parsed as Record<string, unknown>).model;
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a raw Agy CLI `settings.json` `model` value (display label such as
 * `"Gemini Neon (XHigh)"`, `"Orchestrator (Neon)"`, or a model slug/alias)
 * against the live model catalog without hardcoding model names.
 */
export function resolveNativeSettingsSelection(
  models: readonly ReplyModel[],
  rawModel: string | undefined,
): { model: string; effort?: string } | undefined {
  const trimmed = rawModel?.trim();
  if (!trimmed || models.length === 0) return undefined;

  const bySlug = currentSelection(models, trimmed);
  if (bySlug?.model) {
    const matched = models.find((item) => item.id === bySlug.model);
    if (matched) {
      const validEffort =
        bySlug.effort && matched.efforts.some((entry) => entry.id === bySlug.effort)
          ? bySlug.effort
          : undefined;
      return {
        model: matched.id,
        ...(validEffort && { effort: validEffort }),
      };
    }
  }

  const lower = trimmed.toLowerCase();
  const exactByName = models.find((item) => item.name.trim().toLowerCase() === lower);
  if (exactByName) {
    return { model: exactByName.id };
  }

  const suffix = effortLabelPattern.exec(trimmed);
  if (!suffix) return undefined;
  const baseName = trimmed
    .slice(0, trimmed.length - suffix[0].length)
    .trim()
    .toLowerCase();
  if (!baseName) return undefined;
  const matched = models.find((item) => item.name.trim().toLowerCase() === baseName);
  if (!matched) return undefined;

  const effort = normalizeEffortLabel(suffix[1]);
  const validEffort = matched.efforts.some((entry) => entry.id === effort) ? effort : undefined;
  return {
    model: matched.id,
    ...(validEffort && { effort: validEffort }),
  };
}

/**
 * Overlay Agy CLI's native `settings.json` default model and reasoning effort onto
 * a create-time model catalog without mutating cached model entries or unrelated models.
 */
export function applyNativeDefaultCatalog(
  catalog: ReplyModels,
  rawModel: string | undefined,
): ReplyModels {
  const selection = resolveNativeSettingsSelection(catalog.models, rawModel);
  if (!selection) return catalog;

  const models = selection.effort
    ? catalog.models.map((item) =>
        item.id === selection.model ? { ...item, defaultEffort: selection.effort } : item,
      )
    : catalog.models;
  const { effort: _previousEffort, ...restCurrent } = catalog.current ?? {};
  return {
    ...catalog,
    models,
    current: {
      ...restCurrent,
      model: selection.model,
      ...(selection.effort && { effort: selection.effort }),
    },
  };
}

/**
 * Fill omitted model/effort fields during `create()` from Agy CLI's native `settings.json`
 * so ACP sessions start at the user's configured default instead of falling back to `high`.
 * Explicit caller overrides always win.
 */
export function mergeNativeDefaultForCreate(
  catalog: ReplyModels | undefined,
  settings: ReplySettings | undefined,
  rawModel: string | undefined,
): ReplySettings | undefined {
  if (!catalog) return settings;
  const selection = resolveNativeSettingsSelection(catalog.models, rawModel);
  if (!selection) return settings;

  if (!settings?.model && !settings?.effort) {
    return {
      ...settings,
      model: selection.model,
      ...(selection.effort && { effort: selection.effort }),
    };
  }

  if (settings.model && !settings.effort) {
    const requested = currentSelection(catalog.models, settings.model);
    if (requested?.model === selection.model && !requested.effort && selection.effort) {
      return { ...settings, effort: selection.effort };
    }
    return settings;
  }

  if (!settings.model && settings.effort) {
    const target = catalog.models.find((item) => item.id === selection.model);
    if (target?.efforts.some((entry) => entry.id === settings.effort)) {
      return { ...settings, model: selection.model };
    }
    return settings;
  }

  return settings;
}

export interface PreservedSettingsResult {
  settings?: ReplySettings;
  preservedEffort?: string;
}

/** Only inherit choices still offered by the session's current model catalog. */
export function mergePreservedSettings(
  catalog: ReplyModels | undefined,
  settings: ReplySettings | undefined,
  preserved: { model?: string; effort?: string } | undefined,
  { deferPreservedEffort = false }: { deferPreservedEffort?: boolean } = {},
): PreservedSettingsResult {
  if (!catalog) return { settings };
  const requested = resolveAcpSelection(catalog, settings);
  if (requested.model && (requested.model !== preserved?.model || requested.effort)) {
    return { settings: { ...settings, ...requested } };
  }
  if (!preserved) return { settings };

  const model = preserved.model ?? catalog.current?.model;
  const target = catalog.models.find((item) => item.id === model);
  if (!target) return { settings };
  if (requested.effort) {
    return {
      settings: {
        ...settings,
        ...(preserved.model && { model: preserved.model }),
        effort: requested.effort,
      },
    };
  }

  const nextSettings = preserved.model ? { ...settings, model: preserved.model } : settings;
  if (!preserved.effort) return { settings: nextSettings };
  if (deferPreservedEffort) {
    return { settings: nextSettings, preservedEffort: preserved.effort };
  }
  const supported = target.efforts.some((level) => level.id === preserved.effort);
  return {
    settings: {
      ...nextSettings,
      ...(supported && { effort: preserved.effort }),
    },
  };
}
