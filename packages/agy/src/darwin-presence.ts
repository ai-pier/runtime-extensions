import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const PRESENCE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
export const PRESENCE_LOCK_FILE_PATTERN = /^([A-Za-z0-9][A-Za-z0-9_-]{0,95})\.lock$/;

const DEFAULT_PERL_PATH = '/usr/bin/perl';
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const MIN_OUTPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES_CAP = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

const diagnostics = channel('ai-pier.agy.observation');

export const DARWIN_PRESENCE_PROBE_SCRIPT = String.raw`
use strict;
use warnings;
use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK LOCK_SH LOCK_NB);
use Errno qw(ENOENT EWOULDBLOCK EAGAIN);
my $directory = shift @ARGV;
die "MISSING_DIR\n" unless defined $directory && length $directory;
while (defined(my $id = <STDIN>)) {
  $id =~ s/\r?\n\z//;
  next unless $id =~ /\A[A-Za-z0-9][A-Za-z0-9_-]{0,95}\z/;
  my $file;
  if (!sysopen($file, "$directory/$id.lock", O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) {
    next if $! == ENOENT;
    print STDERR "OPEN_ERR $id\n";
    next;
  }
  if (!-f $file) {
    close $file;
    print STDERR "NOT_FILE $id\n";
    next;
  }
  if (!flock($file, LOCK_SH | LOCK_NB)) {
    if ($! == EWOULDBLOCK || $! == EAGAIN) {
      print "$id\n";
    } else {
      print STDERR "FLOCK_ERR $id\n";
    }
  }
  close $file;
}
`;

export class PresenceProbeError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PresenceProbeError';
    this.code = code;
  }
}

export interface DarwinPresenceProbeOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  perlPath?: string;
  script?: string;
  signal?: AbortSignal;
}

export interface DarwinPresenceProbeResult {
  held: Set<string>;
  failedIds: Set<string>;
  unknownFailure: boolean;
  candidateCount: number;
  probed: boolean;
}

export interface PerlPresenceProbeOutcome {
  held: Set<string>;
  failedIds: Set<string>;
  unknownFailure: boolean;
}

export function normalizePresenceIds(nativeIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of nativeIds) {
    if (PRESENCE_SESSION_ID_PATTERN.test(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/**
 * Enumerate valid regular `<sessionId>.lock` files inside `<profile>/presence`.
 * Explicitly rejects symlinks, directories, FIFOs, and sockets.
 * Missing directory (`ENOENT`) yields an empty set; permission or I/O failures
 * publish structured diagnostics and throw so callers never cache an untrusted empty snapshot.
 */
export async function listPresenceCandidates(profile: string): Promise<Set<string>> {
  const directory = join(profile, 'presence');
  const startedAt = performance.now();
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    const candidates = new Set<string>();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = PRESENCE_LOCK_FILE_PATTERN.exec(entry.name);
      if (match) candidates.add(match[1]);
    }
    return candidates;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unavailable';
    if (code === 'ENOENT') return new Set();
    diagnostics.publish({
      stage: 'presence-lock',
      event: 'error',
      code,
      candidateCount: 0,
      heldCount: 0,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    });
    throw new PresenceProbeError(code, 'Failed to enumerate presence lock directory', {
      cause: error,
    });
  }
}

function parseStderrDiagnostics(
  stderrText: string,
  candidateSet: ReadonlySet<string>,
  durationMs: number,
): { failedIds: Set<string>; unknownFailure: boolean } {
  const failedIds = new Set<string>();
  let unknownFailure = false;
  if (!stderrText) return { failedIds, unknownFailure };
  const codes = new Set<string>();
  for (const rawLine of stderrText.split('\n')) {
    const token = rawLine.trim();
    if (!token) continue;
    const match = /^(OPEN_ERR|NOT_FILE|FLOCK_ERR)(?:\s+(\S+))?$/.exec(token);
    if (match) {
      codes.add(match[1]);
      const id = match[2];
      if (id && candidateSet.has(id)) {
        failedIds.add(id);
      } else {
        unknownFailure = true;
      }
    } else {
      codes.add('STDERR');
      unknownFailure = true;
    }
  }
  for (const code of codes) {
    diagnostics.publish({
      stage: 'presence-lock',
      event: 'error',
      code,
      candidateCount: candidateSet.size,
      heldCount: 0,
      durationMs,
    });
  }
  return { failedIds, unknownFailure };
}

/**
 * Probe BSD flock presence locks in a single `/usr/bin/perl` invocation by streaming
 * candidate session IDs over stdin (no shell, no argv chunking), returning both held
 * lock IDs and any per-ID/unknown probe failures so strict callers can fail closed.
 */
export async function probePresenceLocksWithPerlDetailed(
  directory: string,
  candidateIds: readonly string[],
  options: DarwinPresenceProbeOptions = {},
): Promise<PerlPresenceProbeOutcome> {
  const candidates = normalizePresenceIds(candidateIds);
  if (!candidates.length) {
    return { held: new Set(), failedIds: new Set(), unknownFailure: false };
  }

  if (options.signal?.aborted) {
    throw new PresenceProbeError('ABORTED', 'Presence lock probe was aborted');
  }

  const candidateSet = new Set(candidates);
  const perlPath = options.perlPath ?? DEFAULT_PERL_PATH;
  const script = options.script ?? DARWIN_PRESENCE_PROBE_SCRIPT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxOutputBytes =
    options.maxOutputBytes ??
    Math.min(MAX_OUTPUT_BYTES_CAP, Math.max(MIN_OUTPUT_BYTES, candidates.length * 128));
  const startedAt = performance.now();

  return new Promise<PerlPresenceProbeOutcome>((resolvePromise, rejectPromise) => {
    const child = spawn(perlPath, ['-e', script, directory], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let outputOverflow = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const killChild = () => {
      try {
        if (!child.killed) child.kill('SIGKILL');
      } catch {
        // Ignore ESRCH when process has already exited.
      }
    };

    const fail = (error: PresenceProbeError) => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      diagnostics.publish({
        stage: 'presence-lock',
        event: 'error',
        code: error.code,
        candidateCount: candidates.length,
        heldCount: 0,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      });
      rejectPromise(error);
    };

    const onAbort = () => {
      aborted = true;
      fail(new PresenceProbeError('ABORTED', 'Presence lock probe was aborted'));
    };

    let timer: NodeJS.Timeout | undefined = setTimeout(() => {
      timedOut = true;
      fail(new PresenceProbeError('ETIMEDOUT', 'Presence lock probe timed out'));
    }, timeoutMs);
    timer.unref();

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.once('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code ?? 'SPAWN_ERROR';
      fail(new PresenceProbeError(code, 'Failed to spawn presence lock probe', { cause: error }));
    });

    child.stdin.on('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      // Ignore EPIPE when the child exits early; close handler reports the exit status.
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') return;
      fail(
        new PresenceProbeError(code ?? 'STDIN_ERROR', 'Failed to write presence lock candidates', {
          cause: error,
        }),
      );
    });

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        outputOverflow = true;
        fail(new PresenceProbeError('EMSGSIZE', 'Presence lock probe output exceeded size limit'));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      if (timedOut || aborted || outputOverflow) return;
      if (code !== 0 || signal !== null) {
        const errCode = signal ? `SIGNAL_${signal}` : `EXIT_${code ?? 'UNKNOWN'}`;
        fail(new PresenceProbeError(errCode, 'Presence lock probe exited abnormally'));
        return;
      }

      const stderrText = Buffer.concat(stderrChunks).toString('utf8');
      const { failedIds, unknownFailure } = parseStderrDiagnostics(
        stderrText,
        candidateSet,
        durationMs,
      );

      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
      const held = new Set<string>();
      for (const rawLine of stdoutText.split('\n')) {
        const id = rawLine.trim();
        if (!id) continue;
        if (candidateSet.has(id)) {
          held.add(id);
        }
      }

      settled = true;
      cleanup();
      resolvePromise({ held, failedIds, unknownFailure });
    });

    child.stdin.end(`${candidates.join('\n')}\n`);
  });
}

/**
 * Probe BSD flock presence locks in a single `/usr/bin/perl` invocation by streaming
 * candidate session IDs over stdin (no shell, no argv chunking).
 */
export async function probePresenceLocksWithPerl(
  directory: string,
  candidateIds: readonly string[],
  options: DarwinPresenceProbeOptions = {},
): Promise<Set<string>> {
  return (await probePresenceLocksWithPerlDetailed(directory, candidateIds, options)).held;
}

/**
 * Direct macOS presence lock probe with directory pre-filtering and single-process Perl stdin batching.
 */
export async function probeDarwinPresenceLocks(
  profile: string,
  nativeIds: readonly string[],
  options: DarwinPresenceProbeOptions & { prelistedCandidates?: ReadonlySet<string> } = {},
): Promise<DarwinPresenceProbeResult> {
  const ids = normalizePresenceIds(nativeIds);
  if (!ids.length) {
    return {
      held: new Set(),
      failedIds: new Set(),
      unknownFailure: false,
      candidateCount: 0,
      probed: false,
    };
  }

  const candidates = options.prelistedCandidates ?? (await listPresenceCandidates(profile));
  if (!candidates.size) {
    return {
      held: new Set(),
      failedIds: new Set(),
      unknownFailure: false,
      candidateCount: 0,
      probed: false,
    };
  }

  const intersection = ids.filter((id) => candidates.has(id));
  if (!intersection.length) {
    return {
      held: new Set(),
      failedIds: new Set(),
      unknownFailure: false,
      candidateCount: candidates.size,
      probed: false,
    };
  }

  const outcome = await probePresenceLocksWithPerlDetailed(
    join(profile, 'presence'),
    intersection,
    options,
  );
  return { ...outcome, candidateCount: intersection.length, probed: true };
}
