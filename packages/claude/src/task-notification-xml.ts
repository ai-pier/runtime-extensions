import { Parser } from 'htmlparser2';

export interface NotificationEnvelope {
  taskId?: string;
  toolUseId?: string;
  status?: string;
}

/** Read only direct task-notification fields; nested result fields are ignored. */
export function parseTaskNotification(text: string): NotificationEnvelope[] {
  const results: NotificationEnvelope[] = [];
  let depth = 0;
  let rootDepth = -1;
  let field: 'task-id' | 'tool-use-id' | 'status' | undefined;
  let current: NotificationEnvelope | undefined;
  let buffer = '';
  const parser = new Parser(
    {
      onopentag(name) {
        depth += 1;
        if (depth === 1 && name === 'task-notification') {
          rootDepth = 1;
          current = {};
        } else if (depth === 2 && rootDepth === 1) {
          if (name === 'task-id' || name === 'tool-use-id' || name === 'status') {
            field = name;
            buffer = '';
          }
        }
      },
      ontext(value) {
        if (field) buffer += value;
      },
      onclosetag(name) {
        if (depth === 2 && field && current) {
          const value = buffer.trim();
          if (field === 'task-id' && value) current.taskId = value;
          if (field === 'tool-use-id' && value) current.toolUseId = value;
          if (field === 'status' && value) current.status = value.toLowerCase();
          field = undefined;
          buffer = '';
        }
        depth -= 1;
        if (depth === 0 && rootDepth === 1 && current) {
          if (current.taskId || current.toolUseId) results.push(current);
          current = undefined;
          rootDepth = -1;
        }
        if (name === 'task-notification' && depth === 0) rootDepth = -1;
      },
    },
    { xmlMode: true },
  );
  parser.end(text);
  return results;
}
