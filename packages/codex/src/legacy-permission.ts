import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { objectValue } from './legacy-tools.ts';

const PERMISSION_TAIL_BYTES = 256 * 1024;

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

function scanPermissionModeFromChunk(
  raw: string,
  skipLeadingPartial: boolean,
): {
  foundTurnContext: boolean;
  permissionMode?: string;
} {
  const start = skipLeadingPartial ? raw.indexOf('\n') + 1 : 0;
  const end = raw.lastIndexOf('\n');
  if (end < start || (skipLeadingPartial && start === 0)) {
    return { foundTurnContext: false };
  }
  const rows = raw.slice(start, end).split('\n');
  let foundTurnContext = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row.includes('"turn_context"')) continue;
    const parsed = objectValue(JSON.parse(row) as unknown);
    if (parsed?.type !== 'turn_context') continue;
    foundTurnContext = true;
    const mode = inferCodexPermissionMode(parsed.payload);
    if (mode) return { foundTurnContext: true, permissionMode: mode };
  }
  return { foundTurnContext };
}

export async function readPermissionModeFromFile(
  file: string,
  size: number,
): Promise<string | undefined> {
  if (!size) return undefined;
  const handle = await open(file, 'r');
  try {
    const length = Math.min(PERMISSION_TAIL_BYTES, size);
    const offset = size - length;
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, offset);
    const tail = scanPermissionModeFromChunk(
      buf.subarray(0, bytesRead).toString('utf8'),
      offset > 0,
    );
    if (tail.permissionMode || tail.foundTurnContext || offset === 0) {
      return tail.permissionMode;
    }
  } finally {
    await handle.close();
  }
  // Fallback: if the latest turn_context predates the tail window, stream from start.
  const stream = createReadStream(file, { encoding: 'utf8', start: 0, end: size - 1 });
  let carry = '';
  let latestMode: string | undefined;
  for await (const chunk of stream) {
    const rows = (carry + chunk).split('\n');
    carry = rows.pop()!;
    for (const row of rows) {
      if (!row.includes('"turn_context"')) continue;
      const parsed = objectValue(JSON.parse(row) as unknown);
      if (parsed?.type !== 'turn_context') continue;
      const mode = inferCodexPermissionMode(parsed.payload);
      if (mode) latestMode = mode;
    }
  }
  return latestMode;
}
