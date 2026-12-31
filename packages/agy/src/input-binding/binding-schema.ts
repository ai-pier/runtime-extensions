import { createHash } from 'node:crypto';
import { normalize } from 'node:path';
import { z } from 'zod';
import type { SavedUpload } from '../app-input.ts';

export const BINDING_STORE_VERSION = 1;

export type InputBindingState =
  | 'staged'
  | 'accepted'
  | 'delivery_unknown'
  | 'bound'
  | 'ambiguous'
  | 'aborted';

export type InputBindingProofKind =
  | 'none'
  | 'native-echo'
  | 'bridge-group-id'
  | 'uploaded-asset-match'
  | 'anchored-sole-input';

export interface InputBindingCapability {
  readonly mode: 'stable-binding';
  readonly supportedProofs: readonly Exclude<InputBindingProofKind, 'none'>[];
  readonly embedsHiddenTextMarkers: false;
  readonly supportsCrossRestartBoundLookup: true;
  readonly supportsCrossRestartUnboundImageProof: true;
}

export const AGY_APP_INPUT_BINDING_CAPABILITY: InputBindingCapability = {
  mode: 'stable-binding',
  supportedProofs: [
    'native-echo',
    'bridge-group-id',
    'uploaded-asset-match',
    'anchored-sole-input',
  ],
  embedsHiddenTextMarkers: false,
  supportsCrossRestartBoundLookup: true,
  supportsCrossRestartUnboundImageProof: true,
};

export const BINDING_STATE_RANK: Readonly<Record<InputBindingState, number>> = {
  staged: 1,
  accepted: 2,
  delivery_unknown: 2,
  bound: 3,
  ambiguous: 3,
  aborted: 3,
};

const anchorSchema = z.object({
  lastTurnId: z.string(),
  lastGroupKey: z.string().optional(),
  lastTurnNumber: z.number().int().nonnegative().optional(),
});

const boundAttachmentSchema = z.object({
  assetId: z.string().min(1),
  uploadId: z.string().optional(),
  ordinal: z.number().int().nonnegative(),
  name: z.string(),
  mediaType: z.string(),
  path: z.string(),
  size: z.number().int().nonnegative().optional(),
  sha256: z.string().optional(),
});

const bindingRecordSchema = z.object({
  version: z.literal(BINDING_STORE_VERSION),
  profileKey: z.string(),
  nativeId: z.string(),
  requestId: z.string().min(1),
  ordinal: z.number().int().positive(),
  pendingTurnId: z.string().min(1),
  state: z.enum(['staged', 'accepted', 'delivery_unknown', 'bound', 'ambiguous', 'aborted']),
  proofKind: z.enum([
    'none',
    'native-echo',
    'bridge-group-id',
    'uploaded-asset-match',
    'anchored-sole-input',
  ]),
  revision: z.number().int().positive(),
  baseAnchor: anchorSchema.optional(),
  baseTurnCount: z.number().int().nonnegative(),
  baseMessageCount: z.number().int().nonnegative().optional(),
  textSha256: z.string().regex(/^[a-f0-9]{64}$/),
  pendingText: z.string().optional(),
  attachments: z.array(boundAttachmentSchema),
  nativeGroupId: z.string().optional(),
  nativeTurnId: z.string().optional(),
  nativeInputId: z.string().optional(),
  startedAt: z.string(),
  createdAtMs: z.number().finite(),
  updatedAtMs: z.number().finite(),
  ambiguityReason: z.string().optional(),
});

export const persistedBindingStoreSchema = z.object({
  version: z.literal(BINDING_STORE_VERSION),
  profileKey: z.string(),
  nativeId: z.string(),
  nextOrdinal: z.number().int().positive(),
  bindings: z.array(bindingRecordSchema),
});

export type BoundAttachmentRef = z.infer<typeof boundAttachmentSchema>;
export type InputBindingRecord = z.infer<typeof bindingRecordSchema>;
export type PersistedInputBindingFile = z.infer<typeof persistedBindingStoreSchema>;

export function normalizeBindingText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

export function hashBindingText(text: string): string {
  return createHash('sha256').update(normalizeBindingText(text)).digest('hex');
}

export function attachmentsFromUploads(uploads: readonly SavedUpload[]): BoundAttachmentRef[] {
  return uploads.map((upload, idx) => ({
    assetId: upload.assetId || normalize(upload.path),
    ...(upload.uploadId && { uploadId: upload.uploadId }),
    ordinal: upload.ordinal ?? idx,
    name: upload.name,
    mediaType: upload.mediaType,
    path: normalize(upload.path),
    ...(upload.size !== undefined && { size: upload.size }),
    ...(upload.sha256 && { sha256: upload.sha256 }),
  }));
}

export function sameBindingFingerprint(
  existing: InputBindingRecord,
  textSha256: string,
  attachments: readonly BoundAttachmentRef[],
): boolean {
  if (existing.textSha256 !== textSha256) return false;
  if (existing.attachments.length !== attachments.length) return false;
  for (let i = 0; i < attachments.length; i++) {
    const a = existing.attachments[i];
    const b = attachments[i];
    if (a.sha256 && b.sha256) {
      if (a.sha256 !== b.sha256) return false;
    } else if (a.assetId !== b.assetId) {
      return false;
    }
  }
  return true;
}
