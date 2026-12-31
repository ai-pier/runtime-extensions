import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { codexTurnEnd } from '@ai-pier/codex-runtime/protocol';
import { z } from 'zod';
import { PierError, validateQuestionResponse } from '@ai-pier/core';
import type { PendingQuestion, QuestionResponse } from '@ai-pier/core';
import { answerItem, questionSchema, questionCard } from '../../question-answers.ts';
import { liveRequests } from './approvals.ts';
import { argumentsOf, objectValue } from './legacy-tools.ts';
import { decode, type FullThread } from './protocol.ts';
import type { CodexRpc } from './transport.ts';

type Item = FullThread['turns'][number]['items'][number];
const label = z.string().refine((s) => !!s.trim());
const questions = z
  .array(
    z.object({
      title: label,
      options: z
        .array(label)
        .nullish()
        .transform((options) => options ?? undefined),
    }),
  )
  .min(1);
const asyncTool = 'request_user_input_async';
const replyStart = '<send_user_message_question_reply>';
const replyEnd = '</send_user_message_question_reply>';
const replies = z
  .array(z.object({ questionItemId: label, question: z.string(), answer: label }))
  .min(1);

export function parseAsyncQuestions(record: Readonly<Record<string, unknown>>) {
  if (record.delivery !== 'async' || !Array.isArray(record.questions) || !record.questions.length) {
    return;
  }
  return questions.safeParse(record.questions).data;
}

export function asyncQuestions(item: Item) {
  if (item.type !== 'agentMessage') return;
  return parseAsyncQuestions(item);
}

/**
 * Single source of truth for classifying `agent_message` rollout events vs RPC `agentMessage` items:
 * - `request_user_input_async` carries `delivery: 'async'` with structured `questions` and
 *   occupies a tool/question slot rather than a chat message slot.
 * - `send_message_to_user_async` carries `delivery: 'async'` without `questions` and projects
 *   as an ordinary RPC `agentMessage` occupying a chat message slot.
 */
export function isAsyncQuestionEvent(payload: Record<string, unknown>): boolean {
  return payload.type === 'agent_message' && parseAsyncQuestions(payload) !== undefined;
}

export function isChatAgentEvent(payload: Record<string, unknown>): boolean {
  return payload.type === 'agent_message' && !isAsyncQuestionEvent(payload);
}

export function isChatAgentItem(item: Item): boolean {
  return item.type === 'agentMessage' && asyncQuestions(item) === undefined;
}

export function questionReplies(text: string) {
  if (!text.startsWith(replyStart) || !text.endsWith(replyEnd)) return;
  try {
    return replies.safeParse(JSON.parse(text.slice(replyStart.length, -replyEnd.length))).data;
  } catch {
    return;
  }
}

function asyncQuestionId(source: string, index: number) {
  return JSON.stringify([asyncTool, source, index]);
}

export function asyncReplyItems(items: Item[], responses: z.infer<typeof replies>) {
  const byId = new Map<string, z.infer<typeof questions>[number]>();
  for (const item of items) {
    const prompts = asyncQuestions(item);
    if (!prompts) continue;
    const source = typeof item.sourceMessageId === 'string' ? item.sourceMessageId : item.id;
    if (prompts.length === 1) byId.set(source, prompts[0]);
    prompts.forEach((prompt, index) => byId.set(asyncQuestionId(source, index), prompt));
  }
  return responses.map(({ questionItemId, question, answer }) => {
    const prompt = byId.get(questionItemId);
    return answerItem({ question: prompt?.title ?? question, options: prompt?.options }, [answer]);
  });
}

const inputQuestions = z.object({
  questions: z
    .array(questionSchema.extend({ id: label, isSecret: z.literal(false).optional() }))
    .min(1),
});
const values = z.array(label);
const inputResult = z.object({
  answers: z.record(
    z.string(),
    z.union([values, z.object({ answers: values }).transform((v) => v.answers)]),
  ),
});

export function inputAnswers(item: Item) {
  const input = inputQuestions.safeParse(argumentsOf(item.arguments)).data;
  if (!input) return;
  const ids = new Set(input.questions.map((q) => q.id));
  if (ids.size !== input.questions.length) return;
  const output = argumentsOf(item.contentItems);
  const candidates = Array.isArray(output)
    ? output.flatMap((part) => {
        const block = objectValue(part);
        return block?.type === 'text' || block?.type === 'input_text' || block?.type === 'inputText'
          ? [argumentsOf(block.text)]
          : [];
      })
    : [output];
  for (const candidate of candidates) {
    const result = inputResult.safeParse(candidate).data;
    if (!result || Object.keys(result.answers).some((id) => !ids.has(id))) continue;
    return questionCard(
      input.questions.map((q) =>
        answerItem(q, Object.hasOwn(result.answers, q.id) ? result.answers[q.id] : undefined),
      ),
    );
  }
}

// Legacy history generates new chat IDs. Pair the ordered structured questions with their
// underlying tool calls only when both projections agree, including repeated identical prompts.
export function legacyQuestionIds(items: Item[], calls: Item[]) {
  const prompts = items.filter((item) => asyncQuestions(item));
  const tools = calls.filter((item) => item.tool === asyncTool);
  const ids = new Map<string, string>();
  if (!prompts.length || prompts.length !== tools.length) return ids;
  for (const [i, prompt] of prompts.entries()) {
    const call = tools[i];
    const args = z.object({ questions }).safeParse(call.arguments);
    if (
      !args.success ||
      JSON.stringify(args.data.questions) !== JSON.stringify(asyncQuestions(prompt))
    )
      return new Map<string, string>();
    ids.set(prompt.id, call.id);
  }
  return ids;
}

function key(...fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('base64url');
}

export function asyncCards(thread: FullThread, turnId: string): PendingQuestion[] {
  const turn = thread.turns.find((t) => t.id === turnId && t.status === 'inProgress');
  if (!turn) return [];
  const answered = new Set<string>();
  for (const item of turn.items) {
    if (item.type !== 'userMessage' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (typeof part?.text !== 'string') continue;
      for (const reply of questionReplies(part.text) ?? []) answered.add(reply.questionItemId);
    }
  }
  const cards = new Map<string, PendingQuestion>();
  for (const item of turn.items) {
    const prompts = asyncQuestions(item);
    if (!prompts) continue;
    const source = typeof item.sourceMessageId === 'string' ? item.sourceMessageId : item.id;
    if (answered.has(source) || (thread.historyMode === 'legacy' && /^item-\d+$/.test(source)))
      continue;
    for (const [index, prompt] of prompts.entries()) {
      const id = asyncQuestionId(source, index);
      if (answered.has(id) || Buffer.byteLength(id) > 512) continue;
      const options = prompt.options?.map((label) => ({ label, value: label }));
      cards.set(id, {
        key: key(thread.id, turnId, id, prompt),
        turnId,
        blocking: false,
        skip: 'local',
        questions: [
          { id, title: prompt.title, allowCustom: true, ...(options?.length && { options }) },
        ],
      });
    }
  }
  return [...cards.values()];
}

export async function answerAsync(
  rpc: CodexRpc,
  threadId: string,
  turnId: string,
  pending: PendingQuestion | undefined,
  response: QuestionResponse,
  requestId: string,
) {
  const {
    questions: [question],
  } = validateQuestionResponse(pending, response);
  if (response.action !== 'submit')
    throw new PierError('invalid_request', '异步问题只可在本地跳过。', 400);
  // Match Codex AnsweredQuestion's single-line, UTF-8 byte-bounded title.
  const title = new StringDecoder()
    .write(Buffer.from(question.title).subarray(0, 512))
    .replace(/[\r\n]/g, ' ');
  const reply = {
    answer: response.answers[question.id][0],
    question: title,
    questionItemId: question.id,
  };
  const text = [replyStart, JSON.stringify([reply]), replyEnd].join('\n');
  const result = await rpc.request('turn/steer', {
    threadId,
    expectedTurnId: turnId,
    clientUserMessageId: requestId,
    input: [{ type: 'text', text, text_elements: [] }],
  });
  decode(z.object({ turnId: z.literal(turnId) }), result, 'turn/steer');
}

const request = z.object({
  id: z.union([z.string(), z.number().int()]),
  method: z.literal('item/tool/requestUserInput'),
  params: z.object({
    threadId: z.string(),
    turnId: z.string(),
    itemId: z.string(),
    isBlocking: z.boolean().default(true),
    questions: z
      .array(
        z.object({
          id: label,
          question: label,
          isSecret: z.literal(false),
          isOther: z.boolean(),
          options: z.array(z.object({ label, description: z.string().optional() })).nullish(),
        }),
      )
      .min(1),
  }),
});

type InputRequest = z.infer<typeof request>;
const outstanding = new WeakMap<CodexRpc, Map<string | number, InputRequest>>();

export function hasOutstandingInputs(rpc: CodexRpc): boolean {
  return (outstanding.get(rpc)?.size ?? 0) > 0;
}

export function hasOutstandingInputsForThread(rpc: CodexRpc, threadId: string): boolean {
  const inputs = outstanding.get(rpc);
  if (!inputs || inputs.size === 0) return false;
  for (const req of inputs.values()) {
    if (req.params.threadId === threadId) return true;
  }
  return false;
}

/** A stdio owner receives requests directly. Rejoining it on each read would replay
 * those requests into its own change stream and continuously trigger more reads. */
export function observeInputs(rpc: CodexRpc) {
  if (rpc.openObserver || !rpc.observe || !rpc.respond || outstanding.has(rpc)) return;
  const inputs = new Map<string | number, InputRequest>();
  outstanding.set(rpc, inputs);
  rpc.observe((frame) => {
    if (frame === null) return inputs.clear();
    const { method, params } = frame as {
      method: string;
      params?: { threadId?: string; requestId?: number | string };
    };
    if (method === 'item/tool/requestUserInput') {
      const parsed = request.safeParse(frame);
      if (parsed.success) inputs.set(parsed.data.id, parsed.data);
    } else if (method === 'serverRequest/resolved' && params?.requestId != null) {
      if (inputs.get(params.requestId)?.params.threadId === params.threadId)
        inputs.delete(params.requestId);
    } else if (inputs.size) {
      const end = codexTurnEnd(method, params);
      if (end || method === 'thread/closed') {
        for (const [id, { params: p }] of inputs)
          if (p.threadId === params?.threadId && (!end || p.turnId === end.turnId))
            inputs.delete(id);
      }
    }
  });
}

function inputCard(frame: unknown, thread: FullThread) {
  const parsed = request.safeParse(frame);
  if (!parsed.success) return;
  const { params, id, method } = parsed.data;
  if (
    params.threadId !== thread.id ||
    !thread.turns.some((t) => t.id === params.turnId && t.status === 'inProgress')
  )
    return;
  if (new Set(params.questions.map((q) => q.id)).size !== params.questions.length) return;
  const card: PendingQuestion = {
    key: key(method, id, params),
    turnId: params.turnId,
    blocking: params.isBlocking,
    skip: params.isBlocking ? 'none' : 'decline',
    questions: params.questions.map((q) => ({
      id: q.id,
      title: q.question,
      allowCustom: q.isOther || !q.options?.length,
      ...(q.options?.length && { options: q.options.map((opt) => ({ ...opt, value: opt.label })) }),
    })),
  };
  return { id, card };
}

export function liveQuestions(rpc: CodexRpc, thread: FullThread, response?: QuestionResponse) {
  return liveRequests(
    rpc,
    thread,
    inputCard,
    response && {
      key: response.key,
      result(card) {
        validateQuestionResponse(card, response);
        if (response.action === 'skip') return { answers: {} };
        return {
          answers: Object.fromEntries(
            Object.entries(response.answers).map(([id, answers]) => [id, { answers }]),
          ),
        };
      },
    },
    outstanding.get(rpc),
  );
}
