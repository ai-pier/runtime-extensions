import { createHash } from 'node:crypto';
import { basename, extname, isAbsolute, normalize } from 'node:path';
import { type Message, type StepStatus, type TurnSummary } from '@ai-pier/core';
import {
  buildToolPresentation,
  advanceFocus,
  parseProgress,
  type TurnFocus,
  normalizeTimestamp,
  parseExitCode,
  type StoredImage,
  type StoredToolBody,
  type TranscriptSnapshot,
  type TurnRange,
} from '@ai-pier/adapter-acp/core';
import { nativeErrorMessage, type NativeErrorStep } from './native-errors.ts';

const imageMediaTypes: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

/**
 * Memoization index for DTO construction keyed by stable source positions.
 * The JSONL is append-only and a row's position is stable, so unchanged rows
 * keep object identity across revisions; the daemon's digest memo then hashes
 * each stable snapshot once.
 */
export interface SnapshotReuseIndex {
  messages: Map<string, Message>;
  bodies: Map<string, StoredToolBody>;
  ranges?: Map<string, CachedTurnRange>;
}

/**
 * Cached per-turn range revision. The revision hash covers the turn's status
 * and every message; stable (identity-equal) message groups reuse it without
 * re-serializing the whole history on each append.
 */
export interface CachedTurnRange {
  revision: string;
  status: TurnSummary['status'];
  startedAt?: string;
  completedAt?: string;
  messages: Message[];
}

type TurnMetaEntry = {
  status: TurnSummary['status'];
  startedAt?: string;
  completedAt?: string;
};

/**
 * Incremental equivalent of the shared `buildTurnRanges` hash chain. The hash
 * contract (domain prefix, per-line JSON, base64url, prefix chaining) must
 * stay byte-identical; the transcript equality tests guard against drift.
 * Only turns whose message identities or metadata changed are re-hashed.
 */
function buildTurnRangesCached(
  messages: readonly Message[],
  turnMeta: ReadonlyMap<string, TurnMetaEntry>,
  cache?: Map<string, CachedTurnRange>,
): TurnRange[] {
  const ranges: TurnRange[] = [];
  const prefix = createHash('sha256');
  let start = 0;
  while (start < messages.length) {
    const first = messages[start];
    const id = first.turnId ?? `prefix:${first.id}`;
    const meta = turnMeta.get(id);
    const status = meta?.status ?? 'completed';
    let end = start;
    while (end < messages.length && (messages[end].turnId ?? `prefix:${messages[end].id}`) === id) {
      end++;
    }
    const group = messages.slice(start, end);
    const startedAt = meta?.startedAt;
    const completedAt = meta?.completedAt;
    const cached = cache?.get(id);
    const unchanged =
      cached !== undefined &&
      cached.status === status &&
      cached.startedAt === startedAt &&
      cached.completedAt === completedAt &&
      cached.messages.length === group.length &&
      cached.messages.every((message, index) => message === group[index]);

    let revision: string;
    if (unchanged && cached) {
      revision = cached.revision;
    } else {
      const hash = createHash('sha256').update(JSON.stringify([id, status]) + '\n');
      for (const message of group) hash.update(JSON.stringify(message) + '\n');
      revision = hash.digest('base64url');
      cache?.set(id, {
        revision,
        status,
        ...(startedAt && { startedAt }),
        ...(completedAt && { completedAt }),
        messages: group,
      });
    }

    ranges.push({
      id,
      start,
      end,
      status,
      ...(startedAt && { startedAt }),
      ...(completedAt && { completedAt }),
      revision,
      previousRevision: prefix.copy().digest('base64url'),
    });
    prefix.update(revision);
    start = end;
  }
  return ranges;
}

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

export interface RawTranscriptRow {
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
  reuse?: SnapshotReuseIndex,
  nativeErrors: readonly NativeErrorStep[] = [],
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
  let errorCursor = 0;

  // Native error steps are absent from the JSONL; merge them by step index into
  // the turn they terminated. A later planner step in the same turn restores
  // its own status, so recovered errors stay visible without failing the turn.
  const emitNativeErrors = (beforeStep: number) => {
    while (errorCursor < nativeErrors.length) {
      const step = nativeErrors[errorCursor];
      if (step.stepIndex >= beforeStep) return;
      errorCursor++;
      if (firstStepIndex === undefined || step.stepIndex < firstStepIndex) continue;
      const key = `nativeError:${step.stepIndex}`;
      const cached = reuse?.messages.get(key);
      const message =
        cached?.turnId === currentTurnId ? cached : nativeErrorMessage(step, currentTurnId);
      if (message !== cached) reuse?.messages.set(key, message);
      messages.push(message);
      const meta = turnMeta.get(currentTurnId);
      if (meta) {
        meta.status = 'failed';
        if (step.at) meta.completedAt = step.at;
      } else {
        turnMeta.set(currentTurnId, { status: 'failed', ...(step.at && { completedAt: step.at }) });
      }
    }
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (firstStepIndex === undefined && typeof row.step_index === 'number') {
      firstStepIndex = row.step_index;
    }
    const stepIndex = typeof row.step_index === 'number' ? row.step_index : i;
    if (typeof row.step_index === 'number') emitNativeErrors(row.step_index);
    const type = str(row.type);
    const source = str(row.source);
    if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
      const prevMeta = turnMeta.get(currentTurnId);
      if (prevMeta?.status === 'running') prevMeta.status = 'completed';
      currentTurnId = `turn-${stepIndex}`;
      focus = undefined;
      const rawContent = str(row.content);
      const cachedUser = reuse?.messages.get(`user:${i}`);
      if (
        cachedUser &&
        !rawContent.includes('<ADDITIONAL_METADATA>') &&
        !rawContent.includes(pierAttachmentHeader)
      ) {
        const startedAt =
          cachedUser.at ?? (row.created_at ? normalizeTimestamp(row.created_at) : undefined);
        turnMeta.set(currentTurnId, { status: 'completed', ...(startedAt && { startedAt }) });
        messages.push(cachedUser);
        continue;
      }
      const at = row.created_at ? normalizeTimestamp(row.created_at) : undefined;
      turnMeta.set(currentTurnId, { status: 'completed', ...(at && { startedAt: at }) });
      const { text, uploadedImages } = extractUserInput(rawContent);
      const sourceMessageId = `step-${stepIndex}`;
      if (text || uploadedImages.length === 0) {
        const key = `user:${i}`;
        const message: Message =
          cachedUser ??
          ({
            id: `${currentTurnId}/step-${stepIndex}`,
            turnId: currentTurnId,
            sourceMessageId,
            nativeType: 'userMessage',
            role: 'user',
            text,
            ...(at && { at }),
          } satisfies Message);
        if (!cachedUser) reuse?.messages.set(key, message);
        messages.push(message);
      }
      uploadedImages.forEach((imgPath, imgIndex) => {
        const name = basename(imgPath) || '图片';
        const mediaType = imageMediaTypes[extname(imgPath).toLowerCase()] ?? 'image/png';
        const key = createHash('sha256')
          .update(JSON.stringify([nativeId, currentTurnId, 'input', imgPath]))
          .digest('hex');
        images.set(key, { key, name, mediaType, path: imgPath });
        const reuseKey = `userimg:${i}:${imgIndex}`;
        const cached = reuse?.messages.get(reuseKey);
        const message: Message =
          cached ??
          ({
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
          } satisfies Message);
        if (!cached) reuse?.messages.set(reuseKey, message);
        messages.push(message);
      });
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (typeof row.model === 'string' && row.model) lastReplyModel = row.model;
      const meta = turnMeta.get(currentTurnId);
      if (meta) {
        const st = str(row.status).toUpperCase();
        if (st === 'RUNNING') meta.status = 'running';
        else if (st === 'ERROR' || st === 'FAILED') meta.status = 'failed';
        else if (st === 'CANCELLED' || st === 'CANCELED') meta.status = 'interrupted';
        else if (st === 'DONE' || st === 'COMPLETED' || st === 'SUCCESS') meta.status = 'completed';
      }

      let atComputed = false;
      let cachedAt: string | undefined;
      const getAt = (): string | undefined => {
        if (!atComputed) {
          atComputed = true;
          cachedAt = row.created_at ? normalizeTimestamp(row.created_at) : undefined;
        }
        return cachedAt;
      };
      const seedAt = (value: string | undefined): void => {
        if (value && !atComputed) {
          atComputed = true;
          cachedAt = value;
        }
      };

      if (typeof row.thinking === 'string' && row.thinking.trim()) {
        const key = `reasoning:${i}`;
        const cached = reuse?.messages.get(key);
        if (cached) seedAt(cached.at);
        const at = cached ? cached.at : getAt();
        const message: Message =
          cached ??
          ({
            id: `${currentTurnId}/step-${stepIndex}/reasoning`,
            turnId: currentTurnId,
            nativeType: 'thinking',
            role: 'assistant',
            text: row.thinking,
            ...(at && { at }),
            presentation: { kind: 'reasoning' },
          } satisfies Message);
        if (!cached) reuse?.messages.set(key, message);
        messages.push(message);
      }

      const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      const plannerIndex = i;
      let firstQuestion: number | undefined;
      let completedAtSetByTool = false;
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
          const resultRow = genericOutputs[k];
          const itemId = `step-${stepIndex}-tool-${k}`;
          const bodyKey = `${currentTurnId}/${itemId}`;
          const toolKey = `tool:${plannerIndex}:${k}:${resultRow ? plannerIndex + 1 + k : 'none'}`;
          const cachedMessage = reuse?.messages.get(toolKey);
          if (cachedMessage) {
            seedAt(cachedMessage.at);
            if (meta && cachedMessage.completedAt) {
              meta.completedAt = cachedMessage.completedAt;
              completedAtSetByTool = true;
            }
            const cachedStatus =
              cachedMessage.presentation?.kind === 'tool'
                ? cachedMessage.presentation.status
                : undefined;
            if (cachedStatus === 'interrupted') batchHasInterrupted = true;
            else if (cachedStatus === 'running') batchHasRunning = true;
            if (cachedMessage.presentation?.kind === 'questions') firstQuestion ??= messages.length;
            messages.push(cachedMessage);
            const cachedBody = reuse?.bodies.get(bodyKey);
            if (cachedBody) toolBodies.set(bodyKey, cachedBody);
            continue;
          }
          const at = getAt();
          const name = str(call.name) || 'tool';
          const args = asObject(call.args);
          const rawOutput = resultRow ? str(resultRow.content) : '';
          const cleaned = rawOutput ? cleanGenericOutput(rawOutput) : '';
          const exitCode = resultRow ? parseExitCode(cleaned, resultRow.exit_code) : undefined;
          const status = resultRow
            ? stepStatusFromTranscript(resultRow.status, exitCode, cleaned)
            : stepStatusFromTranscript(row.status);
          const resultAt = resultRow?.created_at ? normalizeTimestamp(resultRow.created_at) : at;
          if (meta && resultAt) {
            meta.completedAt = resultAt;
            completedAtSetByTool = true;
          }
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
            const key = `plan:${plannerIndex}:${k}:${resultRow ? plannerIndex + 1 + k : 'none'}`;
            const cached = reuse?.messages.get(key);
            const message: Message =
              cached ??
              ({
                id: `${currentTurnId}/${itemId}`,
                turnId: currentTurnId,
                nativeType: 'plan',
                role: 'assistant',
                text: '',
                ...(at && { at }),
                ...(resultAt && { completedAt: resultAt }),
                presentation: progress,
              } satisfies Message);
            if (!cached) reuse?.messages.set(key, message);
            messages.push(message);
            continue;
          }
          const { presentation, body, text } = buildToolPresentation(
            name,
            itemId,
            args,
            cleaned || undefined,
            status,
            exitCode,
          );
          if (body) {
            const revision = createHash('sha256').update(JSON.stringify(body)).digest('hex');
            const bodyEntry = { turnId: currentTurnId, itemId, revision, body };
            toolBodies.set(bodyKey, bodyEntry);
            reuse?.bodies.set(bodyKey, bodyEntry);
          } else {
            firstQuestion ??= messages.length;
            reuse?.bodies.delete(bodyKey);
          }
          const message: Message = {
            id: bodyKey,
            turnId: currentTurnId,
            nativeType: 'toolCall',
            role: 'tool',
            text,
            ...(at && { at }),
            ...(resultAt && { completedAt: resultAt }),
            presentation,
          };
          reuse?.messages.set(toolKey, message);
          messages.push(message);
        }
        if (meta) {
          if (batchHasInterrupted) meta.status = 'interrupted';
          else if (batchHasRunning) meta.status = 'running';
        }
      }

      if (typeof row.content === 'string' && row.content.length > 0) {
        const key = `agent:${plannerIndex}`;
        const cached = reuse?.messages.get(key);
        if (cached) seedAt(cached.at);
        const at = cached ? cached.at : getAt();
        const message: Message =
          cached ??
          ({
            id: `${currentTurnId}/step-${stepIndex}`,
            turnId: currentTurnId,
            sourceMessageId: `step-${stepIndex}`,
            nativeType: 'agentMessage',
            phase: calls.length > 0 ? 'commentary' : 'final_answer',
            role: 'assistant',
            text: row.content,
            ...(at && { at }),
          } satisfies Message);
        if (!cached) reuse?.messages.set(key, message);
        if (firstQuestion === undefined) messages.push(message);
        else messages.splice(firstQuestion, 0, message);
      }
      if (meta && !completedAtSetByTool) {
        const plannerAt = getAt();
        if (plannerAt) meta.completedAt = plannerAt;
      }
      continue;
    }

    // Standalone GENERIC steps not paired with a PLANNER_RESPONSE (rare edge case).
    if (type === 'GENERIC' && typeof row.content === 'string' && row.content.trim()) {
      const key = `generic:${i}`;
      const cached = reuse?.messages.get(key);
      if (cached) {
        messages.push(cached);
        continue;
      }
      const cleaned = cleanGenericOutput(row.content);
      if (cleaned) {
        const at = row.created_at ? normalizeTimestamp(row.created_at) : undefined;
        const message: Message = {
          id: `${currentTurnId}/step-${stepIndex}`,
          turnId: currentTurnId,
          nativeType: 'generic',
          role: 'system',
          text: cleaned,
          ...(at && { at }),
          presentation: { kind: 'notice', title: '工具输出', detail: cleaned },
        };
        reuse?.messages.set(key, message);
        messages.push(message);
      }
    }
  }
  emitNativeErrors(Number.POSITIVE_INFINITY);

  return {
    revision,
    bytes,
    ...(focus && { focus }),
    messages,
    ranges: buildTurnRangesCached(messages, turnMeta, reuse?.ranges),
    toolBodies,
    images,
    lastReplyModel,
    ...(firstStepIndex !== undefined && { firstStepIndex }),
  };
}
