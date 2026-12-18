import { PierError } from '@ai-pier/core';
import { z } from 'zod';

/** Public ZCode 3.14.3 Protocol v1 / V4 wire 3. Only consumed display fields are retained. */
export const zcodeProtocol = { name: 'ZCode Protocol', version: 1, wireVersion: 3 } as const;
const id = z.string().min(1);
const integer = z.number().int().nonnegative();
export const notificationSchema = z.object({ method: id, params: z.unknown().optional() }).strict();
export const responseSchema = z.union([
  z.object({ id: z.string(), result: z.unknown() }).strict(),
  z
    .object({
      id: z.string(),
      error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }),
    })
    .strict(),
]);
export const capabilitiesSchema = z.object({ independentPlanState: z.boolean().optional() });
export const ackSchema = z.object({
  commandId: id,
  status: z.enum(['accepted', 'rejected', 'stale', 'duplicate', 'noop', 'failed']),
  reasonCode: z.string().optional(),
  message: z.string().optional(),
  revisionAtDecision: integer,
  result: z
    .object({
      type: id,
      sessionId: id.optional(),
      inputId: id.optional(),
      messageId: id.optional(),
    })
    .passthrough()
    .optional(),
});
export const subscribeSchema = z.object({
  ack: z.object({
    subscriptionId: id,
    mode: z.enum(['snapshot', 'resume']),
    logEpoch: id,
  }),
});
export const rowSchema = z
  .object({
    rowId: integer,
    kind: id,
    entityId: id.optional(),
    turnId: id.optional(),
    sourceCommandId: id.optional(),
    state: z.string().optional(),
    text: z.string().optional(),
    startedAt: z.number().optional(),
    endedAt: z.number().optional(),
  })
  .passthrough();
export type ConversationRow = z.infer<typeof rowSchema>;
export const interactionSchema = z.object({
  interactionId: id,
  kind: z.enum(['permission', 'userInput', 'workspaceHookReview']),
  anchorRowId: integer.nullable(),
  createdAt: z.number(),
  payload: z.object({ kind: id }).passthrough(),
});
export type ZCodeInteraction = z.infer<typeof interactionSchema>;
const controlSchema = z.object({
  phase: z.enum([
    'draft',
    'prewarming',
    'running',
    'completedSuccess',
    'completedInterrupted',
    'error',
  ]),
  canStop: z.boolean(),
  activeWorks: z.array(
    z.object({ kind: id, foregroundExecutionId: id.optional(), startedAt: z.number() }),
  ),
});
export const snapshotSchema = z.object({
  protocolVersion: z.literal(1),
  sessionId: id,
  logEpoch: id,
  seq: integer,
  revision: integer,
  control: controlSchema,
  pendingInteractions: z.array(interactionSchema),
  rows: z.object({
    window: z.array(rowSchema).max(10000),
    totalCount: integer,
    firstRowId: integer.nullable(),
  }),
});
export type ConversationSnapshot = z.infer<typeof snapshotSchema>;
export const deltaSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('row.appended'), row: rowSchema }),
  z.object({ op: z.literal('row.upserted'), row: rowSchema }),
  z.object({ op: z.literal('row.removed'), fromRowId: integer }),
  z.object({
    op: z.literal('row.delta'),
    rowId: integer,
    path: z.enum(['text', 'inputText', 'output.text', 'summaryText']),
    append: z.string(),
  }),
  z.object({
    op: z.literal('state.updated'),
    patch: z.object({
      revision: integer.optional(),
      control: controlSchema.optional(),
      pendingInteractions: z.array(interactionSchema).optional(),
    }),
  }),
  // These unrelated display domains are not requested as key deltas by this client.
  z.object({ op: z.literal('workflowRun.updated') }).passthrough(),
  z.object({ op: z.literal('workflowRun.removed') }).passthrough(),
]);
export const frameSchema = z.object({
  topic: id,
  subscriptionId: id,
  fromSeq: integer,
  toSeq: integer,
  sentAt: z.number(),
  payload: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('snapshot'), snapshot: snapshotSchema }),
    z.object({ kind: z.literal('deltas'), deltas: z.array(deltaSchema).max(10000) }),
  ]),
});
export type ConversationFrame = z.infer<typeof frameSchema>;
const outer = {
  wireVersion: z.literal(3),
  deliveryKind: z.enum(['initial', 'online', 'recovery']),
  logicalFrameId: id.max(256),
  logicalFrameOrdinal: integer.positive(),
  topic: id,
  subscriptionId: id,
};
export const wireSchema = z.discriminatedUnion('kind', [
  z.object({ ...outer, kind: z.literal('complete'), frame: frameSchema }).strict(),
  z
    .object({
      ...outer,
      kind: z.literal('fragment'),
      fragmentIndex: integer,
      fragmentCount: integer.positive().max(1024),
      logicalBytes: integer.positive().max(16 * 1024 * 1024),
      checksum: z.object({
        algorithm: z.literal('crc32'),
        value: z.string().regex(/^[a-f0-9]{8}$/),
      }),
      dataBase64: z.string().max(1024 * 1024),
    })
    .strict(),
]);
export type ConversationWire = z.infer<typeof wireSchema>;
export type InteractionAnswer = {
  action?: 'accept' | 'decline' | 'cancel';
  optionId?: string;
  freeText?: string;
  content?: Record<string, unknown>;
};
export const answerSchema = z
  .object({
    action: z.enum(['accept', 'decline', 'cancel']).optional(),
    optionId: id.optional(),
    freeText: z.string().optional(),
    content: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((answer) => Object.keys(answer).length > 0);

export function decode<T>(schema: z.ZodType<T>, value: unknown, stage: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new PierError('zcode_protocol', `Invalid ZCode ${stage}: ${parsed.error.message}`, 502);
  return parsed.data;
}
