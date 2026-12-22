import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

/** Files above this size are not kept: merging is for source files. */
const MAX_BYTES = 2 * 1024 * 1024;

/**
 * Base revisions for "Merge and Upload" (PhpStorm keeps one per file once merging is enabled): the content of each
 * file as it was on both sides after its last upload or download. A three-way merge of the local file and a newer
 * server copy uses it as the common ancestor. One file per server and remote path, named by a hash of both.
 */
export class MergeBaseStore {
  constructor(private readonly dir: string) {}

  private file(serverId: string, remotePath: string): string {
    return join(this.dir, createHash('sha1').update(`${serverId}\0${remotePath}`).digest('hex'));
  }

  /** Keeps a copy of `localPath` (just transferred, so equal to the server copy) as the base of `remotePath`. */
  async keep(serverId: string, remotePath: string, localPath: string): Promise<void> {
    const st = await fs.stat(localPath).catch(() => undefined);
    const target = this.file(serverId, remotePath);
    if (!st?.isFile() || st.size > MAX_BYTES) {
      await fs.rm(target, { force: true });
      return;
    }
    await fs.mkdir(this.dir, { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.copyFile(localPath, tmp);
    await fs.rename(tmp, target);
  }

  /** The stored base of `remotePath`, if any. */
  get(serverId: string, remotePath: string): Promise<Buffer | undefined> {
    return fs.readFile(this.file(serverId, remotePath)).catch(() => undefined);
  }

  forget(serverId: string, remotePath: string): Promise<void> {
    return fs.rm(this.file(serverId, remotePath), { force: true });
  }

  /** Deletes all base revisions (the option was turned off). */
  clear(): Promise<void> {
    return fs.rm(this.dir, { recursive: true, force: true });
  }
}
