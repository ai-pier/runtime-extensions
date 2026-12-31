import { open } from 'node:fs/promises';
import { normalizeReplyEffortId } from '@ai-pier/core';
import { objectValue } from './legacy-tools.ts';
import {
  captureRolloutFingerprint,
  isIgnorableRolloutLine,
  scanRolloutLines,
  scanRolloutLinesReverse,
  verifyRolloutFingerprint,
  type RolloutFingerprint,
} from './rollout-scan.ts';
import { normalizeCodexServiceTierId } from './service-tier.ts';

const TURN_CONTEXT_NEEDLE = Buffer.from('"turn_context"');
const SETTINGS_APPLIED_NEEDLE = Buffer.from('"thread_settings_applied"');
const ALLOWED_EVENTS: ReadonlySet<string> = new Set(['thread_settings_applied']);
const NO_RESPONSE_ITEMS: ReadonlySet<string> = new Set();

export interface PermissionModeSnapshot {
  fingerprint?: RolloutFingerprint;
  permissionMode?: string;
  serviceTier?: string;
  serviceTierSeen?: boolean;
  model?: string;
  effort?: string;
  effortSeen?: boolean;
}

export function inferCodexServiceTier(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  return normalizeCodexServiceTierId(record.service_tier ?? record.serviceTier);
}

function hasExplicitServiceTierField(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  return Object.hasOwn(payload, 'service_tier') || Object.hasOwn(payload, 'serviceTier');
}

export function inferCodexModel(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const raw = (payload as Record<string, unknown>).model;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

export function inferCodexEffort(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  return normalizeReplyEffortId(
    record.effort ??
      record.reasoning_effort ??
      record.reasoningEffort ??
      record.model_reasoning_effort,
  );
}

function hasExplicitEffortField(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  return (
    Object.hasOwn(payload, 'effort') ||
    Object.hasOwn(payload, 'reasoning_effort') ||
    Object.hasOwn(payload, 'reasoningEffort') ||
    Object.hasOwn(payload, 'model_reasoning_effort')
  );
}

export function inferCodexPermissionMode(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  const approvalPolicy =
    typeof record.approval_policy === 'string' ? record.approval_policy : undefined;
  const sandboxRaw = record.sandbox_policy;
  const sandboxType =
    typeof sandboxRaw === 'string'
      ? sandboxRaw
      : sandboxRaw &&
          typeof sandboxRaw === 'object' &&
          typeof (sandboxRaw as { type?: unknown }).type === 'string'
        ? (sandboxRaw as { type: string }).type
        : undefined;
  const approvalsReviewer =
    typeof record.approvals_reviewer === 'string' ? record.approvals_reviewer : undefined;
  if (sandboxType === 'read-only' || sandboxType === 'readOnly') {
    return 'read-only';
  }
  if (
    approvalPolicy === 'never' ||
    sandboxType === 'danger-full-access' ||
    sandboxType === 'dangerFullAccess'
  ) {
    return 'full-access';
  }
  if (approvalsReviewer === 'auto_review') {
    return 'auto-review';
  }
  if (approvalPolicy === 'on-request') {
    return 'ask-user';
  }
  return undefined;
}

interface LineTurnContext {
  permissionMode?: string;
  serviceTier?: string;
  hasServiceTier: boolean;
  model?: string;
  effort?: string;
  hasEffort: boolean;
}

function extractLineTurnContext(payload: Record<string, unknown> | undefined): LineTurnContext {
  return {
    permissionMode: inferCodexPermissionMode(payload),
    serviceTier: inferCodexServiceTier(payload),
    hasServiceTier: hasExplicitServiceTierField(payload),
    model: inferCodexModel(payload),
    effort: inferCodexEffort(payload),
    hasEffort: hasExplicitEffortField(payload),
  };
}

function turnContextFromLine(line: Buffer): LineTurnContext | undefined {
  if (!line.length) return undefined;
  if (isIgnorableRolloutLine(line, ALLOWED_EVENTS, NO_RESPONSE_ITEMS)) return undefined;
  const hasTurnContext = line.indexOf(TURN_CONTEXT_NEEDLE) !== -1;
  const hasSettingsApplied = line.indexOf(SETTINGS_APPLIED_NEEDLE) !== -1;
  if (!hasTurnContext && !hasSettingsApplied) return undefined;
  const parsed = objectValue(JSON.parse(line.toString('utf8')) as unknown);
  if (parsed?.type === 'turn_context') {
    return extractLineTurnContext(objectValue(parsed.payload));
  }
  if (parsed?.type === 'event_msg') {
    const payload = objectValue(parsed.payload);
    if (payload?.type !== 'thread_settings_applied') return undefined;
    const threadSettings = objectValue(payload.thread_settings ?? payload.threadSettings);
    if (!threadSettings) return undefined;
    return extractLineTurnContext(threadSettings);
  }
  return undefined;
}

export async function readPermissionModeSnapshot(
  file: string,
  size: number,
  previous?: {
    fingerprint: RolloutFingerprint;
    permissionMode?: string;
    serviceTier?: string;
    serviceTierSeen?: boolean;
    model?: string;
    effort?: string;
    effortSeen?: boolean;
  },
): Promise<PermissionModeSnapshot> {
  if (!size) {
    return {
      permissionMode: undefined,
      serviceTier: undefined,
      serviceTierSeen: false,
      model: undefined,
      effort: undefined,
      effortSeen: false,
    };
  }
  const handle = await open(file, 'r');
  try {
    if (
      previous &&
      size >= previous.fingerprint.completeOffset &&
      (await verifyRolloutFingerprint(handle, previous.fingerprint))
    ) {
      let permissionMode = previous.permissionMode;
      let serviceTier = previous.serviceTier;
      let serviceTierSeen = Boolean(previous.serviceTierSeen);
      let model = previous.model;
      let effort = previous.effort;
      let effortSeen = Boolean(previous.effortSeen);
      const scannedOffset = await scanRolloutLines(
        handle,
        previous.fingerprint.completeOffset,
        size,
        (line) => {
          const context = turnContextFromLine(line);
          if (!context) return;
          if (context.permissionMode) permissionMode = context.permissionMode;
          if (context.hasServiceTier) {
            serviceTierSeen = true;
            serviceTier = context.serviceTier;
          }
          if (context.model) model = context.model;
          if (context.hasEffort) {
            effortSeen = true;
            effort = context.effort;
          }
        },
      );
      const completeOffset = Math.max(previous.fingerprint.completeOffset, scannedOffset);
      const fingerprint =
        completeOffset > previous.fingerprint.completeOffset
          ? await captureRolloutFingerprint(handle, completeOffset)
          : previous.fingerprint;
      return {
        fingerprint,
        permissionMode,
        serviceTier,
        serviceTierSeen,
        model,
        effort,
        effortSeen,
      };
    }

    let permissionMode: string | undefined;
    let serviceTier: string | undefined;
    let serviceTierSeen = false;
    let model: string | undefined;
    let effort: string | undefined;
    let effortSeen = false;
    const { lastNewlineOffset } = await scanRolloutLinesReverse(handle, size, (line) => {
      const context = turnContextFromLine(line);
      if (!context) return;
      if (!serviceTierSeen && context.hasServiceTier) {
        serviceTierSeen = true;
        serviceTier = context.serviceTier;
      }
      if (!permissionMode && context.permissionMode) {
        permissionMode = context.permissionMode;
      }
      if (!model && context.model) {
        model = context.model;
      }
      if (!effortSeen && context.hasEffort) {
        effortSeen = true;
        effort = context.effort;
      }
      if (permissionMode && serviceTierSeen && model && effortSeen) return false;
    });
    const fingerprint = await captureRolloutFingerprint(handle, lastNewlineOffset);
    return {
      fingerprint,
      permissionMode,
      serviceTier,
      serviceTierSeen,
      model,
      effort,
      effortSeen,
    };
  } finally {
    await handle.close();
  }
}

export async function readPermissionModeFromFile(
  file: string,
  size: number,
): Promise<string | undefined> {
  return (await readPermissionModeSnapshot(file, size)).permissionMode;
}
