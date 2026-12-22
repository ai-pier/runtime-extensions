import type { ReplyModel, ReplyModels } from '@ai-pier/core';

const DECLARED_MODELS_PATTERN = /(?:^|[\r\n.])\s*models\s+within\s+this\s+group\s*:\s*([^\r\n]+)/i;
const EFFORT_LABEL_SUFFIX = /\s+\((none|low|medium|high|xhigh|extra|max)\)$/i;
const EFFORT_SLUG_SUFFIX = /-(none|low|medium|high|xhigh|max)$/i;
const MAX_MODEL_IDS_PER_WINDOW = 128;

export interface AgyUsageGroupDescriptor {
  name: string;
  description?: string;
}

function normalizeLabel(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function stripEffortLabel(normalizedLabel: string): string {
  return normalizedLabel.replace(EFFORT_LABEL_SUFFIX, '').trim();
}

function normalizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function stripEffortSlug(normalizedSlug: string): string {
  return normalizedSlug.replace(EFFORT_SLUG_SUFFIX, '');
}

/**
 * Extract the official model family names listed in an `agy usage --json`
 * group description (e.g. `"Models within this group: Family A, Family B"`).
 */
export function parseAgyGroupDeclaredModels(description?: string): string[] {
  if (!description) return [];
  const match = DECLARED_MODELS_PATTERN.exec(description);
  if (!match?.[1]) return [];
  const rawList = match[1].replace(/[.。]+$/, '').trim();
  if (!rawList) return [];
  return rawList
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function modelMatchesDeclaredEntry(model: ReplyModel, declared: string): boolean {
  const declaredNorm = normalizeLabel(declared);
  if (!declaredNorm) return false;
  const declaredBase = stripEffortLabel(declaredNorm);
  const modelNameNorm = normalizeLabel(model.name);
  const modelNameBase = stripEffortLabel(modelNameNorm);

  if (modelNameNorm === declaredNorm || modelNameBase === declaredBase) {
    return true;
  }

  const declaredLower = declared.trim().toLowerCase();
  if (
    model.id.toLowerCase() === declaredLower ||
    model.aliases?.some((alias) => alias.toLowerCase() === declaredLower)
  ) {
    return true;
  }

  const declaredSlug = normalizeSlug(declared);
  if (!declaredSlug) return false;
  const modelIdSlug = normalizeSlug(model.id);
  if (modelIdSlug === declaredSlug || stripEffortSlug(modelIdSlug) === declaredSlug) {
    return true;
  }
  if (
    model.aliases?.some((alias) => {
      const aliasSlug = normalizeSlug(alias);
      return aliasSlug === declaredSlug || stripEffortSlug(aliasSlug) === declaredSlug;
    })
  ) {
    return true;
  }
  return false;
}

function expandModelIds(models: readonly ReplyModel[]): string[] {
  const withAliases: string[] = [];
  const seen = new Set<string>();
  for (const model of models) {
    if (!seen.has(model.id)) {
      seen.add(model.id);
      withAliases.push(model.id);
    }
    for (const alias of model.aliases ?? []) {
      if (!seen.has(alias)) {
        seen.add(alias);
        withAliases.push(alias);
      }
    }
  }
  if (withAliases.length <= MAX_MODEL_IDS_PER_WINDOW) return withAliases;
  return [...new Set(models.map((model) => model.id))].slice(0, MAX_MODEL_IDS_PER_WINDOW);
}

/**
 * Dynamically bind `agy usage --json` groups to live catalog models without
 * hardcoding any model names. Models matching multiple groups are excluded
 * (fail closed) to guarantee strict pool isolation.
 */
export function resolveAgyQuotaModelGroups(
  groups: readonly AgyUsageGroupDescriptor[],
  models: readonly ReplyModel[] = [],
  explicitGroups: Readonly<Record<string, readonly string[]>> = {},
): Readonly<Record<string, readonly string[]>> {
  const resolved: Record<string, readonly string[]> = {};
  const declaredByGroup = new Map<string, string[]>();

  for (const group of groups) {
    const explicit = explicitGroups[group.name];
    if (explicit) {
      resolved[group.name] = [...new Set(explicit)];
      continue;
    }
    const declared = parseAgyGroupDeclaredModels(group.description);
    if (declared.length > 0) declaredByGroup.set(group.name, declared);
  }

  if (models.length === 0 || declaredByGroup.size === 0) {
    return resolved;
  }

  const matchedModelsByGroup = new Map<string, ReplyModel[]>();
  for (const groupName of declaredByGroup.keys()) {
    matchedModelsByGroup.set(groupName, []);
  }

  for (const model of models) {
    const matchingGroups: string[] = [];
    for (const [groupName, declaredEntries] of declaredByGroup) {
      if (declaredEntries.some((entry) => modelMatchesDeclaredEntry(model, entry))) {
        matchingGroups.push(groupName);
      }
    }
    // Fail closed on ambiguous cross-group matches so pools can never bleed into each other.
    if (matchingGroups.length === 1) {
      matchedModelsByGroup.get(matchingGroups[0]!)!.push(model);
    }
  }

  for (const [groupName, matchedModels] of matchedModelsByGroup) {
    const ids = expandModelIds(matchedModels);
    if (ids.length > 0) resolved[groupName] = ids;
  }

  return resolved;
}

/**
 * Annotate a `ReplyModels` catalog with `quotaGroupRef` derived from the latest
 * observed `agy usage --json` group descriptors and any explicit overrides.
 */
export function annotateAgyCatalogQuotaGroups(
  catalog: ReplyModels,
  groups: readonly AgyUsageGroupDescriptor[],
  explicitGroups: Readonly<Record<string, readonly string[]>> = {},
): ReplyModels {
  if (catalog.models.length === 0) return catalog;
  const hasExplicit = Object.keys(explicitGroups).length > 0;
  if (groups.length === 0 && !hasExplicit) return catalog;

  const declaredByGroup = new Map<string, string[]>();
  const explicitIdsByGroup = new Map<string, Set<string>>();
  for (const [groupName, ids] of Object.entries(explicitGroups)) {
    explicitIdsByGroup.set(groupName, new Set(ids));
  }
  for (const group of groups) {
    if (explicitIdsByGroup.has(group.name)) continue;
    const declared = parseAgyGroupDeclaredModels(group.description);
    if (declared.length > 0) declaredByGroup.set(group.name, declared);
  }

  let changed = false;
  const models = catalog.models.map((model) => {
    const hits: string[] = [];
    for (const [groupName, explicitIds] of explicitIdsByGroup) {
      if (explicitIds.has(model.id) || model.aliases?.some((alias) => explicitIds.has(alias))) {
        hits.push(groupName);
      }
    }
    for (const [groupName, declaredEntries] of declaredByGroup) {
      if (declaredEntries.some((entry) => modelMatchesDeclaredEntry(model, entry))) {
        hits.push(groupName);
      }
    }
    if (hits.length === 1 && model.quotaGroupRef !== hits[0]) {
      changed = true;
      return { ...model, quotaGroupRef: hits[0]! };
    }
    return model;
  });

  return changed ? { ...catalog, models } : catalog;
}
