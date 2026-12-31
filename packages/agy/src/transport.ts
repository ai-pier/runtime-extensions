import { basename, dirname } from 'node:path';
import { PierError } from '@ai-pier/core';
import { connectAcp, type AcpRpc as AgyRpc } from '@ai-pier/adapter-acp/core';
import { buildAgyRpcFailureError, parseAgyAcpRpcFailure } from './error-metadata.ts';

export type { AgyRpc };

export interface ConnectAgyOptions {
  profile: string;
  executable: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  skipPermissions?: boolean;
}

export async function connectAgy(
  options: ConnectAgyOptions,
  onClose?: () => void,
): Promise<AgyRpc> {
  const geminiDir = dirname(options.profile);
  const appDataDir = basename(options.profile);
  const args = [
    'acp',
    '--disable-telemetry',
    ...(options.skipPermissions ? ['--dangerously-skip-permissions'] : []),
    '--gemini-dir',
    geminiDir,
    '--app-data-dir',
    appDataDir,
  ];
  return connectAcp(
    {
      command: options.executable,
      args,
      cwd: options.cwd,
      env: options.env,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: 'ai-pier-agy', version: '0.1.0' },
      labels: {
        name: 'Agy CLI',
        errorPrefix: 'agy',
        authHint: 'Agy CLI 未登录或凭据已失效，请先在本机执行 agy login。',
        diagnosticsChannel: 'ai-pier.agy.transport',
        mapError(method, error) {
          if (error.code === -32601 && method === 'session/fork') {
            return new PierError(
              'fork_unavailable',
              '当前本机 Agy CLI 版本不支持原生 session/fork，请升级 agy CLI。',
              409,
            );
          }
          const failure = parseAgyAcpRpcFailure(error);
          if (failure) {
            return buildAgyRpcFailureError(failure);
          }
        },
      },
    },
    onClose,
  );
}
