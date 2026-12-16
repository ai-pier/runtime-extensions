import { randomUUID } from 'node:crypto';
import {
  PierError,
  type PendingQuestion,
  type Question,
  type QuestionResponse,
} from '@ai-pier/core';
import { z } from 'zod';

const text = z.string().min(1);
const choices = z.array(text).min(1);
const titled = z
  .array(z.object({ const: text, title: text, description: z.string().optional() }))
  .min(1);
const field = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  type: z.enum(['string', 'array', 'boolean', 'number', 'integer']),
  enum: choices.optional(),
  oneOf: titled.optional(),
  items: z
    .object({
      type: z.literal('string').optional(),
      enum: choices.optional(),
      anyOf: titled.optional(),
    })
    .optional(),
  minItems: z.number().optional(),
  maxItems: z.number().optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
});
const form = z.object({
  mode: z.literal('form'),
  message: z.string(),
  requestedSchema: z.object({
    type: z.literal('object'),
    properties: z.record(text, field),
    required: z.array(text).default([]),
  }),
});

function optionsFor(input: z.infer<typeof field>) {
  if (input.type === 'boolean') {
    return [
      { value: 'true', label: '是' },
      { value: 'false', label: '否' },
    ];
  }
  const values = input.type === 'array' ? input.items?.enum : input.enum;
  const labels = input.type === 'array' ? input.items?.anyOf : input.oneOf;
  return (
    labels?.map(({ const: value, title: label, description }) => ({
      value,
      label,
      ...(description && { description }),
    })) ?? values?.map((value) => ({ value, label: value }))
  );
}

export interface AgyQuestion {
  card: PendingQuestion;
  fields: Record<string, z.infer<typeof field>>;
}

export function parseAgyQuestion(params: unknown, turnId: string): AgyQuestion | undefined {
  const result = form.safeParse(params);
  if (!result.success) return;
  const { properties: fields, required } = result.data.requestedSchema;
  if (required.some((id) => !Object.hasOwn(fields, id))) return;
  const questions = new Map<string, Question>();
  for (const [id, input] of Object.entries(fields)) {
    const options = optionsFor(input);
    if (input.type === 'array' && !options) return;
    questions.set(id, {
      id,
      title: input.title || input.description || result.data.message || id,
      ...(options && { options }),
      allowCustom: !options,
      ...(input.type === 'array' && { multiple: true }),
      required: required.includes(id),
    });
  }
  if (!questions.size) return;
  // Agy exposes a choice and its write-in as separate, optional q1 / q1_other fields.
  for (const [id, question] of questions) {
    if (!/^q\d+$/.test(id) || !question.options || question.required) continue;
    const other = questions.get(id + '_other');
    if (!other?.allowCustom || other.required || fields[other.id].type !== 'string') continue;
    if (fields[id].type !== 'string' && fields[id].type !== 'array') continue;
    question.allowCustom = true;
    question.customId = other.id;
    questions.delete(other.id);
  }
  return {
    card: {
      key: randomUUID(),
      turnId,
      blocking: true,
      skip: 'decline',
      questions: [...questions.values()],
    },
    fields,
  };
}

function checkRange(value: number, min = -Infinity, max = Infinity) {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new PierError('invalid_request', '回答超出 Agy CLI 允许的范围。', 400);
  }
}

export function agyQuestionResult({ fields }: AgyQuestion, response: QuestionResponse) {
  if (response.action === 'skip') return { action: 'decline' };
  const content = new Map<string, unknown>();
  for (const [id, values] of Object.entries(response.answers)) {
    const input = fields[id];
    if (input.type === 'number' || input.type === 'integer') {
      const value = Number(values[0]);
      checkRange(value, input.minimum, input.maximum);
      if (input.type === 'integer' && !Number.isSafeInteger(value)) {
        throw new PierError('invalid_request', '请填写有效的整数。', 400);
      }
      content.set(id, value);
    } else if (input.type === 'boolean') {
      content.set(id, values[0] === 'true');
    } else if (input.type === 'array') {
      checkRange(values.length, input.minItems, input.maxItems);
      content.set(id, values);
    } else {
      checkRange([...values[0]].length, input.minLength, input.maxLength);
      content.set(id, values[0]);
    }
  }
  return { action: 'accept', content: Object.fromEntries(content) };
}
