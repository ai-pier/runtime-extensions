import { z } from 'zod';
import { PierError, replyImageLimits, type ReplyImage } from '@ai-pier/core';
const imageSchema = z
  .object({
    mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    data: z
      .string()
      .max(Math.ceil(replyImageLimits.bytesPerImage / 3) * 4)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  })
  .strict();

export function piImages(input: readonly ReplyImage[] = []) {
  const parsed = z.array(imageSchema).max(replyImageLimits.count).safeParse(input);
  if (!parsed.success) throw new PierError('invalid_request', 'Invalid Pi image input.', 400);
  let total = 0;
  return parsed.data.map(({ mediaType, data }) => {
    const bytes = Buffer.from(data, 'base64');
    total += bytes.length;
    if (
      !bytes.length ||
      bytes.toString('base64') !== data ||
      bytes.length > replyImageLimits.bytesPerImage ||
      total > replyImageLimits.totalBytes
    )
      throw new PierError(
        'invalid_request',
        'Pi image input exceeds the byte budget or is not canonical base64.',
        400,
      );
    return { type: 'image' as const, mimeType: mediaType, data };
  });
}
