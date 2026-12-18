import { PierError } from '@ai-pier/core';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

// Public migration IDs frozen at ZCode 3.14.3 (22) and 4.2.0 (27).
// app_version in the ledger is the migration release version, not the CLI product version.
export const supportedMigrationIds = [
  '0001_base_session_store',
  '0002_local_setting',
  '0003_backfill_permission_local_setting',
  '0004_session_target',
  '0005_session_target_accounting',
  '0006_input_history_attachments',
  '0007_workflow_script_runtime',
  '0008_workflow_definition_scope',
  '0009_session_title_metadata',
  '0010_usage_observability',
  '0011_session_target_summary_title',
  '0012_session_trace_id',
  '0013_session_target_active_run_accounting',
  '0014_message_part_sequence',
  '0015_message_part_sequence_backfill_and_guard',
  '0016_session_input_ledger',
  '0017_session_input_start_now_delivery',
  '0018_session_input_failed_status',
  '0019_dwf_journal',
  '0020_provider_model_selection',
  '0021_official_glm_selection',
  '0022_backfilled_session_reasoning',
  '0023_session_soft_delete_outcome',
  '0024_session_database_identity',
  '0025_session_permanent_deletion',
  '0026_dwf_run_parent_session_index',
  '0027_session_owner_project_path',
] as const;

// One compatibility boundary: public 3.14.3 core columns, plus optional 4.2.0 soft deletion.
const coreColumns = {
  session: [
    'id',
    'parent_id',
    'directory',
    'title',
    'time_created',
    'time_updated',
    'time_archived',
    'version',
  ],
  message: ['id', 'session_id', 'sequence', 'time_created', 'time_updated', 'data'],
  part: ['id', 'message_id', 'session_id', 'sequence', 'time_created', 'time_updated', 'data'],
  todo: ['session_id', 'content', 'status', 'priority', 'position', 'time_created', 'time_updated'],
  session_entry: ['id', 'session_id', 'type', 'time_created', 'time_updated', 'data'],
} as const;
export type Table = keyof typeof coreColumns;
export interface Schema {
  deleted: ReadonlySet<Table>;
  version: '3.14.3-compatible' | '4.2.0-compatible';
}

export function checkSchema(db: DatabaseSync): Schema {
  const deleted = new Set<Table>();
  for (const [table, required] of Object.entries({
    ...coreColumns,
    schema_migration: ['id', 'checksum', 'app_version', 'time_applied'],
  })) {
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all();
    const names = new Set(columns.map((row) => z.object({ name: z.string() }).parse(row).name));
    const missing = required.filter((column) => !names.has(column));
    if (missing.length) {
      throw new PierError(
        'schema_unsupported',
        `ZCode ${table} is missing core columns: ${missing.join(', ')}`,
        422,
      );
    }
    if (table !== 'schema_migration' && names.has('time_deleted')) deleted.add(table as Table);
  }
  const migrations = checkMigrationVersion(db);
  const modern = migrations.some((id) => supportedMigrationIds.indexOf(id) >= 22);
  if (modern && !deleted.has('session')) {
    throw new PierError(
      'schema_unsupported',
      'ZCode soft-delete migration facts do not match the session columns',
      422,
    );
  }
  return { deleted, version: modern || deleted.size ? '4.2.0-compatible' : '3.14.3-compatible' };
}

function checkMigrationVersion(db: DatabaseSync): (typeof supportedMigrationIds)[number][] {
  const rowSchema = z.object({
    id: z.enum(supportedMigrationIds),
    checksum: z.string().min(1),
    app_version: z.string().nullable(),
    time_applied: z.number().int().nonnegative(),
  });
  const records = db
    .prepare(
      'SELECT id, checksum, app_version, time_applied FROM schema_migration ORDER BY id LIMIT 65',
    )
    .all();
  const result = z.array(rowSchema).max(64).safeParse(records);
  if (!result.success)
    throw new PierError(
      'schema_unsupported',
      `Unsupported ZCode migration ledger: ${result.error.message}`,
      422,
    );
  const ids = result.data.map((row) => row.id);
  if (!supportedMigrationIds.slice(0, 22).every((id) => ids.includes(id))) {
    throw new PierError(
      'schema_unsupported',
      'ZCode migration ledger is older or incomplete; requires the public 0022 schema floor',
      422,
    );
  }
  // Checksums belong to the native migration owner; this read-only runtime never repairs them.
  return ids;
}

export function notDeleted(schema: Schema, table: Table, prefix = ''): string {
  return schema.deleted.has(table) ? ` AND ${prefix}time_deleted IS NULL` : '';
}

const timestamp = z.number().int().nonnegative();
export const sessionRow = z.object({
  id: z.string().min(1),
  parent_id: z.string().nullable(),
  directory: z.string(),
  title: z.string(),
  time_created: timestamp,
  time_updated: timestamp,
  time_archived: timestamp.nullable(),
  version: z.string(),
});
export const messageRow = z.object({
  id: z.string().min(1),
  session_id: z.string(),
  sequence: z.number().int().nullable(),
  time_created: timestamp,
  time_updated: timestamp,
  data: z.string(),
});
export const partRow = messageRow.extend({ message_id: z.string() });
export const todoRow = z.object({
  content: z.string(),
  status: z.string(),
  priority: z.string(),
  position: z.number().int(),
  time_created: timestamp,
  time_updated: timestamp,
});
export const entryRow = z.object({
  id: z.string(),
  session_id: z.string(),
  type: z.string(),
  time_created: timestamp,
  time_updated: timestamp,
  data: z.string(),
});
export type MessageRow = z.infer<typeof messageRow>;
export type PartRow = z.infer<typeof partRow>;
export type EntryRow = z.infer<typeof entryRow>;

export function decode<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new PierError('history_corrupt', `Invalid ZCode ${label}: ${result.error.message}`, 422);
  return result.data;
}

export function decodeJson<T>(schema: z.ZodType<T>, data: string, label: string): T {
  let input: unknown;
  try {
    input = JSON.parse(data);
  } catch (error) {
    throw new PierError(
      'history_corrupt',
      `Invalid ZCode ${label} JSON: ${error instanceof Error ? error.message : String(error)}`,
      422,
    );
  }
  return decode(schema, input, label);
}
