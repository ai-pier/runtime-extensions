import { z } from 'zod';
import { PierError, type ReplyModels, type ReplySettings } from '@ai-pier/core';
import type { PiRpc } from './rpc.ts';

const modelSchema = z
  .object({
    id: z.string().min(1),
    provider: z.string().min(1),
    name: z.string().min(1),
    reasoning: z.boolean(),
    input: z.array(z.enum(['text', 'image'])),
  })
  .passthrough();
const catalogSchema = z.object({ models: z.array(modelSchema).max(10000) });
export type PiModel = z.infer<typeof modelSchema>;
export const modelKey = (model: Pick<PiModel, 'provider' | 'id'>) =>
  `${model.provider}/${model.id}`;

export async function piModels(rpc: PiRpc): Promise<{ catalog: ReplyModels; models: PiModel[] }> {
  const result = catalogSchema.safeParse(await rpc.request('get_available_models'));
  if (!result.success) throw new PierError('pi_protocol', 'Invalid native model catalog.', 502);
  const seen = new Set<string>();
  for (const model of result.data.models) {
    if (seen.has(modelKey(model)))
      throw new PierError('pi_protocol', 'Duplicate native model.', 502);
    seen.add(modelKey(model));
  }
  return {
    models: result.data.models,
    catalog: {
      controls: { model: true, effort: true },
      models: result.data.models.map((model) => ({
        id: modelKey(model),
        name: model.name,
        acceptsImages: model.input.includes('image'),
        efforts: model.reasoning
          ? ['off', 'minimal', 'low', 'medium', 'high'].map((id) => ({ id, description: id }))
          : [],
      })),
    },
  };
}

export async function configurePi(
  rpc: PiRpc,
  settings: ReplySettings | undefined,
  hasImages: boolean,
) {
  if (settings?.permissionMode || (settings?.provider && settings.provider !== 'native'))
    throw new PierError(
      'reply_settings_invalid',
      'Pi supports only native providers and no permission modes.',
      400,
    );
  if (!settings?.model && !settings?.effort && !hasImages) return;
  const { models } = await piModels(rpc);
  const state = await rpc.request('get_state');
  const current = modelSchema.safeParse(state.model);
  const selected = settings?.model
    ? models.find((model) => modelKey(model) === settings.model)
    : current.success
      ? current.data
      : undefined;
  if (!selected) throw new PierError('reply_settings_invalid', 'Native model is unavailable.', 409);
  if (hasImages && !selected.input.includes('image'))
    throw new PierError('image_input_unavailable', 'Native model does not accept images.', 409);
  if (
    settings?.effort &&
    (!selected.reasoning || !['off', 'minimal', 'low', 'medium', 'high'].includes(settings.effort))
  )
    throw new PierError('reply_settings_invalid', 'Native thinking level is unavailable.', 409);
  if (settings?.model)
    await rpc.request('set_model', { provider: selected.provider, modelId: selected.id });
  if (settings?.effort) await rpc.request('set_thinking_level', { level: settings.effort });
}
