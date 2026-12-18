import { z } from 'zod';
import {
  PierError,
  validateQuestionResponse,
  type PendingQuestion,
  type QuestionResponse,
} from '@ai-pier/core';
import type { PiRpc } from './rpc.ts';
const requestSchema = z
  .object({
    id: z.string().min(1).max(128),
    method: z.enum(['select', 'confirm', 'input', 'editor']),
    title: z.string().max(16000).optional(),
    message: z.string().max(16000).optional(),
    options: z.array(z.string().min(1).max(16000)).max(100).optional(),
    timeout: z.number().nonnegative().max(2147483647).optional(),
  })
  .passthrough();
type Dialog = {
  request: z.infer<typeof requestSchema>;
  pending: PendingQuestion;
  expires?: number;
};

/** Extension dialogs are questions, never generic sandbox approvals. */
export class PiQuestions {
  private readonly dialogs = new Map<string, Dialog>();
  private readonly rpc: PiRpc;
  constructor(rpc: PiRpc) {
    this.rpc = rpc;
  }
  receive(event: Record<string, unknown>, turnId: string, receivedAt = Date.now()): boolean {
    if (!['select', 'confirm', 'input', 'editor'].includes(String(event.method))) return false;
    const parsed = requestSchema.safeParse(event);
    if (!parsed.success) throw new PierError('pi_protocol', 'Malformed extension dialog.', 502);
    const request = parsed.data;
    if (this.dialogs.has(request.id))
      throw new PierError('pi_protocol', 'Duplicate extension dialog ID.', 502);
    if (
      request.method === 'select' &&
      (!request.options?.length || new Set(request.options).size !== request.options.length)
    )
      throw new PierError('pi_protocol', 'Invalid extension select options.', 502);
    const key = `${turnId}:${request.id}`;
    const pending: PendingQuestion = {
      key,
      turnId,
      blocking: true,
      skip: 'decline',
      questions: [
        {
          id: request.id,
          title: [request.title, request.message].filter(Boolean).join('\n') || request.method,
          allowCustom: request.method === 'input' || request.method === 'editor',
          ...(request.method === 'select' && {
            options: request.options!.map((value) => ({ value, label: value })),
          }),
          ...(request.method === 'confirm' && {
            options: [
              { value: 'yes', label: 'Yes' },
              { value: 'no', label: 'No' },
            ],
          }),
        },
      ],
    };
    this.dialogs.set(request.id, {
      request,
      pending,
      ...(request.timeout !== undefined && { expires: receivedAt + request.timeout }),
    });
    return true;
  }
  list(): PendingQuestion[] {
    for (const [id, dialog] of this.dialogs)
      if (dialog.expires !== undefined && dialog.expires <= Date.now()) this.dialogs.delete(id);
    return [...this.dialogs.values()].map(({ pending }) => pending);
  }
  clear() {
    this.dialogs.clear();
  }
  async answer(response: QuestionResponse, turnId: string) {
    const pending = this.list().find(
      (question) => question.key === response.key && question.turnId === turnId,
    );
    validateQuestionResponse(pending, response);
    const dialog = [...this.dialogs.values()].find(
      ({ pending: item }) => item.key === response.key,
    );
    if (!dialog) throw new PierError('question_stale', 'Pi extension dialog expired.', 409);
    const fields =
      response.action === 'skip'
        ? { cancelled: true }
        : dialog.request.method === 'confirm'
          ? { confirmed: response.answers[dialog.request.id]?.[0] === 'yes' }
          : { value: response.answers[dialog.request.id]?.[0] };
    // Remove before sending: concurrent answers cannot answer the same request twice.
    this.dialogs.delete(dialog.request.id);
    await this.rpc.respond(dialog.request.id, fields);
  }
}
