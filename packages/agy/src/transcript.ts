import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, normalize } from 'node:path';
import { createInterface } from 'node:readline';
import { LRUCache } from 'lru-cache';
import { PierError, type Message, type StepStatus, type TurnSummary } from '@ai-pier/core';
import {
  buildToolPresentation,
  buildTurnRanges,
  advanceFocus,
  parseProgress,
  type TurnFocus,
  normalizeTimestamp,
  parseExitCode,
  type StoredImage,
  type StoredToolBody,
  type TranscriptSnapshot,
} from '@ai-pier/adapter-acp/core';

const imageMediaTypes: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

const pendingSnapshots = new Map<string, Promise<TranscriptSnapshot>>();
const snapshots = new LRUCache<string, TranscriptSnapshot>({
  max: 32,
  maxSize: 32 * 1024 * 1024,
  sizeCalculation: (snapshot) => Math.max(1024, snapshot.bytes),
});

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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
  let focus: TurnFocus | undefined;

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
      const prevMeta = turnMeta.get(currentTurnId);
      if (prevMeta?.status === 'running') prevMeta.status = 'completed';
      currentTurnId = `turn-${stepIndex}`;
      focus = undefined;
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
        else if (st === 'DONE' || st === 'COMPLETED' || st === 'SUCCESS') meta.status = 'completed';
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

        let batchHasInterrupted = false;
        let batchHasRunning = false;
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
          if (status === 'interrupted') batchHasInterrupted = true;
          else if (status === 'running') batchHasRunning = true;
          const progress = parseProgress(name, args, status);
          if (progress?.kind === 'focus') {
            focus = advanceFocus(focus, currentTurnId, {
              text: progress.text,
              ...(at && Date.parse(at) > 0 && { since: at }),
            });
            continue;
          }
          if (progress?.kind === 'plan') {
            messages.push({
              id: `${currentTurnId}/${itemId}`,
              turnId: currentTurnId,
              nativeType: 'plan',
              role: 'assistant',
              text: '',
              ...(at && { at }),
              ...(resultAt && { completedAt: resultAt }),
              presentation: progress,
            });
            continue;
          }
          const { presentation, body } = buildToolPresentation(
            name,
            itemId,
            args,
            cleaned || undefined,
            status,
            exitCode,
          );
          const rev = createHash('sha256').update(JSON.stringify(body)).digest('hex');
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
        if (meta) {
          if (batchHasInterrupted) meta.status = 'interrupted';
          else if (batchHasRunning) meta.status = 'running';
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
    ...(focus && { focus }),
    messages,
    ranges: buildTurnRanges(messages, turnMeta),
    toolBodies,
    images,
    lastReplyModel,
    ...(firstStepIndex !== undefined && { firstStepIndex }),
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

  // A change can wake the observer and several HTTP readers together. Only
  // coalesce reads for exactly this file revision. A newer append starts its own read.
  const key = JSON.stringify([filePath, revision]);
  const pending = pendingSnapshots.get(key);
  if (pending) return pending;
  const reading = readRevision(filePath, nativeId, revision, Number(info.size)).finally(() => {
    pendingSnapshots.delete(key);
  });
  pendingSnapshots.set(key, reading);
  return reading;
}

async function readRevision(filePath: string, nativeId: string, revision: string, bytes: number) {
  const rows: RawTranscriptRow[] = [];
  const stream = createReadStream(filePath, { encoding: 'utf8', end: bytes - 1 });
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

  const snapshot = buildSnapshotFromRows(nativeId, rows, revision, bytes);
  const current = await stat(filePath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  });
  if (
    current &&
    `${current.dev}:${current.ino}:${current.size}:${current.mtimeNs}:${current.ctimeNs}` ===
      revision
  ) {
    snapshots.set(filePath, snapshot);
  }
  return snapshot;
}
