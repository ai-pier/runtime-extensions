import {
  buildPendingApproval as buildAcpApproval,
  type PendingAcpApproval as PendingAgyApproval,
} from '@ai-pier/adapter-acp/core';

export { autoApproveOptionId, pickAutoApproveOption } from '@ai-pier/adapter-acp/core';
export type { PendingAgyApproval };

export function buildPendingApproval(frame: unknown, cwd?: string): PendingAgyApproval | undefined {
  return buildAcpApproval(frame, cwd, 'Agy CLI', { includeAlways: true });
}
