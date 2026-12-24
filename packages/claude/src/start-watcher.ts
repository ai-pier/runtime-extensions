import { channel } from 'node:diagnostics_channel';
import { mkdir } from 'node:fs/promises';
import { PierError, agentName, type Agent, type Receipt } from '@ai-pier/core';
import {
  createProjectWatcher,
  resolveProjectDirectory,
  toWatchFailure,
  type ProjectWatcher,
} from './project-watch.ts';
import { turnReceipt, type NativeLaunch } from './native-process.ts';
import type { Turn } from './continuation-settle.ts';

export interface StartWatcherHandle {
  attach(onChange: () => void, onError: (error: unknown) => void): void;
  close(): void;
}

/**
 * Watches only the single encoded project directory (`<profile>/projects/<encoded cwd>`)
 * for first-turn transcript creation during `create` and `fork`. Buffers early watcher
 * errors until the continuation loop attaches, and closes idempotently on admission or abort.
 */
export async function prepareStartWatcher(
  launch: NativeLaunch,
  cwd: string,
): Promise<StartWatcherHandle> {
  const profile = launch.env.CLAUDE_CONFIG_DIR;
  if (!profile) throw new Error('The native profile is required to observe the new session');
  let watcher: ProjectWatcher | undefined;
  let closed = false;
  let onChange: (() => void) | undefined;
  let onError: ((error: unknown) => void) | undefined;
  let earlyError: unknown;
  let hasEarlyError = false;
  try {
    const projectDir = await resolveProjectDirectory(profile, cwd);
    await mkdir(projectDir, { recursive: true, mode: 0o700 });
    if (launch.isClosed?.()) {
      throw new PierError('runtime_unavailable', `${agentName(launch.agent)} 适配器已关闭。`, 503);
    }
    const createWatcher = launch.watchFactory ?? createProjectWatcher;
    watcher = createWatcher(projectDir, () => {
      if (!closed) onChange?.();
    });
    watcher.on('error', (error) => {
      if (closed) return;
      const mapped = toWatchFailure(error);
      if (onError) onError(mapped);
      else {
        earlyError = mapped;
        hasEarlyError = true;
      }
    });
  } catch (error) {
    watcher?.close();
    throw toWatchFailure(error);
  }
  return {
    attach(changeHandler, errorHandler) {
      if (closed) return;
      onChange = changeHandler;
      onError = errorHandler;
      if (hasEarlyError) {
        hasEarlyError = false;
        errorHandler(earlyError);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      onChange = undefined;
      onError = undefined;
      watcher?.close();
    },
  };
}

export async function confirmStartTranscript(params: {
  current: Turn;
  isClosing: () => boolean;
  isActive: (turn: Turn) => boolean;
  getNativeId: () => string;
  startWatcher?: StartWatcherHandle;
  onChanged?: () => void;
  onFatal: (error: unknown) => void;
}) {
  const { current, isClosing, isActive, getNativeId, startWatcher, onChanged, onFatal } = params;
  if (!current.initialized || current.settled || current.root.accepted || isClosing()) return;
  if (current.checking) {
    current.recheck = true;
    return;
  }
  current.checking = true;
  try {
    const confirmed = await current.root.confirm(undefined);
    if (!confirmed || isClosing() || !isActive(current) || current.settled || current.root.accepted)
      return;
    startWatcher?.close();
    if (!current.root.id) {
      current.inputs.delete('');
      current.root.id = confirmed.id;
      current.inputs.set(confirmed.id, current.root);
    }
    current.root.accepted = true;
    const receipt: Receipt = {
      ...turnReceipt(getNativeId(), confirmed),
      ...(current.root.requestId && { clientMessageId: current.root.requestId }),
    };
    current.root.onAdmitted?.(receipt);
    onChanged?.();
  } catch (error) {
    if (!(error instanceof PierError && error.code === 'session_not_found')) {
      onFatal(error);
    }
  } finally {
    current.checking = false;
    if (current.recheck && !current.root.accepted && !current.settled && !isClosing()) {
      current.recheck = false;
      void confirmStartTranscript(params);
    }
  }
}

export function probeResumeAdmission(params: {
  agent: Agent;
  current: Turn;
  trigger: 'stream' | 'assistant';
  isClosing: () => boolean;
  isActive: (turn: Turn) => boolean;
  acknowledge: (turn: Turn, id: string) => void;
}) {
  const { agent, current, trigger, isClosing, isActive, acknowledge } = params;
  if (!current.initialized || current.settled || current.root.accepted || current.probed[trigger])
    return;
  current.probed[trigger] = true;
  void Promise.resolve()
    .then(() => current.root.confirm(undefined))
    .then(
      (confirmed) => {
        if (!confirmed || isClosing() || !isActive(current) || current.settled) return;
        acknowledge(current, current.root.id);
      },
      (error) => {
        channel('ai-pier.claude.native').publish({
          agent,
          stage: 'probe-admission',
          code: error instanceof PierError ? error.code : 'history_unavailable',
        });
      },
    );
}
