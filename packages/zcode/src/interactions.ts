import { PierError, type Approval, type PendingQuestion } from '@ai-pier/core';
import { z } from 'zod';
import type { ConversationSnapshot, ZCodeInteraction } from './protocol.ts';

const permissionSchema = z.object({
  kind: z.literal('permission'),
  toolName: z.string(),
  summary: z.string(),
});
const questionSchema = z.object({
  kind: z.literal('userInput'),
  prompt: z.string(),
  freeText: z.boolean(),
  sensitive: z.boolean().optional(),
  options: z.array(z.object({ optionId: z.string(), label: z.string() })).optional(),
  questions: z
    .array(
      z.object({
        question: z.string(),
        header: z.string(),
        options: z.array(
          z.object({ value: z.string(), label: z.string(), description: z.string().optional() }),
        ),
        multiSelect: z.boolean().optional(),
      }),
    )
    .optional(),
});

function corrupt(): never {
  throw new PierError('zcode_protocol', 'Invalid native ZCode interaction payload.', 502);
}
export function projectApprovals(state?: ConversationSnapshot): Approval[] {
  return (state?.pendingInteractions ?? [])
    .filter((interaction) => interaction.kind === 'permission')
    .map((interaction) => {
      const parsed = permissionSchema.safeParse(interaction.payload);
      if (!parsed.success) corrupt();
      return {
        key: interaction.interactionId,
        title: parsed.data.toolName,
        description: parsed.data.summary,
        choices: ['accept', 'decline'],
      };
    });
}

export function projectQuestion(
  interaction: ZCodeInteraction,
  state: ConversationSnapshot,
): PendingQuestion | undefined {
  if (interaction.kind !== 'userInput') return;
  const parsed = questionSchema.safeParse(interaction.payload);
  if (!parsed.success) corrupt();
  const payload = parsed.data;
  // Secret-entry dialogs require a dedicated native UI; do not expose secrets through Pier drafts.
  if (payload.sensitive)
    throw new PierError(
      'zcode_interaction_unsupported',
      'Answer this sensitive dialog in ZCode.',
      409,
    );
  const turn = state.rows.window.findLast(
    (row) => row.kind === 'turnHeader' && row.state === 'running',
  );
  return {
    key: interaction.interactionId,
    turnId: turn?.turnId ?? state.sessionId,
    blocking: true,
    skip: 'decline',
    questions: payload.questions?.length
      ? payload.questions.map((question) => ({
          // Native AskUserQuestion answers are keyed by the unique question text,
          // not its short UI header.
          id: question.question,
          title: question.question,
          options: question.options,
          allowCustom: payload.freeText,
          multiple: question.multiSelect,
        }))
      : [
          {
            id: 'answer',
            title: payload.prompt,
            allowCustom: payload.freeText,
            options: payload.options?.map(({ optionId, label }) => ({ value: optionId, label })),
          },
        ],
  };
}
