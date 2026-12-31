import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, readFile, unlink } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { nativeIdPattern } from '@ai-pier/core';
import {
  APP_INTERRUPT_UNAVAILABLE_REASON,
  bridgeProtocolVersion,
  defaultBridgeSocketPath,
  defaultSidecarId,
  type BridgeInputBindingHint,
  type BridgeRequest,
  type BridgeResponse,
} from './app-bridge.ts';

const execFileAsync = promisify(execFile);
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export interface AgentApiRunner {
  run(args: readonly string[], timeoutMs?: number): Promise<{ stdout: string; stderr: string }>;
}

export interface StartSidecarOptions {
  socketPath?: string;
  agentApiExecutable?: string;
  env?: NodeJS.ProcessEnv;
  runner?: AgentApiRunner;
  projectId?: string;
  projectCwd?: string;
  sidecarId?: string;
  configDir?: string;
}

export function extractConversationId(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const response =
      parsed.response && typeof parsed.response === 'object'
        ? (parsed.response as Record<string, unknown>)
        : undefined;
    const newConversation =
      response?.newConversation && typeof response.newConversation === 'object'
        ? (response.newConversation as Record<string, unknown>)
        : undefined;
    const nested =
      parsed.conversation && typeof parsed.conversation === 'object'
        ? (parsed.conversation as Record<string, unknown>)
        : undefined;
    for (const candidate of [
      newConversation?.conversationId,
      newConversation?.conversation_id,
      newConversation?.id,
      parsed.conversation_id,
      parsed.conversationId,
      parsed.id,
      nested?.id,
    ]) {
      if (typeof candidate === 'string' && nativeIdPattern.test(candidate)) {
        return candidate;
      }
    }
  } catch {
    // Plain-text output from agentapi CLI.
  }
  const match = uuidPattern.exec(trimmed);
  return match ? match[0] : undefined;
}

/**
 * Extract optional native input coordinates if `agentapi` includes step/turn/message
 * identifiers in its JSON response. Returns `{}` when the upstream CLI omits them.
 */
export function extractNativeInputBindingHint(stdout: string): BridgeInputBindingHint {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const response =
      parsed.response && typeof parsed.response === 'object'
        ? (parsed.response as Record<string, unknown>)
        : undefined;
    const payload =
      (response?.sendMessage && typeof response.sendMessage === 'object'
        ? (response.sendMessage as Record<string, unknown>)
        : undefined) ??
      (response?.newConversation && typeof response.newConversation === 'object'
        ? (response.newConversation as Record<string, unknown>)
        : undefined) ??
      parsed;
    const rawStep = payload.stepIndex ?? payload.step_index;
    const stepIndex =
      typeof rawStep === 'number' && Number.isSafeInteger(rawStep) && rawStep >= 0
        ? rawStep
        : undefined;
    const rawTurnId = payload.turnId ?? payload.turn_id;
    const nativeTurnId =
      typeof rawTurnId === 'string' && rawTurnId.trim()
        ? rawTurnId.trim()
        : stepIndex !== undefined
          ? `turn-${stepIndex}`
          : undefined;
    const rawInputId =
      payload.inputId ?? payload.input_id ?? payload.messageId ?? payload.message_id;
    const nativeInputId =
      typeof rawInputId === 'string' && rawInputId.trim()
        ? rawInputId.trim()
        : stepIndex !== undefined
          ? `step-${stepIndex}`
          : undefined;
    const rawGroupId = payload.nativeGroupId ?? payload.groupId ?? payload.group_id;
    const nativeGroupId =
      typeof rawGroupId === 'string' && rawGroupId.trim()
        ? rawGroupId.trim()
        : nativeTurnId && nativeInputId
          ? `${nativeTurnId}/${nativeInputId}`
          : undefined;
    return {
      ...(nativeGroupId && { nativeGroupId }),
      ...(nativeTurnId && { nativeTurnId }),
      ...(nativeInputId && { nativeInputId }),
    };
  } catch {
    return {};
  }
}

async function resolveSidecarProject(
  configDir: string,
  sidecarId: string,
  explicitProjectId?: string,
  explicitProjectCwd?: string,
  fallbackEnvProjectId?: string,
): Promise<{ projectId?: string; projectCwd?: string }> {
  let projectId = explicitProjectId;
  if (!projectId) {
    try {
      const raw = await readFile(join(configDir, 'config.json'), 'utf8');
      const config = JSON.parse(raw) as {
        sidecars?: Record<string, { projectId?: string }>;
      };
      const entry = config.sidecars?.[sidecarId];
      if (typeof entry?.projectId === 'string' && entry.projectId.trim()) {
        projectId = entry.projectId.trim();
      }
    } catch {
      // Optional config file.
    }
  }
  if (!projectId && fallbackEnvProjectId?.trim()) {
    projectId = fallbackEnvProjectId.trim();
  }

  let projectCwd = explicitProjectCwd;
  if (!projectCwd && projectId) {
    try {
      const raw = await readFile(join(configDir, 'projects', projectId + '.json'), 'utf8');
      const project = JSON.parse(raw) as {
        projectResources?: { resources?: Array<{ folderUri?: string }> };
      };
      const uri = project.projectResources?.resources?.find(
        (r) => typeof r.folderUri === 'string',
      )?.folderUri;
      if (uri?.startsWith('file://')) {
        projectCwd = fileURLToPath(uri);
      } else if (uri && isAbsolute(uri)) {
        projectCwd = uri;
      }
    } catch {
      // Optional project metadata.
    }
  }

  return {
    ...(projectId && { projectId }),
    ...(projectCwd && { projectCwd }),
  };
}

function createDefaultRunner(executable: string, env: NodeJS.ProcessEnv): AgentApiRunner {
  return {
    async run(args, timeoutMs = 30_000) {
      const { stdout, stderr } = await execFileAsync(executable, [...args], {
        env,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      });
      return { stdout, stderr };
    },
  };
}

function parseAgentApiError(stdout: unknown): string | undefined {
  if (typeof stdout !== 'string' || !stdout.trim()) return undefined;
  try {
    const parsed = JSON.parse(stdout) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim().split(/\r?\n/)[0].slice(0, 240);
    }
  } catch {
    // Non-JSON output.
  }
  return undefined;
}

function failureMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return '未找到 agentapi 可执行文件，请确认由 Antigravity App Sidecar 启动。';
    }
    const apiError = parseAgentApiError((error as { stdout?: unknown }).stdout);
    if (apiError) return apiError;
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string' && stderr.trim()) {
      return stderr.trim().split(/\r?\n/)[0].slice(0, 240);
    }
  }
  return fallback;
}

export async function startAgyAppSidecar(
  options: StartSidecarOptions = {},
): Promise<{ socketPath: string; server: Server; close(): Promise<void> }> {
  const env = options.env ?? process.env;
  const sidecarId = options.sidecarId ?? env.PIER_AGY_APP_SIDECAR_ID ?? defaultSidecarId;
  const configDir = options.configDir ?? join(homedir(), '.gemini', 'config');
  const socketPath = resolve(
    options.socketPath ??
      env.PIER_AGY_APP_BRIDGE_SOCKET ??
      (env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
        ? join(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'bridge.sock')
        : defaultBridgeSocketPath(join(homedir(), '.gemini', 'antigravity'), sidecarId)),
  );
  const agentApiExecutable =
    options.agentApiExecutable ?? env.PIER_AGENTAPI_EXECUTABLE ?? 'agentapi';
  const runner = options.runner ?? createDefaultRunner(agentApiExecutable, env);

  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  await unlink(socketPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });

  async function handleRequest(request: BridgeRequest): Promise<BridgeResponse> {
    if (request.op === 'health') {
      const project = await resolveSidecarProject(
        configDir,
        sidecarId,
        options.projectId,
        options.projectCwd,
        env.ANTIGRAVITY_PROJECT_ID,
      );
      return {
        ok: true,
        protocolVersion: bridgeProtocolVersion,
        canSend: true,
        canCreate: Boolean(project.projectId),
        // Antigravity's native `agentapi` CLI exposes only get-conversation-metadata,
        // new-conversation, and send-message; it provides no external cancel/interrupt RPC.
        canInterrupt: false,
        ...project,
      };
    }

    if (request.op === 'send') {
      if (!nativeIdPattern.test(request.conversationId) || request.conversationId.startsWith('-')) {
        return { ok: false, code: 'invalid_request', message: '目标会话标识无效。', status: 400 };
      }
      if (typeof request.text !== 'string' || !request.text.trim()) {
        return { ok: false, code: 'invalid_request', message: '消息内容不能为空。', status: 400 };
      }
      if (request.model && !modelPattern.test(request.model)) {
        return {
          ok: false,
          code: 'reply_settings_invalid',
          message: '模型标识无效。',
          status: 400,
        };
      }
      const args = ['send-message', '--as-user'];
      if (request.model) args.push(`--model=${request.model}`);
      if (request.title?.trim()) args.push(`--title=${request.title.trim()}`);
      args.push('--', request.conversationId, request.text);
      try {
        const { stdout } = await runner.run(args, 30_000);
        const apiError = parseAgentApiError(stdout);
        if (apiError) {
          return { ok: false, code: 'agy_app_send_failed', message: apiError, status: 502 };
        }
        return {
          ok: true,
          conversationId: request.conversationId,
          stdout: stdout.trim(),
          ...extractNativeInputBindingHint(stdout),
        };
      } catch (error) {
        return {
          ok: false,
          code: 'agy_app_send_failed',
          message: failureMessage(error, 'agentapi send-message 调用失败。'),
          status: 502,
        };
      }
    }

    if (request.op === 'create') {
      if (typeof request.text !== 'string' || !request.text.trim()) {
        return { ok: false, code: 'invalid_request', message: '首条消息不能为空。', status: 400 };
      }
      if (request.model && !modelPattern.test(request.model)) {
        return {
          ok: false,
          code: 'reply_settings_invalid',
          message: '模型标识无效。',
          status: 400,
        };
      }
      const args = ['new-conversation'];
      if (request.model) args.push(`--model=${request.model}`);
      if (request.title?.trim()) args.push(`--title=${request.title.trim()}`);
      args.push('--', request.text);
      try {
        const { stdout } = await runner.run(args, 30_000);
        const apiError = parseAgentApiError(stdout);
        if (apiError) {
          return { ok: false, code: 'agy_app_create_failed', message: apiError, status: 502 };
        }
        const conversationId = extractConversationId(stdout);
        if (!conversationId) {
          return {
            ok: false,
            code: 'delivery_unknown',
            message: 'agentapi new-conversation 未返回可识别的会话 ID。',
            status: 502,
          };
        }
        return {
          ok: true,
          conversationId,
          stdout: stdout.trim(),
          ...extractNativeInputBindingHint(stdout),
        };
      } catch (error) {
        return {
          ok: false,
          code: 'agy_app_create_failed',
          message: failureMessage(error, 'agentapi new-conversation 调用失败。'),
          status: 502,
        };
      }
    }

    if (request.op === 'metadata') {
      if (!nativeIdPattern.test(request.conversationId) || request.conversationId.startsWith('-')) {
        return { ok: false, code: 'invalid_request', message: '目标会话标识无效。', status: 400 };
      }
      try {
        // get-conversation-metadata reads its positional arg directly without Go flag parsing.
        const { stdout } = await runner.run(
          ['get-conversation-metadata', request.conversationId],
          10_000,
        );
        const apiError = parseAgentApiError(stdout);
        if (apiError) {
          return { ok: false, code: 'agy_app_metadata_failed', message: apiError, status: 502 };
        }
        return { ok: true, stdout: stdout.trim() };
      } catch (error) {
        return {
          ok: false,
          code: 'agy_app_metadata_failed',
          message: failureMessage(error, 'agentapi get-conversation-metadata 调用失败。'),
          status: 502,
        };
      }
    }

    if (request.op === 'interrupt') {
      if (!nativeIdPattern.test(request.conversationId) || request.conversationId.startsWith('-')) {
        return { ok: false, code: 'invalid_request', message: '目标会话标识无效。', status: 400 };
      }
      return {
        ok: false,
        code: 'interrupt_unavailable',
        message: APP_INTERRUPT_UNAVAILABLE_REASON,
        status: 409,
      };
    }

    return { ok: false, code: 'invalid_request', message: '不支持的桥接操作。', status: 400 };
  }

  function handleConnection(socket: Socket) {
    let buffer = '';
    let handled = false;
    const reply = (response: BridgeResponse) => {
      if (handled) return;
      handled = true;
      socket.end(JSON.stringify(response) + '\n');
    };
    socket.setEncoding('utf8');
    socket.setTimeout(35_000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', (chunk: string) => {
      if (handled) return;
      buffer += chunk;
      if (buffer.length > 256 * 1024) {
        reply({ ok: false, code: 'invalid_request', message: '请求体积超过限制。', status: 413 });
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline).trim();
      let parsed: BridgeRequest;
      try {
        parsed = JSON.parse(line) as BridgeRequest;
      } catch {
        reply({ ok: false, code: 'invalid_request', message: '无效的 JSON 请求。', status: 400 });
        return;
      }
      void handleRequest(parsed)
        .then(reply)
        .catch(() =>
          reply({
            ok: false,
            code: 'agy_app_bridge_error',
            message: '桥接内部错误。',
            status: 500,
          }),
        );
    });
  }

  const server = createServer({ allowHalfOpen: true }, handleConnection);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  await chmod(socketPath, 0o600);

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await unlink(socketPath).catch(() => {});
  }

  return { socketPath, server, close };
}

// Run standalone when invoked directly (including through symlinks) by Antigravity SidecarManager.
function isInvokedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}
if (isInvokedDirectly()) {
  const handle = await startAgyAppSidecar();
  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
