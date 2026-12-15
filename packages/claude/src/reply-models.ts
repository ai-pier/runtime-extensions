import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { LRUCache } from 'lru-cache';
import { PierError, type ReplyControls, type ReplyModel, type ReplyModels } from '@ai-pier/core';

const run = promisify(execFile);

export function createReplyModelReader(executable: string, env: NodeJS.ProcessEnv) {
  // The picker and send validate against the same native discovery for this
  // profile and project. Keep its freshness window aligned with the picker.
  const catalogs = new LRUCache<string, Promise<ReplyModels>>({ max: 32, ttl: 30_000 });
  let flags: Promise<ReplyControls> | undefined;
  function readFlags() {
    return (flags ??= run(executable, ['--help'], { env, timeout: 5000 })
      .then(({ stdout }) => ({
        model: /^\s+--model\s/m.test(stdout),
        effort: /^\s+--effort\s/m.test(stdout),
      }))
      .catch((error: unknown) => {
        flags = undefined;
        throw error;
      }));
  }

  async function discover(cwd: string): Promise<ReplyModels> {
    const abortController = new AbortController();
    let native: ReturnType<typeof query> | undefined;
    const timeout = setTimeout(() => abortController.abort(), 10_000);
    try {
      const controls = await readFlags();
      if (!controls.model && !controls.effort) return { controls, models: [] };
      // Keep the SDK control channel open for discovery without submitting a user prompt.
      const prompt = {
        async *[Symbol.asyncIterator]() {
          const signal = abortController.signal;
          if (!signal.aborted)
            await new Promise<void>((done) =>
              signal.addEventListener('abort', () => done(), { once: true }),
            );
        },
      };
      native = query({
        prompt,
        options: {
          cwd,
          env,
          pathToClaudeCodeExecutable: executable,
          abortController,
          persistSession: false,
          strictMcpConfig: true,
          mcpServers: {},
          mcpServersDelivery: 'argv',
          tools: [],
          settings: { disableAllHooks: true },
          settingSources: ['user', 'project', 'local'],
        },
      });
      const reported = await native.supportedModels();
      const models = new Map<string, ReplyModel>();
      for (const row of reported) {
        if (!row.value || models.has(row.value)) continue;
        models.set(row.value, {
          id: row.value,
          name: row.displayName || row.value,
          description: row.description,
          ...(row.resolvedModel &&
            row.resolvedModel !== row.value && { aliases: [row.resolvedModel] }),
          ...(row.value === 'default' && { isDefault: true }),
          efforts:
            controls.effort && row.supportsEffort
              ? (row.supportedEffortLevels ?? []).map((id) => ({ id, description: '' }))
              : [],
        });
      }
      const nativeDefault = models.get('default');
      return {
        controls,
        models: [...models.values()],
        ...(nativeDefault && { current: { model: nativeDefault.id } }),
      };
    } catch {
      throw new PierError('model_catalog_unavailable', '暂时无法从原生客户端读取可用模型。', 502);
    } finally {
      clearTimeout(timeout);
      abortController.abort();
      native?.close();
    }
  }

  return (cwd: string) => {
    const cached = catalogs.get(cwd);
    if (cached) return cached;
    const read = discover(cwd).catch((error: unknown) => {
      if (catalogs.get(cwd) === read) catalogs.delete(cwd);
      throw error;
    });
    catalogs.set(cwd, read);
    return read;
  };
}
