import { jsonLines } from './json-lines.ts';
import { once } from 'node:events';
import { channel } from 'node:diagnostics_channel';
import {
  PierError,
  agentName,
  type NativeSession,
  type Receipt,
  type TurnSummary,
  type ReplyImage,
  type ReplySettings,
  type NativeStreamUpdate,
} from '@ai-pier/core';
import { startClaude } from './native-start.ts';
import { object } from './tool-step.ts';
import {
  extractNativeInitSelection,
  formatNativeDiagnosticLine,
  nativeResultSchema,
  resumeProcess,
  reportNativeError,
  resultReceipt,
  userFrame,
  textProgress,
  type NativeLaunch,
  type Result,
} from './native-process.ts';
export { forkClaude } from './native-start.ts';
export { type NativeLaunch } from './native-process.ts';
export { openNativeContinuation } from './continuation.ts';
export async function resumeClaude(
  launch: NativeLaunch,
  session: NativeSession,
  text: string,
  images: readonly ReplyImage[] = [],
  settings?: ReplySettings,
  create = false,
  confirm?: (failed?: boolean) => Promise<TurnSummary | undefined>,
  requestId?: string,
  onStream?: (event: NativeStreamUpdate) => void,
  confirmDelivery?: (failed: boolean) => Promise<TurnSummary | undefined>,
  onClose?: () => void | Promise<void>,
): Promise<Receipt> {
  const { agent, onQuotaEvent } = launch;
  if (create) {
    if (!confirm) throw new Error('The native session confirmation is required');
    return startClaude(
      launch,
      session,
      text,
      images,
      confirm,
      settings,
      requestId,
      onStream,
      onClose,
    );
  }
  // The installed binary owns both inventory and resume, including auth and project settings.
  // No shell, fork, replacement session or alternate transport on failure.
  const command = resumeProcess(
    launch,
    session,
    settings,
    !!(images.length || requestId),
    !!onStream,
  );
  let closed = false;
  const finishClose = () => {
    if (closed) return;
    closed = true;
    void onClose?.();
  };
  command.once('close', finishClose);
  let stderr = '';
  let spawnCode: string | undefined;
  command.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  command.on('error', (error) => {
    spawnCode = 'code' in error ? String(error.code) : error.name;
    finishClose();
  });
  command.stdin.on('error', (error) => reportNativeError('stdin', error));
  const input =
    images.length || requestId ? userFrame(session.nativeId, text, images, requestId) : text;
  command.stdin.end(input);
  // The CLI also emits a structured result when the model turn fails and it exits
  // nonzero. A valid receipt is still more precise than a transport status.
  let result: Result | undefined;
  let malformed = false;
  let initialized: boolean | undefined;
  let exitCode: number | null | undefined;
  let exitSignal: NodeJS.Signals | null | undefined;
  let stderrCode: string | undefined;
  const progress = onStream && textProgress(session.nativeId, onStream);
  const publish = (event: NativeStreamUpdate) => progress?.publish(event);
  const lines = jsonLines(command.stdout);
  lines.on('data', (line: string) => {
    if (!line.trim()) return;
    try {
      const raw: unknown = JSON.parse(line);
      if (raw === null) throw new Error('Invalid native frame');
      const row = object(raw);
      onQuotaEvent?.(row, session.nativeId);
      progress?.ingest(row);
      if (row.type === 'system' && row.subtype === 'init') {
        initialized = row.session_id === session.nativeId;
        if (initialized) {
          launch.onNativeInit?.(extractNativeInitSelection(row, session.nativeId));
        }
      }
      if (row.type === 'result' && row.parent_tool_use_id == null && row.parent_agent_id == null)
        result = nativeResultSchema.parse(row);
    } catch {
      malformed = true;
    }
  });
  try {
    [exitCode, exitSignal] = (await once(command, 'close')) as [
      number | null,
      NodeJS.Signals | null,
    ];
  } catch (error) {
    reportNativeError('resume-close', error);
  }
  if (
    malformed ||
    !result ||
    result.session_id !== session.nativeId ||
    result.is_error ||
    result.subtype !== 'success'
  ) {
    const patterns: [RegExp, string][] = [
      [/unknown (?:option|argument)|unexpected (?:option|argument)/i, 'invalid_option'],
      [/no (?:conversation|session) found|session.{0,30}not found/i, 'session_not_found'],
      [/cannot be launched inside|nested.*session/i, 'nested_session'],
      [/permission denied|EACCES/i, 'permission_denied'],
      [/not logged in|authentication|unauthorized/i, 'authentication'],
      [/model.{0,40}(?:not found|invalid|unavailable)/i, 'model_unavailable'],
    ];
    stderrCode =
      patterns.find(([pattern]) => pattern.test(stderr))?.[1] ?? (stderr ? 'other' : 'empty');
    channel('ai-pier.claude.native').publish({
      agent,
      stage: 'resume',
      exitCode,
      exitSignal,
      spawnCode,
      initialized,
      malformed,
      resultType: result?.subtype,
      resultMatchesSession: result?.session_id === session.nativeId,
      stderrCode,
    });
  }
  // This native rejection occurs before an initialization event or a result can
  // acknowledge the user message. Do not misreport it as a mismatched receipt.
  if (initialized === undefined && !result && !malformed && stderrCode === 'authentication') {
    publish({ type: 'interrupted' });
    throw new PierError(
      `${agent}_auth_required`,
      `${agentName(agent)} 未登录或认证配置不可用，请检查该设备的原生客户端认证后重新发送`,
      422,
    );
  }
  if (initialized === undefined && !result && !malformed && exitCode !== null && exitCode !== 0) {
    const detail = formatNativeDiagnosticLine(stderr);
    if (detail && !(await confirmDelivery?.(true).catch(() => undefined))) {
      publish({ type: 'interrupted' });
      throw new PierError('native_rejected', `${agentName(agent)} 启动失败：${detail}`, 422);
    }
  }
  if (malformed) {
    publish({ type: 'interrupted' });
    throw new PierError(
      'delivery_unknown',
      `${agentName(agent)} 未返回有效完成回执，请核对原会话后再操作`,
      502,
    );
  }
  return resultReceipt(result, agent, session.nativeId, publish, requestId, confirmDelivery);
}
