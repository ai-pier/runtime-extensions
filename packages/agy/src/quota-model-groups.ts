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

function modelTokens(model: ReplyModel): string[] {
  const tokens = [model.id];
  for (const alias of model.aliases ?? []) {
    if (!tokens.includes(alias)) tokens.push(alias);
  }
  return tokens;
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

function modelMatchesExplicitId(model: ReplyModel, explicitId: string): boolean {
  const lower = explicitId.trim().toLowerCase();
  if (!lower) return false;
  return (
    model.id.toLowerCase() === lower ||
    Boolean(model.aliases?.some((alias) => alias.toLowerCase() === lower))
  );
}

interface UnifiedGroupAssignments {
  idsByGroup: Record<string, readonly string[]>;
  groupByModelId: Map<string, string>;
}

/**
 * Single source of truth for cross-group uniqueness across explicit overrides,
 * dynamic `group.description` declarations, canonical model IDs, and all aliases.
 * Any model or alias claimed by more than one group is fail-closed excluded from
 * every group so quota pools can never bleed into each other.
 */
function resolveUnifiedGroupAssignments(
  groups: readonly AgyUsageGroupDescriptor[],
  models: readonly ReplyModel[],
  explicitGroups: Readonly<Record<string, readonly string[]>>,
): UnifiedGroupAssignments {
  const groupNames: string[] = [];
  const descriptorByName = new Map<string, AgyUsageGroupDescriptor>();
  for (const group of groups) {
    if (!descriptorByName.has(group.name)) {
      groupNames.push(group.name);
      descriptorByName.set(group.name, group);
    }
  }
  for (const groupName of Object.keys(explicitGroups)) {
    if (!descriptorByName.has(groupName)) {
      groupNames.push(groupName);
      descriptorByName.set(groupName, { name: groupName });
    }
  }

  const candidatesByGroup = new Map<
    string,
    { rawIds: string[]; matchedModels: ReplyModel[]; isExplicit: boolean }
  >();
  const tokenOwners = new Map<string, Set<string>>();

  const recordTokenOwner = (token: string, groupName: string) => {
    const key = token.trim().toLowerCase();
    if (!key) return;
    let owners = tokenOwners.get(key);
    if (!owners) {
      owners = new Set();
      tokenOwners.set(key, owners);
    }
    owners.add(groupName);
  };

  for (const groupName of groupNames) {
    const explicit = explicitGroups[groupName];
    const matchedModels: ReplyModel[] = [];
    const rawIds: string[] = [];
    const seenRaw = new Set<string>();

    if (explicit) {
      for (const entry of explicit) {
        const trimmed = entry.trim();
        if (!trimmed || seenRaw.has(trimmed)) continue;
        seenRaw.add(trimmed);
        rawIds.push(trimmed);
        recordTokenOwner(trimmed, groupName);
      }
      for (const model of models) {
        if (rawIds.some((id) => modelMatchesExplicitId(model, id))) {
          matchedModels.push(model);
          for (const token of modelTokens(model)) recordTokenOwner(token, groupName);
        }
      }
      candidatesByGroup.set(groupName, { rawIds, matchedModels, isExplicit: true });
    } else {
      const declared = parseAgyGroupDeclaredModels(descriptorByName.get(groupName)?.description);
      if (declared.length > 0 && models.length > 0) {
        for (const model of models) {
          if (declared.some((entry) => modelMatchesDeclaredEntry(model, entry))) {
            matchedModels.push(model);
            for (const token of modelTokens(model)) recordTokenOwner(token, groupName);
          }
        }
      }
      candidatesByGroup.set(groupName, { rawIds, matchedModels, isExplicit: false });
    }
  }

  const conflictedTokens = new Set<string>();
  for (const [token, owners] of tokenOwners) {
    if (owners.size > 1) conflictedTokens.add(token);
  }
  const conflictedModels = new Set<string>();
  for (const model of models) {
    const tokens = modelTokens(model);
    if (tokens.some((token) => conflictedTokens.has(token.trim().toLowerCase()))) {
      conflictedModels.add(model.id);
      for (const token of tokens) conflictedTokens.add(token.trim().toLowerCase());
    }
  }

  const idsByGroup: Record<string, readonly string[]> = {};
  const groupByModelId = new Map<string, string>();

  for (const groupName of groupNames) {
    const candidate = candidatesByGroup.get(groupName)!;
    const cleanModels = candidate.matchedModels.filter((model) => !conflictedModels.has(model.id));
    for (const model of cleanModels) {
      groupByModelId.set(model.id, groupName);
    }

    const withAliases: string[] = [];
    const canonicalOnly: string[] = [];
    const seenFull = new Set<string>();
    const seenCanonical = new Set<string>();

    const pushFull = (id: string) => {
      if (conflictedTokens.has(id.trim().toLowerCase()) || seenFull.has(id)) return;
      seenFull.add(id);
      withAliases.push(id);
    };
    const pushCanonical = (id: string) => {
      if (conflictedTokens.has(id.trim().toLowerCase()) || seenCanonical.has(id)) return;
      seenCanonical.add(id);
      canonicalOnly.push(id);
    };

    if (candidate.isExplicit) {
      for (const rawId of candidate.rawIds) {
        pushFull(rawId);
        pushCanonical(rawId);
      }
    }
    for (const model of cleanModels) {
      pushCanonical(model.id);
      for (const token of modelTokens(model)) pushFull(token);
    }

    const finalIds =
      withAliases.length <= MAX_MODEL_IDS_PER_WINDOW
        ? withAliases
        : canonicalOnly.slice(0, MAX_MODEL_IDS_PER_WINDOW);
    if (finalIds.length > 0) idsByGroup[groupName] = finalIds;
  }

  return { idsByGroup, groupByModelId };
}

/**
 * Dynamically bind `agy usage --json` groups to live catalog models without
 * hardcoding any model names. Any model or alias claimed by more than one group
 * (explicit or dynamic) is excluded fail-closed to guarantee strict pool isolation.
 */
export function resolveAgyQuotaModelGroups(
  groups: readonly AgyUsageGroupDescriptor[],
  models: readonly ReplyModel[] = [],
  explicitGroups: Readonly<Record<string, readonly string[]>> = {},
): Readonly<Record<string, readonly string[]>> {
  const { idsByGroup } = resolveUnifiedGroupAssignments(groups, models, explicitGroups);
  const resolved: Record<string, readonly string[]> = {};
  for (const group of groups) {
    const ids = idsByGroup[group.name];
    if (ids && ids.length > 0) resolved[group.name] = ids;
  }
  return resolved;
}

/**
 * Annotate a `ReplyModels` catalog with `quotaGroupRef` derived from the latest
 * observed `agy usage --json` group descriptors and any explicit overrides.
 * Clears stale `quotaGroupRef` values when a model is unmatched or ambiguous.
 */
export function annotateAgyCatalogQuotaGroups(
  catalog: ReplyModels,
  groups: readonly AgyUsageGroupDescriptor[],
  explicitGroups: Readonly<Record<string, readonly string[]>> = {},
): ReplyModels {
  if (catalog.models.length === 0) return catalog;
  const { groupByModelId } = resolveUnifiedGroupAssignments(groups, catalog.models, explicitGroups);

  let changed = false;
  const models = catalog.models.map((model) => {
    const nextGroup = groupByModelId.get(model.id);
    if (nextGroup === model.quotaGroupRef) return model;
    changed = true;
    if (nextGroup !== undefined) return { ...model, quotaGroupRef: nextGroup };
    const { quotaGroupRef: _removed, ...rest } = model;
    return rest;
  });

  return changed ? { ...catalog, models } : catalog;
}
