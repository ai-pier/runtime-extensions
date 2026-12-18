import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import split from 'split2';
import { z } from 'zod';
import { probePiCli } from './cli.ts';

const recordSchema = z.object({ type: z.string().min(1) }).catchall(z.unknown());
const responseSchema = z.object({
  type: z.literal('response'),
  id: z.string().min(1),
  command: z.string().min(1),
  success: z.boolean(),
  data: z.record(z.string(), z.unknown()).optional(),
  error: z.string().optional(),
});

export interface PiRpc {
  request(
    type: string,
    fields?: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>>;
  /** Extension UI replies carry the native dialog ID and have no ordinary ACK. */
  respond(id: string, fields: Readonly<Record<string, unknown>>): Promise<void>;
  observe(listener: (event: Record<string, unknown> | null) => void): () => void;
  /** True only after a requested, unsignaled, error-free EOF exit with code zero. */
  readonly cleanlyClosed?: boolean;
  close(): Promise<void>;
}

export interface ConnectPiOptions {
  executable?: string;
  agentDir: string;
  sessionDir: string;
  cwd: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  sessionFile?: string;
  /** A catalog-only process cannot create a native history file. */
  ephemeral?: boolean;
  requestTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

interface Pending {
  command: string;
  resolve(data: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Thin native type/response/event transport, with one exact owned subprocess. */
export async function connectPi(options: ConnectPiOptions): Promise<PiRpc> {
  if (options.ephemeral && options.sessionFile)
    throw new PierError(
      'pi_launch_invalid',
      'Ephemeral and persisted session modes cannot be combined.',
    );
  const requestTimeout = options.requestTimeoutMs ?? 30_000;
  const shutdownTimeout = options.shutdownTimeoutMs ?? 5_000;
  if (
    !Number.isSafeInteger(requestTimeout) ||
    requestTimeout < 1 ||
    !Number.isSafeInteger(shutdownTimeout) ||
    shutdownTimeout < 1
  ) {
    throw new PierError('pi_launch_invalid', 'Pi deadlines must be positive integers.');
  }
  const launch = await probePiCli(options);
  const args = [
    ...launch.args,
    '--mode',
    'rpc',
    '--agent-dir',
    options.agentDir,
    '--session-dir',
    options.sessionDir,
  ];
  if (options.sessionFile) args.push('--session', options.sessionFile);
  if (options.ephemeral) args.push('--no-session');
  const child: ChildProcessWithoutNullStreams = spawn(launch.command, args, {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<string, Pending>();
  const listeners = new Set<(event: Record<string, unknown> | null) => void>();
  let failure: Error | undefined;
  let closing = false;
  let closed = false;
  let cleanlyClosed = false;
  let signaled = false;
  let closeTask: Promise<void> | undefined;
  let stderrBytes = 0;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveExit: () => void = () => {};
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  let writeTail = Promise.resolve();

  function rejectPending(error: Error): void {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  }

  function disconnect(error: Error): void {
    if (failure) return;
    failure = error;
    const errors: unknown[] = [error];
    for (const listener of [...listeners]) {
      try {
        listener(null);
      } catch (observerError) {
        errors.push(observerError);
      }
    }
    if (errors.length > 1)
      failure = new AggregateError(errors, 'Pi disconnected and an observer failed.');
    rejectPending(failure);
    listeners.clear();
  }

  function fatal(error: Error): void {
    disconnect(error);
    if (!closed) {
      signaled = true;
      child.kill('SIGTERM');
      killTimer ??= setTimeout(() => {
        if (!closed) child.kill('SIGKILL');
      }, shutdownTimeout);
      killTimer.unref();
    }
  }

  function publish(record: Record<string, unknown>): void {
    for (const listener of [...listeners]) {
      try {
        listener(record);
      } catch (error) {
        fatal(
          new PierError(
            'pi_observer_failed',
            `Pi observer failed: ${error instanceof Error ? error.message : String(error)}`,
            503,
          ),
        );
        return;
      }
    }
  }

  // split2's explicit LF matcher preserves U+2028/U+2029 inside JSON strings.
  // A final unterminated record is rejected rather than accepted as an ACK/event.
  let endsWithLf = true;
  child.stdout.on('data', (chunk: Buffer) => {
    if (chunk.length) endsWithLf = chunk[chunk.length - 1] === 10;
  });
  child.stdout.once('end', () => {
    if (!endsWithLf)
      fatal(
        new PierError(
          'pi_protocol_invalid',
          'Pi exited with an unterminated protocol record.',
          503,
        ),
      );
  });
  const reader = split(
    /\n/,
    (line: string) => {
      const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (!normalized) throw new Error('Empty Pi protocol record.');
      if (normalized.length > 8 * 1024 * 1024)
        throw new Error('Pi protocol record exceeds its limit.');
      return recordSchema.parse(JSON.parse(normalized));
    },
    { maxLength: 24 * 1024 * 1024 },
  );
  child.stdout.pipe(reader);
  reader.on('data', (record: Record<string, unknown>) => {
    if (failure) return;
    if (record.type !== 'response') {
      publish(record);
      return;
    }
    const parsed = responseSchema.safeParse(record);
    if (!parsed.success) {
      fatal(new PierError('pi_protocol_invalid', 'Malformed Pi command response.', 503));
      return;
    }
    const response = parsed.data;
    const request = pending.get(response.id);
    if (!request || request.command !== response.command) {
      fatal(
        new PierError(
          'pi_protocol_invalid',
          'Pi response does not match an outstanding command.',
          503,
        ),
      );
      return;
    }
    pending.delete(response.id);
    clearTimeout(request.timer);
    if (!response.success)
      request.reject(
        new PierError('pi_command_failed', response.error ?? `Pi ${response.command} failed.`, 502),
      );
    else request.resolve(response.data ?? {});
  });
  reader.once('error', (error: Error) =>
    fatal(new PierError('pi_protocol_invalid', `Invalid Pi JSONL: ${error.message}`, 503)),
  );
  child.stderr.on('data', (chunk: Buffer) => {
    // Drain continuously; stderr is diagnostic text, never protocol or public state.
    stderrBytes = Math.min(stderrBytes + chunk.length, Number.MAX_SAFE_INTEGER);
  });
  child.once('error', (error) => {
    disconnect(new PierError('pi_process_failed', `Cannot start Pi: ${error.message}`, 503));
  });
  child.stdin.on('error', (error: Error) => {
    if (closed) return;
    const issue = new PierError('pi_disconnected', `Pi stdin failed: ${error.message}`, 503);
    if (closing) disconnect(issue);
    else fatal(issue);
  });
  child.once('close', (code, signal) => {
    cleanlyClosed = closing && code === 0 && signal === null && !failure && !signaled;
    closed = true;
    if (killTimer) clearTimeout(killTimer);
    disconnect(
      new PierError(
        'pi_disconnected',
        `Pi exited (code=${String(code)}, signal=${String(signal)}, stderrBytes=${stderrBytes}).`,
        503,
      ),
    );
    resolveExit();
  });

  async function write(record: Record<string, unknown>): Promise<void> {
    if (failure) throw failure;
    if (closing || closed) throw new PierError('pi_disconnected', 'Pi transport is closed.', 503);
    const text = JSON.stringify(record) + '\n';
    // Serialize writes, and wait for the Writable callback (including backpressure).
    const task = writeTail.then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (failure) {
            reject(failure);
            return;
          }
          child.stdin.write(text, 'utf8', (error) => {
            if (error) {
              fatal(
                new PierError('pi_disconnected', `Cannot write Pi command: ${error.message}`, 503),
              );
              reject(failure ?? error);
            } else resolve();
          });
        }),
    );
    // The returned task is authoritative; the queue must not create an unhandled rejection.
    writeTail = task.then(
      () => {},
      (error: unknown) => {
        failure ??= error instanceof Error ? error : new Error(String(error));
      },
    );
    return task;
  }

  function validateFields(fields: Readonly<Record<string, unknown>>): void {
    if (Object.hasOwn(fields, 'type') || Object.hasOwn(fields, 'id'))
      throw new PierError('pi_command_invalid', 'Command fields cannot override type or ID.');
  }

  async function waitExit(milliseconds: number): Promise<boolean> {
    if (closed) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), milliseconds);
    });
    const result = await Promise.race([exited.then(() => true), expired]);
    if (timer) clearTimeout(timer);
    return result;
  }

  return {
    get cleanlyClosed() {
      return cleanlyClosed;
    },
    async request(type, fields = {}) {
      validateFields(fields);
      if (!type || type === 'extension_ui_response')
        throw new PierError('pi_command_invalid', 'Invalid ordinary Pi command type.');
      if (failure) throw failure;
      if (closing || closed) throw new PierError('pi_disconnected', 'Pi transport is closed.', 503);
      const id = randomUUID();
      const result = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(
          () =>
            fatal(
              new PierError(
                'pi_command_timeout',
                `Pi ${type} response deadline exceeded; delivery is unknown.`,
                504,
              ),
            ),
          requestTimeout,
        );
        pending.set(id, { command: type, resolve, reject, timer });
      });
      // Register correlation before writing, including a very fast child response.
      void write({ ...fields, type, id }).catch((error: unknown) => {
        const request = pending.get(id);
        if (request) {
          clearTimeout(request.timer);
          pending.delete(id);
          request.reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      return result;
    },
    async respond(id, fields) {
      validateFields(fields);
      if (!id) throw new PierError('pi_command_invalid', 'Extension dialog ID is required.');
      await write({ ...fields, type: 'extension_ui_response', id });
    },
    observe(listener) {
      if (failure) throw failure;
      if (closing || closed) throw new PierError('pi_disconnected', 'Pi transport is closed.', 503);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      closeTask ??= (async () => {
        closing = true;
        if (!closed) child.stdin.end();
        if (!(await waitExit(shutdownTimeout))) {
          signaled = true;
          child.kill('SIGTERM');
          if (!(await waitExit(shutdownTimeout))) {
            child.kill('SIGKILL');
            await exited;
          }
        }
        child.stdout.unpipe(reader);
        reader.destroy();
      })();
      return closeTask;
    },
  };
}
