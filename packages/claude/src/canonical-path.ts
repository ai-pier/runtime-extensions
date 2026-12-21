import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

/** Resolve a profile root to its canonical path even before the directory exists on disk. */
export async function canonicalStoragePath(input: string): Promise<string> {
  const absolute = resolve(input);
  try {
    return await realpath(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(await canonicalStoragePath(parent), basename(absolute));
  }
}
