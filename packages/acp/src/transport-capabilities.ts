import { PierError } from '@ai-pier/core';
import { acpSessionInitResult, type AcpSessionInitResult } from './protocol.ts';

export interface AcpAgentCapabilities extends Record<string, unknown> {
  loadSession?: boolean;
  load_session?: boolean;
  listSessions?: boolean;
  list_sessions?: boolean;
  sessionCapabilities?: Record<string, unknown>;
  session_capabilities?: Record<string, unknown>;
  promptCapabilities?: Record<string, unknown>;
  mcpCapabilities?: Record<string, unknown> | false | null;
}

export interface NegotiatedAcpCapabilities {
  raw: AcpAgentCapabilities;
  supportsLoadSession: boolean;
  supportsListSessions: boolean;
  supportsForkSession: boolean;
  supportsResumeSession: boolean;
  supportsCloseSession: boolean;
  supportsNewSession: boolean;
  supportsImageInput: boolean;
  supportsStdioMcp: boolean;
  advertisedModes?: NonNullable<AcpSessionInitResult['modes']>;
}

export interface AcpRpcError {
  code?: number;
  message?: string;
  data?: unknown;
}

function isCapEnabled(value: unknown) {
  return value !== undefined && value !== null && value !== false;
}

export function negotiateCapabilities(
  caps: AcpAgentCapabilities,
  modes: AcpSessionInitResult['modes'],
): NegotiatedAcpCapabilities {
  const sessionCaps = caps.sessionCapabilities ?? caps.session_capabilities;
  const promptCaps = caps.promptCapabilities;
  const mcpCaps = caps.mcpCapabilities;
  const advertisedModes =
    modes ??
    acpSessionInitResult.shape.modes.safeParse(
      Array.isArray(caps.modes) ? { availableModes: caps.modes } : caps.modes,
    ).data;
  return {
    raw: caps,
    supportsLoadSession:
      caps.loadSession === true || caps.load_session === true || isCapEnabled(sessionCaps?.load),
    supportsListSessions:
      isCapEnabled(sessionCaps?.list) || caps.listSessions === true || caps.list_sessions === true,
    supportsForkSession: isCapEnabled(sessionCaps?.fork),
    supportsResumeSession: isCapEnabled(sessionCaps?.resume),
    supportsCloseSession: isCapEnabled(sessionCaps?.close),
    supportsNewSession: sessionCaps?.new !== false,
    supportsImageInput: promptCaps?.image === true,
    supportsStdioMcp: mcpCaps != null && mcpCaps !== false && mcpCaps.stdio !== false,
    advertisedModes: advertisedModes ?? undefined,
  };
}

const nonSessionResourcePattern =
  /\b(working directory|directory|cwd|workspace|file|path|folder)\b/i;
const sessionMissingPattern =
  /\b(?:session\b[^.\n]*\b(?:not found|does not exist|missing)|unknown session|no such session)\b/i;

export function mapSessionError(method: string, { code, message = '', data }: AcpRpcError) {
  if (method !== 'session/load' && method !== 'session/resume') return;
  if (code === -32601 || /not supported|unsupported/i.test(message)) {
    return new PierError('session_resume_unavailable', '当前 ACP Agent 不支持恢复会话。', 409);
  }
  if (code === -32602) return;
  const hasNonSessionData =
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    ('path' in data || 'cwd' in data || 'directory' in data) &&
    !('sessionId' in data);
  if (nonSessionResourcePattern.test(message) || hasNonSessionData) {
    return new PierError('invalid_directory', '原会话的工作目录不可访问。', 409);
  }
  if (sessionMissingPattern.test(message)) {
    return new PierError('session_not_found', '原生来源中没有找到这段会话', 404);
  }
}
