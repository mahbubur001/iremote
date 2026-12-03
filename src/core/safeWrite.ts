import { randomBytes } from 'node:crypto';
import { RemoteError, type RemoteClient } from '../protocol/types';

/**
 * Hidden, unguessable and non-executable (no `.php` at the end), so a leftover is never served or run. `local` servers
 * on Windows may use backslash paths (C:\site\index.php), so the name is split at the last separator of either kind.
 */
export const tempNameFor = (remotePath: string): string => {
  const { dir, name } = splitRemote(remotePath);
  return `${dir}.${name}.${randomBytes(8).toString('hex')}.iremote-tmp`;
};

/** Folder part (with its trailing separator) and name of a remote path; either separator counts. */
export const splitRemote = (remotePath: string): { dir: string; name: string } => {
  const cut = Math.max(remotePath.lastIndexOf('/'), remotePath.lastIndexOf('\\')) + 1;
  return { dir: remotePath.slice(0, cut), name: remotePath.slice(cut) };
};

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
