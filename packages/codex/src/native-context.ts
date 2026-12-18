import { channel } from 'node:diagnostics_channel';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { CodexRpc } from './transport.ts';
import type { Thread } from './protocol.ts';

const metadataLimit = 64 * 1024;
/** The same client identity is used for native initialization and metadata interpretation. */
export const codexClientName = 'ai_pier';
export const unavailableNativeRoute = {
  mode: 'read-only',
  reason: '当前原生实例无法满足这段会话的模型供应商或外部执行上下文，请在原客户端继续。',
  reasonCode: 'native_context_unavailable',
} as const;
const unavailable = unavailableNativeRoute;
export type NativeRoute =
  | { readonly mode: 'available' }
  | {
      readonly mode: 'read-only';
      readonly reason: string;
      readonly reasonCode: 'native_context_unavailable';
    };
export interface NativeContextOptions {
  home?: string;
  /** A provider resolved, credential-checked and launched by the supported host path. */
  managedProvider?: string;
}

const sessionMeta = z.object({
  type: z.literal('session_meta'),
  payload: z.object({
    id: z.string(),
    originator: z.string().optional(),
    model_provider: z.string().optional(),
  }),
});
const configuration = z.object({
  config: z.object({
    model_provider: z.string().nullish(),
    model_providers: z
      .record(
        z.string(),
        z.object({
          base_url: z.string().optional(),
          env_key: z.string().nullish(),
          requires_openai_auth: z.boolean().optional(),
        }),
      )
      .optional(),
  }),
});
const nativeOriginators = new Set(['codex_cli_rs', 'codex_vscode', 'codex_exec', codexClientName]);

function diagnostic(id: string, operation: string, error: unknown) {
  channel('ai-pier.codex.native-context').publish({
    nativeId: id,
    operation,
    outcome: 'unavailable',
    code: error instanceof PierError ? error.code : error instanceof Error ? error.name : 'unknown',
  });
}

/** Only inspect the bounded leading metadata record, never walk a transcript. */
async function context(t: Thread, home?: string) {
  if (!home || !t.path || (t.originator && t.modelProvider)) return t;
  let file;
  try {
    const [root, path] = await Promise.all([realpath(home), realpath(t.path)]);
    const within = relative(root, path);
    if (!within || within.startsWith('..' + sep) || within === '..' || isAbsolute(within))
      throw new PierError('codex_identity', '原生历史路径不属于当前来源。', 502);
    file = await open(path, 'r');
    const stat = await file.stat();
    if (!stat.isFile()) throw new PierError('codex_identity', '原生历史路径不是普通文件。', 502);
    const buffer = Buffer.alloc(Math.min(metadataLimit, stat.size));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const end = text.indexOf('\n');
    if (end < 0 && stat.size > bytesRead)
      throw new PierError('native_context_unavailable', '原生身份元数据超过读取上限。', 409);
    const first = text.slice(0, end < 0 ? undefined : end);
    if (!first.trim()) return t;
    const parsed = sessionMeta.safeParse(JSON.parse(first) as unknown);
    if (!parsed.success)
      throw new PierError('native_context_unavailable', '原生身份元数据无效。', 409);
    if (parsed.data.payload.id !== t.id)
      throw new PierError('codex_identity', '原生身份元数据与会话不一致。', 502);
    const payload = parsed.data.payload;
    if (t.modelProvider && payload.model_provider && t.modelProvider !== payload.model_provider)
      throw new PierError('codex_identity', '原生模型供应商元数据不一致。', 502);
    return {
      ...t,
      originator: t.originator ?? payload.originator,
      modelProvider: t.modelProvider ?? payload.model_provider,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      channel('ai-pier.codex.native-context').publish({
        nativeId: t.id,
        operation: 'read-session-metadata',
        outcome: 'metadata-not-present',
        code: 'ENOENT',
      });
      return t;
    }
    throw error;
  } finally {
    await file?.close();
  }
}

/**
 * This is transport safety, not ownership. A marker never declares an owner or hides history.
 * Unknown external execution dependencies are not recreated by a default native server.
 */
export async function resolveNativeRoute(
  rpc: CodexRpc,
  thread: Thread,
  options: NativeContextOptions = {},
): Promise<NativeRoute> {
  try {
    const t = await context(thread, options.home);
    const foreign = !!t.originator && !nativeOriginators.has(t.originator);
    if (!t.modelProvider && !foreign) return { mode: 'available' };
    const { config } = configuration.parse(await rpc.request('config/read', {}));
    const provider = config.model_provider ?? 'openai';
    if (t.modelProvider && provider !== t.modelProvider) return unavailable;
    if (options.managedProvider && options.managedProvider === provider)
      return { mode: 'available' };
    if (foreign) return unavailable;
    if (provider !== 'openai') {
      const descriptor = config.model_providers?.[provider];
      // Explicit anonymous/local native configuration is self-contained. A named environment
      // credential or foreign Host context is not reconstructed or borrowed here.
      if (!descriptor?.base_url || descriptor.env_key || descriptor.requires_openai_auth !== false)
        return unavailable;
    }
    return { mode: 'available' };
  } catch (error) {
    diagnostic(thread.id, 'resolve-native-route', error);
    return unavailable;
  }
}

export async function requireNativeRoute(
  rpc: CodexRpc,
  thread: Thread,
  options?: NativeContextOptions,
) {
  const route = await resolveNativeRoute(rpc, thread, options);
  if (route.mode === 'read-only') throw new PierError(route.reasonCode, route.reason, 409);
}
