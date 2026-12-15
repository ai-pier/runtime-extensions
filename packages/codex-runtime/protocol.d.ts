export type CodexToolStatus = 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';
export declare function codexTurnEnd(
  method: string,
  params: unknown,
):
  | {
      turnId: string;
      status: Exclude<CodexToolStatus, 'running'>;
      message?: string;
    }
  | undefined;
export declare function codexToolItem(
  item: unknown,
  notificationItemId?: string,
):
  | {
      kind: 'command';
      id: string;
      name: 'exec_command';
      status: CodexToolStatus;
      input: { command: unknown; cwd: unknown };
      output: unknown;
      exitCode: unknown;
    }
  | {
      kind: 'fileChange';
      id: string;
      name: 'apply_patch';
      status: CodexToolStatus;
      input: { changes: unknown };
      output: unknown;
    }
  | undefined;
