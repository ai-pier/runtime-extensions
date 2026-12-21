import { open } from 'node:fs/promises';
import { objectValue } from './legacy-tools.ts';
import {
  captureRolloutFingerprint,
  isIgnorableRolloutLine,
  scanRolloutLines,
  scanRolloutLinesReverse,
  verifyRolloutFingerprint,
  type RolloutFingerprint,
} from './rollout-scan.ts';

const TURN_CONTEXT_NEEDLE = Buffer.from('"turn_context"');
const NO_EVENTS: ReadonlySet<string> = new Set();
const NO_RESPONSE_ITEMS: ReadonlySet<string> = new Set();

export interface PermissionModeSnapshot {
  fingerprint?: RolloutFingerprint;
  permissionMode?: string;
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

function permissionModeFromLine(line: Buffer): string | undefined {
  if (!line.length) return undefined;
  if (isIgnorableRolloutLine(line, NO_EVENTS, NO_RESPONSE_ITEMS)) return undefined;
  if (line.indexOf(TURN_CONTEXT_NEEDLE) === -1) return undefined;
  const parsed = objectValue(JSON.parse(line.toString('utf8')) as unknown);
  if (parsed?.type !== 'turn_context') return undefined;
  return inferCodexPermissionMode(parsed.payload);
}

export async function readPermissionModeSnapshot(
  file: string,
  size: number,
  previous?: { fingerprint: RolloutFingerprint; permissionMode?: string },
): Promise<PermissionModeSnapshot> {
  if (!size) return { permissionMode: undefined };
  const handle = await open(file, 'r');
  try {
    if (
      previous &&
      size >= previous.fingerprint.completeOffset &&
      (await verifyRolloutFingerprint(handle, previous.fingerprint))
    ) {
      let permissionMode = previous.permissionMode;
      const scannedOffset = await scanRolloutLines(
        handle,
        previous.fingerprint.completeOffset,
        size,
        (line) => {
          const mode = permissionModeFromLine(line);
          if (mode) permissionMode = mode;
        },
      );
      const completeOffset = Math.max(previous.fingerprint.completeOffset, scannedOffset);
      const fingerprint =
        completeOffset > previous.fingerprint.completeOffset
          ? await captureRolloutFingerprint(handle, completeOffset)
          : previous.fingerprint;
      return { fingerprint, permissionMode };
    }

    let permissionMode: string | undefined;
    const { lastNewlineOffset } = await scanRolloutLinesReverse(handle, size, (line) => {
      const mode = permissionModeFromLine(line);
      if (mode) {
        permissionMode = mode;
        return false;
      }
    });
    const fingerprint = await captureRolloutFingerprint(handle, lastNewlineOffset);
    return { fingerprint, permissionMode };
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
