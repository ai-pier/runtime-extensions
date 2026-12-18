import { spawn } from 'node:child_process';
import { once } from 'node:events';
import split from 'split2';
import { PierError } from '@ai-pier/core';
import { capabilitiesSchema, decode, notificationSchema, responseSchema } from './protocol.ts';

export interface ZCodeNotification {
  method: string;
  params?: unknown;
}
export interface ZCodeClient {
  readonly closed: boolean;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  observe(listener: (notification: ZCodeNotification) => void): () => void;
  observeClose(listener: (error: PierError) => void): () => void;
  close(): Promise<void>;
}
export interface ZCodeConnectionOptions {
  executable: string;
  env: Readonly<NodeJS.ProcessEnv>;
  cwd?: string;
  timeoutMs?: number;
}

/** Native LF NDJSON, not JSON-RPC 2.0. No CLI replacement, retry or permission bypass. */
export async function connectZCode(options: ZCodeConnectionOptions): Promise<ZCodeClient> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const child = spawn(options.executable, ['app-server'], {
    cwd: options.cwd,
    env: { ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const listeners = new Set<(frame: ZCodeNotification) => void>();
  const closeListeners = new Set<(error: PierError) => void>();
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: PierError) => void; timer: NodeJS.Timeout }
  >();
  let serial = 0;
  let closed = false;
  let closeError: PierError | undefined;
  let lastStdoutByte: number | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const lifetime = new AbortController();
  const exit = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const lines = split((line: string) => line, { maxLength: 1024 * 1024 });

  function fail(error: PierError) {
    if (closed) return;
    closed = true;
    closeError = error;
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    pending.clear();
    for (const listener of closeListeners) listener(error);
    listeners.clear();
    closeListeners.clear();
    lines.destroy();
    child.stdin.destroy();
    lifetime.abort(error);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 1000);
      killTimer.unref();
    }
  }
  child.on('error', (error) => {
    const code = 'code' in error ? String(error.code) : '';
    fail(
      new PierError(
        code === 'ENOENT' ? 'executable_unavailable' : 'zcode_disconnected',
        code === 'ENOENT'
          ? 'ZCode executable is unavailable.'
          : `ZCode process error: ${error.message}`,
        503,
      ),
    );
  });
  child.on('close', (code, signal) => {
    fail(new PierError('zcode_disconnected', `ZCode app-server exited (${code ?? signal}).`, 503));
    if (killTimer) clearTimeout(killTimer);
  });
  child.stdin.on('error', (error) =>
    fail(new PierError('zcode_disconnected', `ZCode input failed: ${error.message}`, 503)),
  );
  child.stdout.on('error', (error) =>
    fail(new PierError('zcode_disconnected', `ZCode output failed: ${error.message}`, 503)),
  );
  child.stdout.on('data', (chunk: Buffer) => {
    if (chunk.length) lastStdoutByte = chunk[chunk.length - 1];
  });
  child.stdout.on('end', () => {
    if (!closed && lastStdoutByte !== undefined && lastStdoutByte !== 0x0a)
      fail(new PierError('zcode_protocol', 'ZCode ended with an unterminated NDJSON record.', 502));
  });
  child.stderr.on('error', (error) =>
    fail(
      new PierError('zcode_disconnected', `ZCode diagnostic stream failed: ${error.message}`, 503),
    ),
  );
  // Drain without retaining or forwarding potentially secret provider diagnostics.
  child.stderr.resume();
  lines.on('error', (error: Error) =>
    fail(new PierError('zcode_protocol', `ZCode NDJSON framing failed: ${error.message}`, 502)),
  );
  lines.on('data', (line: string) => {
    try {
      if (!line.trim()) throw new PierError('zcode_protocol', 'Empty ZCode protocol record.', 502);
      const value: unknown = JSON.parse(line);
      const response = responseSchema.safeParse(value);
      if (response.success) {
        const call = pending.get(response.data.id);
        if (!call) throw new PierError('zcode_protocol', 'Unknown ZCode response identity.', 502);
        pending.delete(response.data.id);
        clearTimeout(call.timer);
        if ('error' in response.data) {
          call.reject(
            new PierError(
              'zcode_request_failed',
              `ZCode request failed (${response.data.error.code}): ${response.data.error.message}`,
              502,
            ),
          );
        } else call.resolve(response.data.result);
        return;
      }
      const frame = decode(notificationSchema, value, 'notification');
      for (const listener of listeners) listener(frame);
    } catch (error) {
      fail(
        error instanceof PierError
          ? error
          : new PierError(
              'zcode_protocol',
              `ZCode record processing failed: ${error instanceof Error ? error.message : String(error)}`,
              502,
            ),
      );
    }
  });
  child.stdout.pipe(lines);
  const client: ZCodeClient = {
    get closed() {
      return closed;
    },
    async request(method, params) {
      if (closed) throw closeError ?? new PierError('zcode_disconnected', 'ZCode is closed.', 503);
      if (pending.size >= 64)
        throw new PierError('zcode_budget_exceeded', 'Too many ZCode requests.', 429);
      const id = `zcode-${++serial}`;
      const line =
        JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }) + '\n';
      if (Buffer.byteLength(line) > 1024 * 1024)
        throw new PierError('zcode_budget_exceeded', 'ZCode request exceeded 1 MiB.', 413);
      const result = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          const error = new PierError('zcode_timeout', `ZCode ${method} timed out.`, 504);
          fail(error); // A timed-out write has unknown disposition; never replay it.
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
      });
      // Attach rejection before waiting on drain to avoid unhandled process-close rejection.
      const writing = (async () => {
        if (!child.stdin.write(line)) await once(child.stdin, 'drain', { signal: lifetime.signal });
      })();
      try {
        const [, response] = await Promise.all([writing, result]);
        return response;
      } catch (error) {
        if (error instanceof PierError) throw error;
        const failure = new PierError('zcode_disconnected', 'ZCode request transport failed.', 503);
        fail(failure);
        throw failure;
      }
    },
    observe(listener) {
      if (closed) throw closeError ?? new PierError('zcode_disconnected', 'ZCode is closed.', 503);
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    observeClose(listener) {
      if (closeError) listener(closeError);
      else closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    async close() {
      fail(new PierError('zcode_disconnected', 'ZCode adapter closed.', 503));
      try {
        await exit;
      } finally {
        if (killTimer) clearTimeout(killTimer);
      }
    },
  };
  try {
    decode(capabilitiesSchema, await client.request('runtime/capabilities'), 'capabilities');
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}
