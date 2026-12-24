import type {
  NativeSession,
  NativeStreamUpdate,
  Receipt,
  ReplyImage,
  ReplySettings,
  TurnSummary,
} from '@ai-pier/core';
import { openNativeContinuation } from './continuation.ts';
import { reportNativeError, type NativeLaunch } from './native-process.ts';
import { prepareStartWatcher } from './start-watcher.ts';

/**
 * Standalone first-turn launcher backed by the unified continuation transport.
 * Resolves on admission while keeping the child process draining in the background,
 * and closes the writer once the turn completes so standalone callers never leak children.
 */
export async function startClaude(
  launch: NativeLaunch,
  session: NativeSession,
  text: string,
  images: readonly ReplyImage[],
  confirm: (failed?: boolean) => Promise<TurnSummary | undefined>,
  settings?: ReplySettings,
  requestId?: string,
  onStream?: (event: NativeStreamUpdate) => void,
  onClose?: () => void | Promise<void>,
): Promise<Receipt> {
  const startWatcher = await prepareStartWatcher(launch, session.cwd);
  let writer: ReturnType<typeof openNativeContinuation>;
  try {
    writer = openNativeContinuation(launch, session, settings, () => onClose?.(), undefined, {
      mode: { kind: 'create' },
      startWatcher,
    });
  } catch (error) {
    startWatcher.close();
    await onClose?.();
    throw error;
  }
  return new Promise<Receipt>((resolve, reject) => {
    let settled = false;
    const admit = (receipt: Receipt) => {
      if (settled) return;
      settled = true;
      resolve(receipt);
    };
    void writer.send(text, images, requestId, onStream, confirm, undefined, admit).then(
      async (receipt) => {
        admit(receipt);
        await writer.close();
      },
      (error) => {
        if (settled) reportNativeError('start-drain', error);
        else {
          settled = true;
          reject(error);
        }
      },
    );
  });
}

export async function forkClaude(
  launch: NativeLaunch,
  sourceSession: NativeSession,
  forkedNativeId: string,
  text: string,
  images: readonly ReplyImage[],
  confirm: (actualNativeId: string, failed?: boolean) => Promise<TurnSummary | undefined>,
  options: {
    settings?: ReplySettings;
    requestId?: string;
    onForkedId?(actualNativeId: string): void;
    onStream?(actualNativeId: string, event: NativeStreamUpdate): void;
    onClose?(): void | Promise<void>;
  } = {},
): Promise<Receipt> {
  const { settings, requestId, onForkedId, onStream, onClose } = options;
  const startWatcher = await prepareStartWatcher(launch, sourceSession.cwd);
  let actualNativeId = forkedNativeId;
  let writer: ReturnType<typeof openNativeContinuation>;
  try {
    writer = openNativeContinuation(
      launch,
      { nativeId: forkedNativeId, cwd: sourceSession.cwd, title: '', updatedAt: '' },
      settings,
      () => onClose?.(),
      undefined,
      {
        mode: { kind: 'fork', sourceNativeId: sourceSession.nativeId },
        startWatcher,
        onSessionId(nextId) {
          actualNativeId = nextId;
          onForkedId?.(nextId);
        },
      },
    );
  } catch (error) {
    startWatcher.close();
    await onClose?.();
    throw error;
  }
  return new Promise<Receipt>((resolve, reject) => {
    let settled = false;
    const admit = (receipt: Receipt) => {
      if (settled) return;
      settled = true;
      resolve(receipt);
    };
    void writer
      .send(
        text,
        images,
        requestId,
        onStream && ((update) => onStream(actualNativeId, update)),
        (failed) => confirm(actualNativeId, failed),
        undefined,
        admit,
      )
      .then(
        async (receipt) => {
          admit(receipt);
          await writer.close();
        },
        (error) => {
          if (settled) reportNativeError('fork-drain', error);
          else {
            settled = true;
            reject(error);
          }
        },
      );
  });
}
