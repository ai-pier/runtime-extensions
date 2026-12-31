export {
  classifyFileChange,
  probeFileContentSignature,
  seedFileContentSignature,
  type FileChangeKind,
  type FileContentSignature,
  type FileProbeResult,
} from './file-fingerprint.ts';

export {
  DEFAULT_MESSAGES_COALESCE_MS,
  createSessionChangeCoalescer,
  createSessionWorkCoalescer,
  type SessionChangeCoalescerOptions,
} from './session-coalescer.ts';
