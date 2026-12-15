import { constants } from 'node:fs';
import { open, realpath, lstat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { PierError } from '@ai-pier/core';

async function trustedPath(file: string, unavailable: () => never) {
  // macOS /tmp and a centrally managed user's home can be system aliases. Canonicalize that trusted
  // root once, then require all remaining path components to name their actual location.
  for (const root of [homedir(), tmpdir()]) {
    const local = relative(root, file);
    if (local && !local.startsWith('..' + sep) && local !== '..' && !isAbsolute(local)) {
      file = join(await realpath(root), local);
      break;
    }
  }
  if ((await realpath(dirname(file))) !== dirname(file)) unavailable();
  return file;
}
export async function readRegularFile(
  file: string,
  maxBytes: number,
  unavailable: () => never,
  tooLarge: () => never,
  permitted?: (canonical: string) => boolean,
) {
  try {
    const path = await trustedPath(file, unavailable);
    if (permitted && !permitted(path)) unavailable();
    const named = await lstat(path);
    if (!named.isFile()) unavailable();
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.dev !== named.dev || st.ino !== named.ino || st.size === 0)
        unavailable();
      if (st.size > maxBytes) tooLarge();
      if (process.platform === 'linux' && (await realpath('/proc/self/fd/' + handle.fd)) !== path)
        unavailable();
      if ((await realpath(path)) !== path) unavailable();
      const out = Buffer.alloc(st.size);
      let offset = 0;
      while (offset < out.length) {
        const { bytesRead } = await handle.read(out, offset, out.length - offset, offset);
        if (!bytesRead) unavailable();
        offset += bytesRead;
      }
      return out;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof PierError) throw error;
    if (
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENXIO'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      unavailable();
    throw error;
  }
}
