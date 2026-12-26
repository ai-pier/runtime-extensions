import { z } from 'zod';
const text = z.string().min(1).max(256);
export const agyQuotaBucketSchema = z.object({
  id: text,
  name: text,
  description: z.string().max(4096).optional(),
  window: text,
  remaining_fraction: z.number().finite().min(0).max(1),
  reset_time: z.iso.datetime().optional(),
  disabled: z.boolean().optional(),
});
export const agyUsageSchema = z.object({
  conversation_id: z.literal(''),
  status: z.literal('SUCCESS'),
  num_turns: z.literal(0),
  command: z.object({
    name: z.literal('usage'),
    data: z.object({
      description: z.string().max(4096).optional(),
      groups: z
        .array(
          z.object({
            name: text,
            description: z.string().max(4096).optional(),
            buckets: z.array(agyQuotaBucketSchema).max(64),
          }),
        )
        .max(64),
    }),
  }),
});
