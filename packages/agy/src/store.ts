import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { LRUCache } from 'lru-cache';
import {
  PierError,
  type FileChange,
  type HistoryObservation,
  type HistoryObservationRequest,
  type HistoryRequest,
  type Message,
  type NativeHistoryPage,
  type NativeSession,
  type NativeToolBody,
  type ObservedTurn,
  type Presentation,
  type StepStatus,
  type ToolBody,
  type ToolBodyRef,
  type TranscriptPage,
  type TurnSummary,
} from '@ai-pier/core';
import { readRegularFile } from './local-file.ts';
import type { AcpSessionUpdate } from './protocol.ts';

export interface StoredSession extends NativeSession {
  nativeStatus?: string;
  notFullyIdle?: boolean;
}

export interface StoredToolBody {
  turnId: string;
  itemId: string;
  revision: string;
  body: ToolBody;
}

export interface StoredImage {
  key: string;
  name: string;
  mediaType: string;
  path?: string;
  base64?: string;
}

export interface TurnRange extends ObservedTurn {
  start: number;
  end: number;
  status: TurnSummary['status'];
  startedAt?: string;
  completedAt?: string;
  previousRevision: string;
}

export interface TranscriptSnapshot {
  revision: string;
  bytes: number;
  messages: Message[];
  ranges: TurnRange[];
  toolBodies: Map<string, StoredToolBody>;
  images: Map<string, StoredImage>;
  lastReplyModel?: string;
  firstStepIndex?: number;
}

const maxImageBytes = 24 * 1024 * 1024;
const imageMediaTypes: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

const snapshots = new LRUCache<string, TranscriptSnapshot>({
  max: 32,
  maxSize: 32 * 1024 * 1024,
  sizeCalculation: (snapshot) => Math.max(1024, snapshot.bytes),
});

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export type PlanStepStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

export function normalizePlanStatus(raw: unknown): PlanStepStatus {
  const token =
    typeof raw === 'string'
      ? raw
          .trim()
          .replace(/([a-z])([A-Z])/g, '$1_$2')
          .toLowerCase()
          .replace(/[\s-]+/g, '_')
      : '';
  switch (token) {
    case 'in_progress':
    case 'inprogress':
    case 'running':
    case 'active':
    case 'working':
      return 'in_progress';
    case 'completed':
    case 'complete':
    case 'done':
    case 'finished':
    case 'success':
      return 'completed';
    case 'skipped':
    case 'skip':
      return 'skipped';
    case 'failed':
    case 'fail':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
    case 'aborted':
      return 'cancelled';
    case 'pending':
    case 'todo':
    case 'not_started':
    case 'queued':
    default:
      return 'pending';
  }
}

export function isUpdateStepsName(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  return (
    trimmed === 'update_steps' ||
    trimmed.endsWith('.update_steps') ||
    trimmed.endsWith(':update_steps')
  );
}

export function parsePlanSteps(rawSteps: unknown): PlanStep[] {
  if (!Array.isArray(rawSteps)) return [];
  return rawSteps.flatMap((entry) => {
    const item = asObject(entry);
    const text = (str(item.title) || str(item.text) || str(item.content) || str(item.step)).trim();
    if (!text) return [];
    return [{ text, status: normalizePlanStatus(item.status) }];
  });
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function bodyRevision(payload: string) {
  return createHash('sha256').update(payload).digest('hex');
}

function publicValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicValue);
  if (!value || typeof value !== 'object') {
    return typeof value === 'string' && /^data:[^,]*;base64,/i.test(value) ? '[内嵌媒体]' : value;
  }
  const record = asObject(value);
  const safe: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(record)) {
    if (['encrypted_content', 'encryptedContent', 'signature', '_meta'].includes(key)) continue;
    if (
      (key === 'data' || key === 'base64') &&
      ['image', 'audio', 'document', 'base64'].includes(str(record.type))
    ) {
      continue;
    }
    Object.defineProperty(safe, key, { value: publicValue(field), enumerable: true });
  }
  return safe;
}

export function normalizeTimestamp(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return new Date(0).toISOString();
  const trimmed = raw.trim();
  // SQLite stores Go timestamps like "2026-12-14 03:51:42.082518586+00:00".
  const normalized = trimmed
    .replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T')
    .replace(/(\.\d{3})\d+/, '$1')
    .replace(/\+00:00$/, 'Z');
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed) || parsed <= 0) return new Date(0).toISOString();
  return new Date(parsed).toISOString();
}

export function parseWorkspaceCwd(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return '';
    for (const item of parsed) {
      if (typeof item !== 'string' || !item.trim()) continue;
      if (item.startsWith('file://')) {
        try {
          return fileURLToPath(item);
        } catch {
          continue;
        }
      }
      if (isAbsolute(item)) return item;
    }
  } catch {
    if (raw.startsWith('file://')) {
      try {
        return fileURLToPath(raw);
      } catch {
        return '';
      }
    }
  }
  return '';
}

async function readAnnotationTitle(profile: string, nativeId: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(profile, 'annotations', nativeId + '.pbtxt'), 'utf8');
    const match = /^\s*title\s*:\s*"((?:\\.|[^"\\])*)"/m.exec(raw);
    if (!match) return undefined;
    try {
      return JSON.parse('"' + match[1] + '"') as string;
    } catch {
      return match[1];
    }
  } catch {
    return undefined;
  }
}

interface SummaryRow {
  conversation_id: string;
  title: string;
  preview: string;
  last_modified_time: string;
  workspace_uris: string;
  status: string;
  not_fully_idle: number;
}

function hasAppDataDirColumn(db: DatabaseSync): boolean {
  const columns = db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{
    name?: string;
  }>;
  return columns.some((col) => col.name === 'app_data_dir');
}

export async function listStoredSessions(profile: string): Promise<StoredSession[] | undefined> {
  const dbPath = join(profile, 'conversation_summaries.db');
  try {
    const info = await stat(dbPath);
    if (!info.isFile()) return undefined;
  } catch {
    return undefined;
  }

  let rows: SummaryRow[];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    if (hasAppDataDirColumn(db)) {
      rows = db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0
             AND (app_data_dir = '' OR app_data_dir IS NULL OR app_data_dir = ?)
           ORDER BY last_modified_time DESC`,
        )
        .all(basename(profile)) as unknown as SummaryRow[];
    } else {
      rows = db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0
           ORDER BY last_modified_time DESC`,
        )
        .all() as unknown as SummaryRow[];
    }
  } catch {
    return undefined;
  } finally {
    db?.close();
  }

  return Promise.all(
    rows.map(async (row) => {
      const annotated = await readAnnotationTitle(profile, row.conversation_id);
      return {
        nativeId: row.conversation_id,
        title: (annotated || row.title || row.preview || '').trim(),
        cwd: parseWorkspaceCwd(row.workspace_uris),
        updatedAt: normalizeTimestamp(row.last_modified_time),
        nativeStatus: row.status || undefined,
        notFullyIdle: Boolean(row.not_fully_idle),
      };
    }),
  );
}

export async function lookupStoredSession(
  profile: string,
  nativeId: string,
): Promise<StoredSession | undefined> {
  const dbPath = join(profile, 'conversation_summaries.db');
  try {
    const info = await stat(dbPath);
    if (!info.isFile()) return undefined;
  } catch {
    return undefined;
  }

  let row: SummaryRow | undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    if (hasAppDataDirColumn(db)) {
      row = db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE conversation_id = ?
             AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0
             AND (app_data_dir = '' OR app_data_dir IS NULL OR app_data_dir = ?)`,
        )
        .get(nativeId, basename(profile)) as unknown as SummaryRow | undefined;
    } else {
      row = db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, status, not_fully_idle
           FROM conversation_summaries
           WHERE conversation_id = ?
             AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
             AND COALESCE(killed, 0) = 0`,
        )
        .get(nativeId) as unknown as SummaryRow | undefined;
    }
  } catch {
    return undefined;
  } finally {
    db?.close();
  }

  if (!row) return undefined;
  const annotated = await readAnnotationTitle(profile, row.conversation_id);
  return {
    nativeId: row.conversation_id,
    title: (annotated || row.title || row.preview || '').trim(),
    cwd: parseWorkspaceCwd(row.workspace_uris),
    updatedAt: normalizeTimestamp(row.last_modified_time),
    nativeStatus: row.status || undefined,
    notFullyIdle: Boolean(row.not_fully_idle),
  };
}

export const pierAttachmentHeader =
  '[Attached images — please call read_file on each path to inspect them:]';

export function formatPromptWithImagePaths(text: string, imagePaths: readonly string[]): string {
  if (!imagePaths.length) return text;
  const trimmed = text.trim();
  const list = imagePaths.map((p) => `- ${p}`).join('\n');
  const block = `${pierAttachmentHeader}\n${list}`;
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

export function extractUserInput(rawContent: string): { text: string; uploadedImages: string[] } {
  let text = rawContent;
  const requestMatch = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/.exec(rawContent);
  if (requestMatch) {
    text = requestMatch[1].trim();
  } else {
    text = rawContent
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
      .trim();
  }

  const uploadedImages: string[] = [];
  const metaMatch = /<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/.exec(rawContent);
  if (metaMatch) {
    const uploadSection = /The user has uploaded \d+ image\(s\):([\s\S]*?)(?:\n\n|$)/.exec(
      metaMatch[1],
    );
    if (uploadSection) {
      for (const line of uploadSection[1].split(/\r?\n/)) {
        const entry = /^-\s+(.+)$/.exec(line.trim());
        if (entry && isAbsolute(entry[1])) uploadedImages.push(normalize(entry[1]));
      }
    }
  }

  const headerIdx = text.indexOf(pierAttachmentHeader);
  if (headerIdx >= 0) {
    const before = text.slice(0, headerIdx).trimEnd();
    const afterBlock = text.slice(headerIdx + pierAttachmentHeader.length);
    const trailing: string[] = [];
    let parsingPaths = true;
    for (const rawLine of afterBlock.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (parsingPaths && !line) continue;
      if (parsingPaths) {
        const entry = /^-\s+(.+)$/.exec(line);
        if (entry && isAbsolute(entry[1])) {
          const normalized = normalize(entry[1]);
          if (!uploadedImages.includes(normalized)) uploadedImages.push(normalized);
          continue;
        }
        parsingPaths = false;
      }
      trailing.push(rawLine);
    }
    text = [before, trailing.join('\n').trim()].filter(Boolean).join('\n\n').trim();
  }

  return { text, uploadedImages };
}

function cleanGenericOutput(raw: string): string {
  return raw.replace(/^Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?/, '').trimEnd();
}

function parseExitCode(raw: string, explicit?: number): number | undefined {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) return explicit;
  const match = /^Command exited with code (-?\d+)\./m.exec(raw);
  return match ? Number.parseInt(match[1], 10) : undefined;
}

function stepStatusFromTranscript(
  status: string | undefined,
  exitCode?: number,
  output?: string,
): StepStatus {
  const upper = (status ?? '').toUpperCase();
  if (upper === 'RUNNING' || upper === 'IN_PROGRESS' || upper === 'PENDING') return 'running';
  if (upper === 'CANCELLED' || upper === 'CANCELED' || upper === 'INTERRUPTED')
    return 'interrupted';
  if (upper === 'ERROR' || upper === 'FAILED') return 'failed';
  if (exitCode !== undefined && exitCode !== 0) return 'failed';
  if (output && /^Encountered error\b/i.test(output.trim())) return 'failed';
  if (upper === 'DONE' || upper === 'COMPLETED' || upper === 'SUCCESS') return 'completed';
  return 'unknown';
}

function fileChangesFromTool(
  name: string,
  args: Record<string, unknown>,
): FileChange[] | undefined {
  const path = str(args.Path) || str(args.TargetFile) || str(args.path);
  if (!path) return undefined;
  if (name === 'write_file' || name === 'write_to_file') {
    const after = str(args.Content) || str(args.CodeContent);
    return [{ path, kind: 'update', ...(after && { after }) }];
  }
  if (name === 'edit_file' || name === 'replace_file_content') {
    const before = str(args.Target) || str(args.TargetContent);
    const after = str(args.Replacement) || str(args.ReplacementContent);
    if (Array.isArray(args.Edits) && args.Edits.length > 0) {
      return args.Edits.map((entry) => {
        const edit = asObject(entry);
        return {
          path,
          kind: 'update',
          ...(str(edit.Target) && { before: str(edit.Target) }),
          ...(typeof edit.Replacement === 'string' && { after: edit.Replacement }),
        };
      });
    }
    return [{ path, kind: 'update', ...(before && { before }), ...(after && { after }) }];
  }
  if (name === 'multi_replace_file_content' && Array.isArray(args.ReplacementChunks)) {
    return args.ReplacementChunks.map((entry) => {
      const chunk = asObject(entry);
      return {
        path,
        kind: 'update',
        ...(str(chunk.TargetContent) && { before: str(chunk.TargetContent) }),
        ...(typeof chunk.ReplacementContent === 'string' && { after: chunk.ReplacementContent }),
      };
    });
  }
  return undefined;
}

function buildToolPresentation(
  name: string,
  callId: string,
  args: Record<string, unknown>,
  output: unknown,
  status: StepStatus,
  exitCode?: number,
  explicitTitle?: string,
  explicitKind?: string,
  explicitChanges?: FileChange[],
): { presentation: Extract<Presentation, { kind: 'tool' }>; body: ToolBody } {
  const commandText = str(args.CommandLine) || str(args.command);
  const commandTitle =
    str(args.toolSummary) || (explicitTitle && explicitTitle !== commandText ? explicitTitle : '');
  const readPath = str(args.Path) || str(args.AbsolutePath) || str(args.path);
  const isCommand = explicitKind === 'execute' || name === 'run_command' || !!commandText;
  const isRead =
    !isCommand &&
    (explicitKind === 'read' || name === 'read_file' || name === 'view_file') &&
    !!readPath;
  const changes = explicitChanges?.length ? explicitChanges : fileChangesFromTool(name, args);

  const safeInput = Object.keys(args).length > 0 ? publicValue(args) : undefined;
  const safeOutput = output !== undefined && output !== '' ? publicValue(output) : undefined;
  const command =
    isCommand && commandText
      ? { text: commandText, ...(commandTitle && { title: commandTitle }) }
      : undefined;
  const body: ToolBody = {
    ...(command && { command }),
    ...(safeInput !== undefined && { input: safeInput }),
    ...(safeOutput !== undefined && { output: safeOutput }),
    ...(changes && { changes }),
  };

  const presentation: Extract<Presentation, { kind: 'tool' }> = {
    kind: 'tool',
    name,
    callId,
    status,
    ...(isCommand && { actionKind: 'command' as const }),
    ...(isRead && { actionKind: 'read' as const, readPath }),
    ...(command && { command }),
    ...(exitCode !== undefined && { exitCode }),
    ...(safeInput !== undefined && { input: safeInput }),
    ...(safeOutput !== undefined && { output: safeOutput }),
    ...(changes && { changes }),
  };

  return { presentation, body };
}

interface RawTranscriptRow {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  content?: string;
  thinking?: string;
  exit_code?: number;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
}

function buildTurnRanges(
  messages: readonly Message[],
  turnMeta: ReadonlyMap<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
  >,
): TurnRange[] {
  const ranges: TurnRange[] = [];
  const prefix = createHash('sha256');
  let start = 0;
  while (start < messages.length) {
    const first = messages[start];
    const id = first.turnId ?? `prefix:${first.id}`;
    const meta = turnMeta.get(id);
    const status = meta?.status ?? 'completed';
    const hash = createHash('sha256').update(JSON.stringify([id, status]) + '\n');
    let end = start;
    do {
      hash.update(JSON.stringify(messages[end]) + '\n');
      end++;
    } while (
      end < messages.length &&
      (messages[end].turnId ?? `prefix:${messages[end].id}`) === id
    );
    const revision = hash.digest('base64url');
    ranges.push({
      id,
      start,
      end,
      status,
      ...(meta?.startedAt && { startedAt: meta.startedAt }),
      ...(meta?.completedAt && { completedAt: meta.completedAt }),
      revision,
      previousRevision: prefix.copy().digest('base64url'),
    });
    prefix.update(revision);
    start = end;
  }
  return ranges;
}

export function buildSnapshotFromRows(
  nativeId: string,
  rows: readonly RawTranscriptRow[],
  revision: string,
  bytes: number,
): TranscriptSnapshot {
  const messages: Message[] = [];
  const toolBodies = new Map<string, StoredToolBody>();
  const images = new Map<string, StoredImage>();
  const turnMeta = new Map<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
  >();
  let currentTurnId = 'turn-0';
  let lastReplyModel: string | undefined;
  let firstStepIndex: number | undefined;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (firstStepIndex === undefined && typeof row.step_index === 'number') {
      firstStepIndex = row.step_index;
    }
    const stepIndex = typeof row.step_index === 'number' ? row.step_index : i;
    const at = row.created_at ? normalizeTimestamp(row.created_at) : undefined;
    const type = str(row.type);
    const source = str(row.source);

    if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
      currentTurnId = `turn-${stepIndex}`;
      turnMeta.set(currentTurnId, { status: 'completed', ...(at && { startedAt: at }) });
      const { text, uploadedImages } = extractUserInput(str(row.content));
      const sourceMessageId = `step-${stepIndex}`;
      if (text || uploadedImages.length === 0) {
        messages.push({
          id: `${currentTurnId}/step-${stepIndex}`,
          turnId: currentTurnId,
          sourceMessageId,
          nativeType: 'userMessage',
          role: 'user',
          text,
          ...(at && { at }),
        });
      }
      uploadedImages.forEach((imgPath, imgIndex) => {
        const name = basename(imgPath) || '图片';
        const mediaType = imageMediaTypes[extname(imgPath).toLowerCase()] ?? 'image/png';
        const key = createHash('sha256')
          .update(JSON.stringify([nativeId, currentTurnId, 'input', imgPath]))
          .digest('hex');
        images.set(key, { key, name, mediaType, path: imgPath });
        messages.push({
          id: `${currentTurnId}/step-${stepIndex}/image-${imgIndex}`,
          turnId: currentTurnId,
          sourceMessageId,
          nativeType: 'userImage',
          role: 'user',
          text: name,
          ...(at && { at }),
          presentation: {
            kind: 'attachment',
            mediaType,
            name,
            imageKey: key,
            imageSource: 'input',
          },
        });
      });
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (typeof row.model === 'string' && row.model) lastReplyModel = row.model;
      const meta = turnMeta.get(currentTurnId);
      if (meta && at) meta.completedAt = at;
      if (meta) {
        const st = str(row.status).toUpperCase();
        if (st === 'RUNNING') meta.status = 'running';
        else if (st === 'ERROR' || st === 'FAILED') meta.status = 'failed';
        else if (st === 'CANCELLED' || st === 'CANCELED') meta.status = 'interrupted';
      }

      if (typeof row.thinking === 'string' && row.thinking.trim()) {
        messages.push({
          id: `${currentTurnId}/step-${stepIndex}/reasoning`,
          turnId: currentTurnId,
          nativeType: 'thinking',
          role: 'assistant',
          text: row.thinking,
          ...(at && { at }),
          presentation: { kind: 'reasoning' },
        });
      }

      const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      if (calls.length > 0) {
        // Gather immediately following GENERIC tool outputs corresponding to this planner step.
        const genericOutputs: RawTranscriptRow[] = [];
        let cursor = i + 1;
        while (cursor < rows.length && str(rows[cursor].type) === 'GENERIC') {
          genericOutputs.push(rows[cursor]);
          cursor++;
        }
        i = cursor - 1;

        for (let k = 0; k < calls.length; k++) {
          const call = calls[k];
          const name = str(call.name) || 'tool';
          const args = asObject(call.args);
          const resultRow = genericOutputs[k];
          const rawOutput = resultRow ? str(resultRow.content) : '';
          const cleaned = rawOutput ? cleanGenericOutput(rawOutput) : '';
          const exitCode = resultRow ? parseExitCode(cleaned, resultRow.exit_code) : undefined;
          const status = resultRow
            ? stepStatusFromTranscript(resultRow.status, exitCode, cleaned)
            : stepStatusFromTranscript(row.status);
          const itemId = `step-${stepIndex}-tool-${k}`;
          const resultAt = resultRow?.created_at ? normalizeTimestamp(resultRow.created_at) : at;
          if (meta && resultAt) meta.completedAt = resultAt;
          if (meta && status === 'running') meta.status = 'running';
          if (isUpdateStepsName(name) && status !== 'failed' && status !== 'interrupted') {
            const steps = parsePlanSteps(args.steps);
            if (steps.length > 0) {
              messages.push({
                id: `${currentTurnId}/${itemId}`,
                turnId: currentTurnId,
                nativeType: 'plan',
                role: 'assistant',
                text: '',
                ...(at && { at }),
                ...(resultAt && { completedAt: resultAt }),
                presentation: { kind: 'plan', steps },
              });
              continue;
            }
          }
          const { presentation, body } = buildToolPresentation(
            name,
            itemId,
            args,
            cleaned || undefined,
            status,
            exitCode,
          );
          const rev = bodyRevision(JSON.stringify(body));
          toolBodies.set(`${currentTurnId}/${itemId}`, {
            turnId: currentTurnId,
            itemId,
            revision: rev,
            body,
          });
          messages.push({
            id: `${currentTurnId}/${itemId}`,
            turnId: currentTurnId,
            nativeType: 'toolCall',
            role: 'tool',
            text: presentation.command?.title || name,
            ...(at && { at }),
            ...(resultAt && { completedAt: resultAt }),
            presentation,
          });
        }
      }

      if (typeof row.content === 'string' && row.content.length > 0) {
        messages.push({
          id: `${currentTurnId}/step-${stepIndex}`,
          turnId: currentTurnId,
          sourceMessageId: `step-${stepIndex}`,
          nativeType: 'agentMessage',
          phase: calls.length > 0 ? 'commentary' : 'final_answer',
          role: 'assistant',
          text: row.content,
          ...(at && { at }),
        });
      }
      continue;
    }

    // Standalone GENERIC steps not paired with a PLANNER_RESPONSE (rare edge case).
    if (type === 'GENERIC' && typeof row.content === 'string' && row.content.trim()) {
      const cleaned = cleanGenericOutput(row.content);
      if (cleaned) {
        messages.push({
          id: `${currentTurnId}/step-${stepIndex}`,
          turnId: currentTurnId,
          nativeType: 'generic',
          role: 'system',
          text: cleaned,
          ...(at && { at }),
          presentation: { kind: 'notice', title: '工具输出', detail: cleaned },
        });
      }
    }
  }

  return {
    revision,
    bytes,
    messages,
    ranges: buildTurnRanges(messages, turnMeta),
    toolBodies,
    images,
    lastReplyModel,
    ...(firstStepIndex !== undefined && { firstStepIndex }),
  };
}

export function buildSnapshotFromAcpUpdates(
  nativeId: string,
  updates: readonly AcpSessionUpdate[],
): TranscriptSnapshot {
  const messages: Message[] = [];
  const toolBodies = new Map<string, StoredToolBody>();
  const images = new Map<string, StoredImage>();
  const turnMeta = new Map<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
  >();
  let turnIndex = 0;
  let currentTurnId = 'turn-0';
  let currentUserMsg: Message | undefined;
  let currentAssistantMsg: Message | undefined;
  let currentThoughtMsg: Message | undefined;
  const toolIndexById = new Map<
    string,
    {
      msgIndex: number;
      turnId: string;
      itemId: string;
      args: Record<string, unknown>;
      name: string;
      title: string;
      kind: string;
      status: StepStatus;
      output?: unknown;
      changes?: FileChange[];
    }
  >();

  const flushTextBuffers = () => {
    currentUserMsg = undefined;
    currentAssistantMsg = undefined;
    currentThoughtMsg = undefined;
  };

  for (let i = 0; i < updates.length; i++) {
    const update = updates[i];
    const kind = update.sessionUpdate;
    if (kind === 'user_message_chunk') {
      currentAssistantMsg = undefined;
      currentThoughtMsg = undefined;
      const content = asObject(update.content);
      const chunkText = content.type === 'text' ? str(content.text) : '';
      if (!currentUserMsg) {
        currentTurnId = `turn-${turnIndex++}`;
        turnMeta.set(currentTurnId, { status: 'completed' });
        currentUserMsg = {
          id: `${currentTurnId}/user`,
          turnId: currentTurnId,
          sourceMessageId: `${currentTurnId}-user`,
          nativeType: 'userMessage',
          role: 'user',
          text: chunkText,
        };
        messages.push(currentUserMsg);
      } else {
        currentUserMsg.text += chunkText;
      }
      if (
        content.type === 'image' &&
        typeof content.data === 'string' &&
        typeof content.mimeType === 'string'
      ) {
        const key = createHash('sha256')
          .update(JSON.stringify([nativeId, currentTurnId, 'input-b64', i]))
          .digest('hex');
        images.set(key, {
          key,
          name: '图片',
          mediaType: content.mimeType,
          base64: content.data,
        });
        messages.push({
          id: `${currentTurnId}/image-${i}`,
          turnId: currentTurnId,
          sourceMessageId: currentUserMsg.sourceMessageId,
          nativeType: 'userImage',
          role: 'user',
          text: '图片',
          presentation: {
            kind: 'attachment',
            mediaType: content.mimeType,
            name: '图片',
            imageKey: key,
            imageSource: 'input',
          },
        });
      }
      continue;
    }

    if (kind === 'agent_thought_chunk') {
      currentUserMsg = undefined;
      currentAssistantMsg = undefined;
      const content = asObject(update.content);
      const text = content.type === 'text' ? str(content.text) : '';
      const messageId = str(update.messageId) || `thought-${i}`;
      if (!currentThoughtMsg || currentThoughtMsg.sourceMessageId !== messageId) {
        currentThoughtMsg = {
          id: `${currentTurnId}/${messageId}/reasoning`,
          turnId: currentTurnId,
          sourceMessageId: messageId,
          nativeType: 'thinking',
          role: 'assistant',
          text,
          presentation: { kind: 'reasoning' },
        };
        messages.push(currentThoughtMsg);
      } else {
        currentThoughtMsg.text += text;
      }
      continue;
    }

    if (kind === 'agent_message_chunk') {
      currentUserMsg = undefined;
      currentThoughtMsg = undefined;
      const content = asObject(update.content);
      const text = content.type === 'text' ? str(content.text) : '';
      const messageId = str(update.messageId) || `msg-${i}`;
      const explicitPhase =
        update.phase === 'commentary' || update.phase === 'final_answer' ? update.phase : undefined;
      if (!currentAssistantMsg || currentAssistantMsg.sourceMessageId !== messageId) {
        currentAssistantMsg = {
          id: `${currentTurnId}/${messageId}`,
          turnId: currentTurnId,
          sourceMessageId: messageId,
          nativeType: 'agentMessage',
          ...(explicitPhase && { phase: explicitPhase }),
          role: 'assistant',
          text,
        };
        messages.push(currentAssistantMsg);
      } else {
        currentAssistantMsg.text += text;
        if (explicitPhase && !currentAssistantMsg.phase) {
          currentAssistantMsg.phase = explicitPhase;
        }
      }
      continue;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      flushTextBuffers();
      const toolCallId = str(update.toolCallId) || `call-${i}`;
      const existing = toolIndexById.get(toolCallId);
      const turnId = existing?.turnId ?? currentTurnId;
      const name = str(update.name) || existing?.name || 'tool';
      const title = str(update.title) || existing?.title || name;
      const toolKind = str(update.kind) || existing?.kind || '';
      const args = Object.keys(asObject(update.rawInput ?? update.args)).length
        ? asObject(update.rawInput ?? update.args)
        : (existing?.args ?? {});
      const rawOut = update.rawOutput !== undefined ? update.rawOutput : existing?.output;
      const outputText =
        typeof rawOut === 'string'
          ? rawOut
          : rawOut && typeof rawOut === 'object' && typeof asObject(rawOut).output === 'string'
            ? str(asObject(rawOut).output)
            : rawOut;
      const diffChanges = Array.isArray(update.content)
        ? update.content.flatMap((block): FileChange[] => {
            const b = asObject(block);
            if (b.type === 'diff' && typeof b.path === 'string') {
              return [
                {
                  path: b.path,
                  kind: 'update',
                  ...(typeof b.oldText === 'string' && { before: b.oldText }),
                  ...(typeof b.newText === 'string' && { after: b.newText }),
                },
              ];
            }
            return [];
          })
        : existing?.changes;

      const rawStatus = str(update.status).toLowerCase();
      const errorOutput =
        typeof outputText === 'string' && /^Encountered error\b/i.test(outputText.trim());
      const status: StepStatus =
        rawStatus === 'failed' || rawStatus === 'error' || errorOutput
          ? 'failed'
          : rawStatus === 'completed'
            ? 'completed'
            : rawStatus === 'in_progress' || rawStatus === 'pending'
              ? 'running'
              : rawStatus === 'cancelled' || rawStatus === 'canceled'
                ? 'interrupted'
                : rawStatus === '' && existing
                  ? existing.status
                  : 'unknown';
      const exitCode = typeof outputText === 'string' ? parseExitCode(outputText) : undefined;
      const itemId = existing?.itemId ?? toolCallId;
      const planSteps =
        (isUpdateStepsName(name) || isUpdateStepsName(title)) &&
        status !== 'failed' &&
        status !== 'interrupted'
          ? parsePlanSteps(args.steps)
          : [];
      let msg: Message;
      if (planSteps.length > 0) {
        toolBodies.delete(`${turnId}/${itemId}`);
        msg = {
          id: `${turnId}/${itemId}`,
          turnId,
          nativeType: 'plan',
          role: 'assistant',
          text: '',
          presentation: { kind: 'plan', steps: planSteps },
        };
      } else {
        const { presentation, body } = buildToolPresentation(
          name,
          itemId,
          args,
          outputText,
          status,
          exitCode,
          title,
          toolKind,
          diffChanges,
        );
        const rev = bodyRevision(JSON.stringify(body));
        toolBodies.set(`${turnId}/${itemId}`, {
          turnId,
          itemId,
          revision: rev,
          body,
        });
        msg = {
          id: `${turnId}/${itemId}`,
          turnId,
          nativeType: 'toolCall',
          role: 'tool',
          text: title || name,
          presentation,
        };
      }
      if (existing) {
        messages[existing.msgIndex] = msg;
        existing.name = name;
        existing.title = title;
        existing.kind = toolKind;
        existing.status = status;
        existing.args = args;
        existing.output = rawOut;
        existing.changes = diffChanges;
      } else {
        toolIndexById.set(toolCallId, {
          msgIndex: messages.length,
          turnId,
          itemId,
          args,
          name,
          title,
          kind: toolKind,
          status,
          output: rawOut,
          changes: diffChanges,
        });
        messages.push(msg);
      }
      continue;
    }

    if (kind === 'plan' && Array.isArray(update.entries)) {
      flushTextBuffers();
      const steps = parsePlanSteps(update.entries);
      if (steps.length) {
        messages.push({
          id: `${currentTurnId}/plan-${i}`,
          turnId: currentTurnId,
          nativeType: 'plan',
          role: 'assistant',
          text: '',
          presentation: { kind: 'plan', steps },
        });
      }
    }
  }

  // In ACP replay, agent_message_chunk does not declare phase. Align with PLANNER_RESPONSE:
  // assistant text preceding any tool call in the same turn is commentary; closing text with
  // no subsequent tool call in that turn is final_answer.
  const lastToolIndexByTurn = new Map<string, number>();
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (msg.turnId && (msg.presentation?.kind === 'tool' || msg.presentation?.kind === 'plan')) {
      lastToolIndexByTurn.set(msg.turnId, idx);
    }
  }
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (msg.role !== 'assistant' || msg.nativeType !== 'agentMessage' || msg.presentation) {
      continue;
    }
    if (msg.phase === 'commentary') continue;
    const lastToolIndex = msg.turnId ? lastToolIndexByTurn.get(msg.turnId) : undefined;
    msg.phase = lastToolIndex !== undefined && idx < lastToolIndex ? 'commentary' : 'final_answer';
  }

  const serialized = JSON.stringify(messages);
  return {
    revision: createHash('sha256').update(serialized).digest('base64url'),
    bytes: Buffer.byteLength(serialized),
    messages,
    ranges: buildTurnRanges(messages, turnMeta),
    toolBodies,
    images,
  };
}

export async function readTranscriptSnapshot(
  profile: string,
  nativeId: string,
): Promise<TranscriptSnapshot | undefined> {
  const filePath = join(
    profile,
    'brain',
    nativeId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  let info;
  try {
    info = await stat(filePath, { bigint: true });
    if (!info.isFile() || info.size === 0n) return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
  const revision = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  const cached = snapshots.get(filePath);
  if (cached?.revision === revision) return cached;

  const rows: RawTranscriptRow[] = [];
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let partial = false;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (partial) {
        throw new PierError('source_unavailable', 'Agy CLI 会话历史包含无法解析的记录。', 502);
      }
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rows.push(parsed as RawTranscriptRow);
        }
      } catch {
        // The owner may still be flushing the final line.
        partial = true;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }

  const snapshot = buildSnapshotFromRows(nativeId, rows, revision, Number(info.size));
  const current = await stat(filePath, { bigint: true }).catch(() => undefined);
  if (
    current &&
    `${current.dev}:${current.ino}:${current.size}:${current.mtimeNs}:${current.ctimeNs}` ===
      revision
  ) {
    snapshots.set(filePath, snapshot);
  }
  return snapshot;
}

export function applyToolBodyMode(
  messages: readonly Message[],
  toolBodies: ReadonlyMap<string, StoredToolBody>,
  mode?: 'on-demand',
): Message[] {
  if (mode !== 'on-demand') return [...messages];
  return messages.map((message) => {
    if (message.presentation?.kind !== 'tool' || !message.turnId || !message.presentation.callId) {
      return message;
    }
    const stored = toolBodies.get(`${message.turnId}/${message.presentation.callId}`);
    if (!stored || Object.keys(stored.body).length === 0) return message;
    const { input: _input, output: _output, changes: _changes, ...compact } = message.presentation;
    return {
      ...message,
      presentation: {
        ...compact,
        bodyRef: {
          turnId: stored.turnId,
          itemId: stored.itemId,
          revision: stored.revision,
        },
      },
    };
  });
}

function summarizeRanges(ranges: readonly TurnRange[]): TurnSummary[] {
  return ranges.map((range) => ({
    id: range.id,
    status: range.status,
    previousRevision: range.previousRevision,
    ...(range.startedAt && { startedAt: range.startedAt }),
    ...(range.completedAt && { completedAt: range.completedAt }),
  }));
}

export function paginateSnapshot(
  nativeId: string,
  snapshot: TranscriptSnapshot,
  count: number,
  before?: string,
  toolBodies?: 'on-demand',
): TranscriptPage {
  const { ranges } = snapshot;
  const cursor = (turn: TurnRange) =>
    `${nativeId}.${encodeURIComponent(turn.id)}.${turn.previousRevision}`;
  if (before !== undefined && !before.startsWith(nativeId + '.')) {
    throw new PierError('invalid_request', '历史游标不属于这段会话。', 400);
  }
  const end =
    before === undefined ? ranges.length : ranges.findIndex((turn) => cursor(turn) === before);
  if (end < 0) {
    throw new PierError('history_changed', '原生会话历史已变化，请刷新会话。', 409);
  }
  const start = Math.max(0, end - count);
  const selected = ranges.slice(start, end);
  const windowMessages = selected.flatMap(({ start: s, end: e, id }) =>
    snapshot.messages.slice(s, e).map((msg) => (msg.turnId ? msg : { ...msg, turnId: id })),
  );
  return {
    messages: applyToolBodyMode(windowMessages, snapshot.toolBodies, toolBodies),
    turns: summarizeRanges(selected),
    history: start > 0 ? { before: cursor(ranges[start]) } : {},
  };
}

export function observeSnapshot(
  snapshot: TranscriptSnapshot,
  request: HistoryObservationRequest,
): { messages: Message[]; turns: TurnSummary[]; observation: HistoryObservation } {
  const { ranges } = snapshot;
  const inventory: ObservedTurn[] = ranges.map(({ id, revision }) => ({ id, revision }));
  const checkpoint = request.checkpoint ?? [];
  const reshaped = inventory.some(
    ({ id }, index) => checkpoint[index] && checkpoint[index].id !== id,
  );
  let selected: TurnRange[];
  if (request.rewritten || reshaped) {
    selected = [...ranges];
  } else {
    const dirty = new Set(request.changedTurns);
    selected = ranges.filter(
      (range, index) =>
        checkpoint[index]?.revision !== range.revision ||
        index === ranges.length - 1 ||
        range.status === 'running' ||
        dirty.has(range.id),
    );
  }
  const messages = selected.flatMap(({ start, end, id }) =>
    snapshot.messages.slice(start, end).map((msg) => (msg.turnId ? msg : { ...msg, turnId: id })),
  );
  return {
    messages,
    turns: summarizeRanges(ranges),
    observation: {
      turns: inventory,
      readTurns: selected.map(({ id }) => id),
    },
  };
}

export function resolveStoredToolBody(
  source: Pick<NativeSession, 'nativeId' | 'cwd'>,
  snapshot: TranscriptSnapshot,
  ref: ToolBodyRef,
): NativeToolBody {
  const entry = snapshot.toolBodies.get(`${ref.turnId}/${ref.itemId}`);
  if (!entry) {
    throw new PierError('tool_body_unavailable', '没有找到这条工具记录。', 404);
  }
  if (entry.revision !== ref.revision) {
    throw new PierError('tool_body_changed', '这条工具记录已更新，请刷新会话。', 409);
  }
  return { source, body: entry.body };
}

export async function readStoredImage(
  profile: string,
  nativeId: string,
  snapshot: TranscriptSnapshot,
  key: string,
  extraAllowedRoots: readonly string[] = [],
): Promise<Uint8Array> {
  function unavailable(): never {
    throw new PierError('image_unavailable', '该原生会话的图片已不可用。', 404);
  }
  function tooLarge(): never {
    throw new PierError('image_too_large', '原图超过预览大小限制。', 413);
  }

  const entry = snapshot.images.get(key);
  if (!entry) return unavailable();
  if (entry.base64) {
    if (entry.base64.length > Math.ceil(maxImageBytes / 3) * 4) return tooLarge();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(entry.base64)) return unavailable();
    const bytes = Buffer.from(entry.base64, 'base64');
    if (bytes.length > maxImageBytes) return tooLarge();
    return bytes;
  }
  if (!entry.path) return unavailable();

  const candidateRoots = [join(profile, 'brain', nativeId), ...extraAllowedRoots];
  const allowedRoots = (
    await Promise.all(candidateRoots.map((root) => realpath(root).catch(() => undefined)))
  ).filter((root): root is string => Boolean(root));
  if (!allowedRoots.length) return unavailable();

  return readRegularFile(entry.path, maxImageBytes, unavailable, tooLarge, (canonical) =>
    allowedRoots.some((root) => {
      const rel = relative(root, canonical);
      return !!rel && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel);
    }),
  );
}

export function slicePrefixSnapshot(
  snapshot: TranscriptSnapshot,
  turnCount: number,
): TranscriptSnapshot {
  const count = Math.max(0, Math.min(turnCount, snapshot.ranges.length));
  if (count === 0) {
    return {
      revision: 'empty-prefix',
      bytes: 0,
      messages: [],
      ranges: [],
      toolBodies: new Map(),
      images: new Map(),
    };
  }
  const messages: Message[] = [];
  const toolBodies = new Map<string, StoredToolBody>();
  const images = new Map<string, StoredImage>();
  const turnMeta = new Map<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
  >();

  for (let idx = 0; idx < count; idx++) {
    const range = snapshot.ranges[idx];
    const newTurnId = `inherited-${idx}`;
    turnMeta.set(newTurnId, {
      status: range.status,
      ...(range.startedAt && { startedAt: range.startedAt }),
      ...(range.completedAt && { completedAt: range.completedAt }),
    });
    for (const msg of snapshot.messages.slice(range.start, range.end)) {
      let presentation = msg.presentation;
      if (presentation?.kind === 'tool' && presentation.callId) {
        const stored = snapshot.toolBodies.get(`${range.id}/${presentation.callId}`);
        if (stored) {
          toolBodies.set(`${newTurnId}/${stored.itemId}`, { ...stored, turnId: newTurnId });
        }
        if (presentation.bodyRef) {
          presentation = {
            ...presentation,
            bodyRef: { ...presentation.bodyRef, turnId: newTurnId },
          };
        }
      } else if (presentation?.kind === 'attachment' && presentation.imageKey) {
        const image = snapshot.images.get(presentation.imageKey);
        if (image) images.set(image.key, image);
      }
      messages.push({
        ...msg,
        id: `inherited/${idx}/${msg.id}`,
        turnId: newTurnId,
        ...(presentation && { presentation }),
      });
    }
  }

  // In ACP replay, agent_message_chunk does not declare phase. Align with PLANNER_RESPONSE:
  // assistant text preceding any tool call in the same turn is commentary; closing text with
  // no subsequent tool call in that turn is final_answer.
  const lastToolIndexByTurn = new Map<string, number>();
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (msg.turnId && (msg.presentation?.kind === 'tool' || msg.presentation?.kind === 'plan')) {
      lastToolIndexByTurn.set(msg.turnId, idx);
    }
  }
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (msg.role !== 'assistant' || msg.nativeType !== 'agentMessage' || msg.presentation) {
      continue;
    }
    if (msg.phase === 'commentary') continue;
    const lastToolIndex = msg.turnId ? lastToolIndexByTurn.get(msg.turnId) : undefined;
    msg.phase = lastToolIndex !== undefined && idx < lastToolIndex ? 'commentary' : 'final_answer';
  }

  const serialized = JSON.stringify(messages);
  return {
    revision: createHash('sha256').update(serialized).digest('base64url'),
    bytes: Buffer.byteLength(serialized),
    messages,
    ranges: buildTurnRanges(messages, turnMeta),
    toolBodies,
    images,
    ...(snapshot.lastReplyModel && { lastReplyModel: snapshot.lastReplyModel }),
    firstStepIndex: 0,
  };
}

export function mergeSnapshots(
  prefix: TranscriptSnapshot,
  tail: TranscriptSnapshot,
): TranscriptSnapshot {
  if (prefix.ranges.length === 0) return tail;
  if (tail.ranges.length === 0) return prefix;

  const messages = [...prefix.messages, ...tail.messages];
  const toolBodies = new Map<string, StoredToolBody>([...prefix.toolBodies, ...tail.toolBodies]);
  const images = new Map<string, StoredImage>([...prefix.images, ...tail.images]);
  const turnMeta = new Map<
    string,
    { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
  >();
  for (const range of [...prefix.ranges, ...tail.ranges]) {
    turnMeta.set(range.id, {
      status: range.status,
      ...(range.startedAt && { startedAt: range.startedAt }),
      ...(range.completedAt && { completedAt: range.completedAt }),
    });
  }

  return {
    revision: `${prefix.revision}+${tail.revision}`,
    bytes: prefix.bytes + tail.bytes,
    messages,
    ranges: buildTurnRanges(messages, turnMeta),
    toolBodies,
    images,
    lastReplyModel: tail.lastReplyModel ?? prefix.lastReplyModel,
    firstStepIndex: 0,
  };
}

export function assignTurnInputSourceMessageId(
  messages: Message[],
  range: Pick<TurnRange, 'start' | 'end'>,
  sourceMessageId: string,
): void {
  const firstMsg = messages[range.start];
  if (!firstMsg || firstMsg.role !== 'user') return;
  const originalSourceId = firstMsg.sourceMessageId;
  messages[range.start] = { ...firstMsg, sourceMessageId };
  for (let idx = range.start + 1; idx < range.end; idx++) {
    const msg = messages[idx];
    if (msg.role !== 'user') break;
    if (
      originalSourceId
        ? msg.sourceMessageId !== originalSourceId
        : msg.presentation?.kind !== 'attachment'
    ) {
      break;
    }
    messages[idx] = { ...msg, sourceMessageId };
  }
}

export function buildHistoryPage(
  source: Pick<NativeSession, 'nativeId' | 'cwd'>,
  snapshot: TranscriptSnapshot,
  request: HistoryRequest,
): NativeHistoryPage {
  return {
    source,
    ...paginateSnapshot(
      source.nativeId,
      snapshot,
      request.turns,
      request.before,
      request.toolBodies,
    ),
  };
}
