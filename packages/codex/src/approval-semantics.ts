import { z } from 'zod';

const fileSystemSpecialPathSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('root') }).strict(),
  z.object({ kind: z.literal('minimal') }).strict(),
  z.object({ kind: z.literal('project_roots'), subpath: z.string().nullish() }).strict(),
  z.object({ kind: z.literal('tmpdir') }).strict(),
  z.object({ kind: z.literal('slash_tmp') }).strict(),
]);

const fileSystemPathSchema = z.union([
  z.object({ type: z.literal('path'), path: z.string() }).strict(),
  z.object({ type: z.literal('glob_pattern'), pattern: z.string() }).strict(),
  z.object({ type: z.literal('special'), value: fileSystemSpecialPathSchema }).strict(),
]);

const fileSystemEntrySchema = z
  .object({
    path: fileSystemPathSchema,
    access: z.enum(['read', 'write', 'deny']),
  })
  .strict();

export const fileSystemPermissionsSchema = z.looseObject({
  read: z.array(z.string()).nullish(),
  write: z.array(z.string()).nullish(),
  globScanMaxDepth: z.number().int().nullish(),
  entries: z.array(z.unknown()).nullish(),
});

export const networkPermissionsSchema = z.looseObject({
  enabled: z.boolean().nullish(),
});

export const permissionProfileSchema = z.looseObject({
  network: networkPermissionsSchema.nullish(),
  fileSystem: fileSystemPermissionsSchema.nullish(),
});

export type PermissionProfile = z.infer<typeof permissionProfileSchema>;
type FileSystemEntry = z.infer<typeof fileSystemEntrySchema>;
type FileSystemPath = z.infer<typeof fileSystemPathSchema>;

const KNOWN_PROFILE_KEYS = new Set(['network', 'fileSystem']);
const KNOWN_NETWORK_KEYS = new Set(['enabled']);
const KNOWN_FS_KEYS = new Set(['read', 'write', 'globScanMaxDepth', 'entries']);

export type PermissionFieldDescriptor =
  | { kind: 'network.enabled'; value: boolean; label: string }
  | { kind: 'fileSystem.read'; value: string[]; label: string }
  | { kind: 'fileSystem.write'; value: string[]; label: string }
  | { kind: 'fileSystem.globScanMaxDepth'; value: number; label: string }
  | { kind: 'fileSystem.entries'; value: FileSystemEntry[]; label: string };

export interface ParsedPermissionProfile {
  descriptors: PermissionFieldDescriptor[];
  unknownFields: string[];
  displayLines: string[];
}

function unknownNonNullKeys(
  obj: Record<string, unknown>,
  known: ReadonlySet<string>,
  prefix = '',
): string[] {
  return Object.entries(obj)
    .filter(([key, value]) => !known.has(key) && value != null)
    .map(([key]) => (prefix ? `${prefix}.${key}` : key));
}

function formatFileSystemPath(path: FileSystemPath): string {
  if (path.type === 'path') return path.path;
  if (path.type === 'glob_pattern') return `glob:${path.pattern}`;
  const { value } = path;
  return value.kind === 'project_roots' && value.subpath
    ? `${value.kind}/${value.subpath}`
    : value.kind;
}

/**
 * Single source of truth for Codex permission requests: every descriptor drives
 * both user-facing description lines and the granted response payload. Unknown
 * fields are recorded explicitly and force fail-closed (decline-only) handling.
 */
export function parsePermissionProfile(
  profile: PermissionProfile | null | undefined,
): ParsedPermissionProfile {
  if (!profile) return { descriptors: [], unknownFields: [], displayLines: [] };
  const descriptors: PermissionFieldDescriptor[] = [];
  const unknownFields = unknownNonNullKeys(profile, KNOWN_PROFILE_KEYS);

  if (profile.network) {
    unknownFields.push(...unknownNonNullKeys(profile.network, KNOWN_NETWORK_KEYS, 'network'));
    if (typeof profile.network.enabled === 'boolean') {
      descriptors.push({
        kind: 'network.enabled',
        value: profile.network.enabled,
        label: profile.network.enabled ? '申请网络访问权限' : '网络访问：禁用',
      });
    }
  }

  if (profile.fileSystem) {
    const fs = profile.fileSystem;
    unknownFields.push(...unknownNonNullKeys(fs, KNOWN_FS_KEYS, 'fileSystem'));
    if (fs.read?.length) {
      descriptors.push({
        kind: 'fileSystem.read',
        value: [...fs.read],
        label: `申请读取路径：${fs.read.join(', ')}`,
      });
    }
    if (fs.write?.length) {
      descriptors.push({
        kind: 'fileSystem.write',
        value: [...fs.write],
        label: `申请写入路径：${fs.write.join(', ')}`,
      });
    }
    if (typeof fs.globScanMaxDepth === 'number') {
      descriptors.push({
        kind: 'fileSystem.globScanMaxDepth',
        value: fs.globScanMaxDepth,
        label: `文件搜索最大深度：${fs.globScanMaxDepth}`,
      });
    }
    if (fs.entries?.length) {
      const validEntries: FileSystemEntry[] = [];
      const formatted: string[] = [];
      for (const rawEntry of fs.entries) {
        const parsedEntry = fileSystemEntrySchema.safeParse(rawEntry);
        if (!parsedEntry.success) {
          unknownFields.push('fileSystem.entries');
          formatted.push('未识别文件系统规则');
          continue;
        }
        const entry = parsedEntry.data;
        validEntries.push(entry);
        formatted.push(`${entry.access}:${formatFileSystemPath(entry.path)}`);
      }
      if (validEntries.length > 0) {
        descriptors.push({
          kind: 'fileSystem.entries',
          value: validEntries,
          label: `申请文件系统权限：${formatted.join('；')}`,
        });
      }
    }
  }

  const displayLines = [
    ...descriptors.map((d) => d.label),
    ...(unknownFields.length ? [`包含未识别权限字段：${unknownFields.join(', ')}`] : []),
  ];
  return { descriptors, unknownFields, displayLines };
}

/**
 * Construct `GrantedPermissionProfile` strictly from rendered descriptors.
 * Any unknown field or empty descriptor list returns `undefined` (fail-closed).
 */
export function grantedPermissionsFrom(
  parsed: ParsedPermissionProfile,
): Record<string, unknown> | undefined {
  if (parsed.unknownFields.length > 0 || parsed.descriptors.length === 0) return undefined;
  let network: { enabled: boolean } | undefined;
  let fileSystem:
    | {
        read: string[] | null;
        write: string[] | null;
        globScanMaxDepth?: number;
        entries?: FileSystemEntry[];
      }
    | undefined;

  for (const descriptor of parsed.descriptors) {
    switch (descriptor.kind) {
      case 'network.enabled':
        network = { enabled: descriptor.value };
        break;
      case 'fileSystem.read':
        fileSystem ??= { read: null, write: null };
        fileSystem.read = descriptor.value;
        break;
      case 'fileSystem.write':
        fileSystem ??= { read: null, write: null };
        fileSystem.write = descriptor.value;
        break;
      case 'fileSystem.globScanMaxDepth':
        fileSystem ??= { read: null, write: null };
        fileSystem.globScanMaxDepth = descriptor.value;
        break;
      case 'fileSystem.entries':
        fileSystem ??= { read: null, write: null };
        fileSystem.entries = descriptor.value;
        break;
    }
  }

  const granted: Record<string, unknown> = {};
  if (network) granted.network = network;
  if (fileSystem) granted.fileSystem = fileSystem;
  return Object.keys(granted).length > 0 ? granted : undefined;
}

export interface FileChangeInterpretation {
  lines: string[];
  hasChanges: boolean;
  complete: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function formatNormalizedFileChange(
  kind: 'add' | 'delete' | 'update',
  path: string,
  movePath?: string | null,
  body?: string,
): string {
  const header =
    kind === 'add'
      ? `新增文件：${path}`
      : kind === 'delete'
        ? `删除文件：${path}`
        : movePath
          ? `更新并移动文件：${path} -> ${movePath}`
          : `更新文件：${path}`;
  return body ? `${header}\n${body}` : header;
}

const KNOWN_V2_CHANGE_KEYS = new Set(['path', 'kind', 'diff', 'move_path', 'movePath']);
const KNOWN_V2_KIND_ADD_DELETE_KEYS = new Set(['type']);
const KNOWN_V2_KIND_UPDATE_KEYS = new Set(['type', 'move_path', 'movePath']);

function readOptionalStringField(
  obj: Record<string, unknown>,
  key: string,
): { ok: boolean; value?: string } {
  const raw = obj[key];
  if (raw == null) return { ok: true };
  if (typeof raw === 'string') return { ok: true, value: raw };
  return { ok: false };
}

/**
 * Unified semantic interpreter for v2 `item.changes` (`FileUpdateChange[]`).
 * Preserves add/delete/update/move_path semantics and fails closed on unknown kinds/fields or malformed field types.
 */
export function interpretV2FileChanges(rawChanges: unknown): FileChangeInterpretation {
  if (!Array.isArray(rawChanges) || rawChanges.length === 0) {
    return { lines: [], hasChanges: false, complete: true };
  }
  const lines: string[] = [];
  let complete = true;

  for (const raw of rawChanges) {
    const entry = asRecord(raw);
    if (!entry || typeof entry.path !== 'string' || !entry.path.trim()) {
      complete = false;
      lines.push('未识别的文件变更项');
      continue;
    }
    const extraKeys = unknownNonNullKeys(entry, KNOWN_V2_CHANGE_KEYS);
    if (extraKeys.length > 0) complete = false;

    const diffField = readOptionalStringField(entry, 'diff');
    const entryMoveSnake = readOptionalStringField(entry, 'move_path');
    const entryMoveCamel = readOptionalStringField(entry, 'movePath');
    if (!diffField.ok || !entryMoveSnake.ok || !entryMoveCamel.ok) complete = false;
    const diff = diffField.value && diffField.value.length > 0 ? diffField.value : undefined;
    const rawKind = entry.kind;
    let kindType: string | undefined;
    let movePath: string | undefined = entryMoveSnake.value ?? entryMoveCamel.value;

    if (typeof rawKind === 'string') {
      kindType = rawKind;
    } else {
      const kindObj = asRecord(rawKind);
      if (kindObj && typeof kindObj.type === 'string') {
        kindType = kindObj.type;
        const allowed =
          kindType === 'update' ? KNOWN_V2_KIND_UPDATE_KEYS : KNOWN_V2_KIND_ADD_DELETE_KEYS;
        if (unknownNonNullKeys(kindObj, allowed).length > 0) complete = false;
        const kindMoveSnake = readOptionalStringField(kindObj, 'move_path');
        const kindMoveCamel = readOptionalStringField(kindObj, 'movePath');
        if (!kindMoveSnake.ok || !kindMoveCamel.ok) complete = false;
        movePath = kindMoveSnake.value ?? kindMoveCamel.value ?? movePath;
      }
    }

    if (kindType === 'add' || kindType === 'delete' || kindType === 'update') {
      const line = formatNormalizedFileChange(kindType, entry.path, movePath, diff);
      lines.push(
        extraKeys.length > 0 ? `${line}\n（含未识别字段：${extraKeys.join(', ')}）` : line,
      );
    } else {
      complete = false;
      const unknownLabel = kindType
        ? `未知变更操作(${kindType})：${entry.path}`
        : `未声明变更类型：${entry.path}`;
      lines.push(diff ? `${unknownLabel}\n${diff}` : unknownLabel);
    }
  }

  return { lines, hasChanges: lines.length > 0, complete };
}

const KNOWN_LEGACY_ADD_DELETE_KEYS = new Set(['type', 'content']);
const KNOWN_LEGACY_UPDATE_KEYS = new Set(['type', 'unified_diff', 'move_path']);

/**
 * Unified semantic interpreter for legacy `applyPatchApproval` (`fileChanges` map).
 * Renders add/delete content and update unified_diff + move_path; fails closed on unknown kinds/fields or malformed field types.
 */
export function interpretLegacyPatchChanges(
  rawMap: Record<string, Record<string, unknown> | undefined> | null | undefined,
): FileChangeInterpretation {
  if (!rawMap) return { lines: [], hasChanges: false, complete: true };
  const entries = Object.entries(rawMap);
  if (entries.length === 0) return { lines: [], hasChanges: false, complete: true };

  const lines: string[] = [];
  let complete = true;

  for (const [path, raw] of entries) {
    const entry = asRecord(raw);
    if (!entry || typeof entry.type !== 'string') {
      complete = false;
      lines.push(`未知变更操作：${path}`);
      continue;
    }
    if (entry.type === 'add' || entry.type === 'delete') {
      const extraKeys = unknownNonNullKeys(entry, KNOWN_LEGACY_ADD_DELETE_KEYS);
      const contentField = readOptionalStringField(entry, 'content');
      if (extraKeys.length > 0 || !contentField.ok) complete = false;
      const content =
        contentField.value && contentField.value.length > 0 ? contentField.value : undefined;
      const line = formatNormalizedFileChange(entry.type, path, undefined, content);
      lines.push(
        extraKeys.length > 0 ? `${line}\n（含未识别字段：${extraKeys.join(', ')}）` : line,
      );
    } else if (entry.type === 'update') {
      const extraKeys = unknownNonNullKeys(entry, KNOWN_LEGACY_UPDATE_KEYS);
      const moveField = readOptionalStringField(entry, 'move_path');
      const diffField = readOptionalStringField(entry, 'unified_diff');
      if (extraKeys.length > 0 || !moveField.ok || !diffField.ok) complete = false;
      const diff = diffField.value && diffField.value.length > 0 ? diffField.value : undefined;
      const line = formatNormalizedFileChange('update', path, moveField.value, diff);
      lines.push(
        extraKeys.length > 0 ? `${line}\n（含未识别字段：${extraKeys.join(', ')}）` : line,
      );
    } else {
      complete = false;
      lines.push(`未知变更操作(${entry.type})：${path}`);
    }
  }

  return { lines, hasChanges: lines.length > 0, complete };
}
