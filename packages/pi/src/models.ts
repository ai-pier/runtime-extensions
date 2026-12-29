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
const thinkingLevels = new Set(['off', 'minimal', 'low', 'medium', 'high']);
export type PiModel = z.infer<typeof modelSchema>;
export const modelKey = (model: Pick<PiModel, 'provider' | 'id'>) =>
  `${model.provider}/${model.id}`;

export function piSelectionFromState(rawState: unknown): ReplySettings | undefined {
  if (!rawState || typeof rawState !== 'object') return undefined;
  const record = rawState as Record<string, unknown>;
  const parsedModel = modelSchema.safeParse(record.model);
  const model = parsedModel.success ? modelKey(parsedModel.data) : undefined;
  const rawLevel =
    typeof record.thinkingLevel === 'string' ? record.thinkingLevel.trim().toLowerCase() : '';
  const effort =
    rawLevel && thinkingLevels.has(rawLevel) && (!parsedModel.success || parsedModel.data.reasoning)
      ? rawLevel
      : undefined;
  if (!model && !effort) return undefined;
  return {
    ...(model && { model }),
    ...(effort && { effort }),
  };
}

export async function piModels(
  rpc: PiRpc,
  currentState?: unknown,
): Promise<{ catalog: ReplyModels; models: PiModel[] }> {
  const result = catalogSchema.safeParse(await rpc.request('get_available_models'));
  if (!result.success) throw new PierError('pi_protocol', 'Invalid native model catalog.', 502);
  const seen = new Set<string>();
  for (const model of result.data.models) {
    if (seen.has(modelKey(model)))
      throw new PierError('pi_protocol', 'Duplicate native model.', 502);
    seen.add(modelKey(model));
  }
  const current = piSelectionFromState(currentState);
  return {
    models: result.data.models,
    catalog: {
      controls: { model: true, effort: true },
      ...(current && { current }),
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

export function assertSupportedPiSettings(settings: ReplySettings | undefined): void {
  if (!settings) return;
  const raw = settings as Record<string, unknown>;
  if (Object.hasOwn(settings, 'serviceTier') && raw.serviceTier !== undefined) {
    throw new PierError(
      'reply_settings_unavailable',
      'Pi does not support serviceTier settings.',
      409,
    );
  }
  if (
    (Object.hasOwn(settings, 'permissionMode') && raw.permissionMode !== undefined) ||
    (Object.hasOwn(settings, 'disallowedTools') && raw.disallowedTools !== undefined) ||
    (Object.hasOwn(settings, 'provider') && raw.provider !== undefined && raw.provider !== 'native')
  ) {
    throw new PierError(
      'reply_settings_invalid',
      'Pi supports only native providers and no permission modes.',
      400,
    );
  }
}

export async function configurePi(
  rpc: PiRpc,
  settings: ReplySettings | undefined,
  hasImages: boolean,
): Promise<ReplySettings | undefined> {
  assertSupportedPiSettings(settings);
  if (!settings?.model && !settings?.effort && !hasImages) return undefined;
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
  if (settings?.effort && (!selected.reasoning || !thinkingLevels.has(settings.effort)))
    throw new PierError('reply_settings_invalid', 'Native thinking level is unavailable.', 409);
  if (settings?.model)
    await rpc.request('set_model', { provider: selected.provider, modelId: selected.id });
  if (settings?.effort) await rpc.request('set_thinking_level', { level: settings.effort });
  const confirmedState =
    settings?.model || settings?.effort ? await rpc.request('get_state') : state;
  const confirmed = piSelectionFromState(confirmedState);
  const expectedModel = modelKey(selected);
  if (settings?.model && confirmed?.model !== expectedModel) {
    throw new PierError(
      'reply_settings_mismatch',
      `Pi did not apply requested model ${expectedModel} (active: ${confirmed?.model ?? 'unknown'}).`,
      409,
    );
  }
  if (settings?.effort && confirmed?.effort !== settings.effort) {
    throw new PierError(
      'reply_settings_mismatch',
      `Pi did not apply requested thinking level ${settings.effort} (active: ${confirmed?.effort ?? 'unknown'}).`,
      409,
    );
  }
  const nextEffort = settings?.effort ?? (selected.reasoning ? confirmed?.effort : undefined);
  return {
    model: expectedModel,
    ...(nextEffort && { effort: nextEffort }),
  };
}
