import { posix } from 'node:path';
import { randomBytes } from 'node:crypto';
import { RemoteError, type RemoteClient } from '../protocol/types';

/** Hidden, unguessable and non-executable (no `.php` at the end), so a leftover is never served or run. */
export const tempNameFor = (remotePath: string): string =>
  posix.join(posix.dirname(remotePath), `.${posix.basename(remotePath)}.${randomBytes(8).toString('hex')}.iremote-tmp`);

/**
 * Writes a remote file so that an interruption (cancel, dropped connection) never leaves the live file truncated.
 * Where `rename` replaces atomically, `write` targets a temporary sibling that is then renamed over the file, keeping
 * its permissions. Symlinked targets, servers without atomic rename and folders that refuse new files are written in
 * place. `leftover` receives a temporary file that could not be removed because the connection dropped.
 */
export const writeReplacing = async (
  client: RemoteClient,
  remotePath: string,
  write: (path: string) => Promise<void>,
  leftover: (tmp: string) => void,
): Promise<void> => {
  const existing = client.capabilities.atomicRename ? await client.stat(remotePath) : undefined;
  if (!client.capabilities.atomicRename || (existing && existing.type !== 'file')) return write(remotePath);
  const tmp = tempNameFor(remotePath);
  const discard = async () => {
    await client.deleteFile(tmp).catch(() => {
      if (!client.connected) leftover(tmp);
    });
  };
  try {
    await write(tmp);
  } catch (e) {
    await discard();
    if (e instanceof RemoteError && e.code === 'Permission') return write(remotePath);
    throw e;
  }
  try {
    if (existing?.mode !== undefined && client.capabilities.chmod) await client.chmod(tmp, existing.mode);
    await client.rename(tmp, remotePath);
  } catch (e) {
    await discard();
    // E.g. a server without POSIX rename that refuses to replace: fall back to writing in place.
    if (e instanceof RemoteError && !e.isFatal && e.code !== 'Cancelled') return write(remotePath);
    throw e;
  }
};
