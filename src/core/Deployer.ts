import { promises as fs, createReadStream } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { posix, dirname, join, normalize, sep } from 'node:path';
import { tmpdir } from 'node:os';
import type { DeploymentOptions, ServerConfig } from '../config/schema';
import { RemoteError, type ProgressFn, type RemoteClient, type RemoteStat } from '../protocol/types';
import { splitRemote, writeReplacing } from './safeWrite';
import { classify, localUnchanged, sameTime } from './compare';
import { relativeExcludes, rsyncArgs, rsyncUnsupported, runRsync } from './rsync';
import type { PathMapper } from './PathMapper';
import type { StateCache } from './StateCache';
import type { TransferQueue } from './TransferQueue';
import type { ConnectionPool } from './ConnectionPool';

export interface DeploymentTarget {
  server: ServerConfig;
  projectRoot: string;
  options: DeploymentOptions;
  mapper: PathMapper;
}

export interface ConflictInfo {
  /** 'upload': the remote file would be overwritten; 'download': the local one would. */
  direction: 'upload' | 'download';
  target: DeploymentTarget;
  localPath: string;
  remotePath: string;
  remote: RemoteStat;
  reason: string;
}

export type ConflictDecision = 'overwrite' | 'skip';

export interface DeployHooks {
  /** Asked when the remote file changed since the last transfer. Throw a Cancelled RemoteError to stop. */
  onConflict(info: ConflictInfo): Promise<ConflictDecision>;
  log(message: string): void;
  /**
   * Moves local paths to the trash (folder Download with "Delete target items when source ones do not exist"), asking
   * first when `confirm`. Resolves with the paths actually removed. Without it local items are never deleted.
   */
  trashLocal?(paths: string[], confirm: boolean): Promise<string[]>;
  /** Keeps the transferred content as the merge base of `remotePath` (option "Keep base copies for merging"). */
  keepMergeBase?(serverId: string, remotePath: string, localPath: string): Promise<void>;
}

export interface TransferResult {
  transferred: number;
  /** Skipped by the user (conflict prompt). */
  skipped: number;
  /** Not transferred because both sides already match (PhpStorm: "Overwrite up-to-date files" off). */
  upToDate: number;
  /** Deleted on the target because the source no longer has them ("Delete target items when source ones do not exist"). */
  deleted: number;
  failed: { path: string; error: unknown }[];
}

const emptyResult = (): TransferResult => ({ transferred: 0, skipped: 0, upToDate: 0, deleted: 0, failed: [] });

export const sha1File = (path: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash('sha1');
    createReadStream(path)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });

export const sha1Buffer = (b: Buffer): string => createHash('sha1').update(b).digest('hex');

const parseMode = (s: string): number | undefined => {
  const t = s.trim();
  return /^[0-7]{3,4}$/.test(t) ? parseInt(t, 8) : undefined;
};


export class Deployer {
  /** Local paths recently written by downloads; auto-upload must not echo them back to the server. */
  private readonly ownWrites = new Map<string, number>();
  /** Folders being written by rsync downloads (until a time; Infinity while running). */
  private readonly ownWriteDirs = new Map<string, number>();
  /** Remote folders created for failed uploads (server:path → creation, finish time; Infinity while running). */
  private readonly createdDirs = new Map<string, { done: Promise<void>; finished: number }>();

  constructor(
    private readonly queue: TransferQueue,
    private readonly cache: StateCache,
    private readonly hooks: DeployHooks,
    private readonly getPool: (serverId: string) => ConnectionPool,
  ) {}

  /** Runs an ad-hoc operation (listing, stat) outside the transfer queue. */
  withClient<T>(t: DeploymentTarget, fn: (client: RemoteClient) => Promise<T>): Promise<T> {
    return this.getPool(t.server.id).use(fn);
  }

  isOwnLocalWrite(localPath: string): boolean {
    const key = normalize(localPath);
    const now = Date.now();
    for (const [dir, until] of this.ownWriteDirs) {
      if (until < now) this.ownWriteDirs.delete(dir);
      else if (key === dir || key.startsWith(dir.endsWith(sep) ? dir : dir + sep)) return true;
    }
    const until = this.ownWrites.get(key);
    if (until === undefined) return false;
    if (Date.now() > until) {
      this.ownWrites.delete(key);
      return false;
    }
    return true;
  }

  /** Local writes made by iRemote itself (downloads, merges): automatic upload ignores them for a few seconds. */
  markOwnWrite(localPath: string): void {
    const now = Date.now();
    for (const [p, until] of this.ownWrites) if (until < now) this.ownWrites.delete(p);
    this.ownWrites.set(normalize(localPath), now + 5000);
  }

  /** Creates missing directories top-down, applying folder permissions to the ones it creates. */
  async ensureRemoteDir(client: RemoteClient, t: DeploymentTarget, dir: string): Promise<void> {
    const missing: string[] = [];
    let d = posix.normalize(dir);
    while (d !== '/' && d !== '.' && !(await client.stat(d))) {
      missing.unshift(d);
      const up = posix.dirname(d);
      if (up === d) break;
      d = up;
    }
    const mode = parseMode(t.options.folderPermissions);
    for (const m of missing) {
      await client.mkdirp(m);
      if (mode !== undefined && client.capabilities.chmod) await client.chmod(m, mode).catch((e) => this.hooks.log(`chmod ${m}: ${e}`));
    }
  }

  /**
   * An upload started at `attemptStarted` failed, maybe because its folder was missing: creates the folder, or waits
   * for the parallel upload that is creating it (or created it meanwhile — then it exists, but the attempt still
   * failed for lack of it). Rethrows `error` when the folder was there all along.
   */
  private async createUploadDir(client: RemoteClient, t: DeploymentTarget, dir: string, attemptStarted: number, error: unknown): Promise<void> {
    const key = `${t.server.id}:${dir}`;
    const recent = () => {
      const c = this.createdDirs.get(key);
      return c && c.finished >= attemptStarted ? c.done : undefined;
    };
    const pending = recent();
    if (pending) return pending;
    const exists = await client.stat(dir);
    const created = recent();
    if (created) return created;
    if (exists) throw error;
    const now = Date.now();
    for (const [k, c] of this.createdDirs) if (c.finished < now - 60_000) this.createdDirs.delete(k);
    const entry = { done: this.ensureRemoteDir(client, t, dir), finished: Infinity };
    this.createdDirs.set(key, entry);
    await entry.done.finally(() => (entry.finished = Date.now()));
  }

  /** Decides whether the remote copy changed since we last transferred it (PhpStorm "Warn when uploading over newer file"). */
  private async detectConflict(client: RemoteClient, t: DeploymentTarget, localPath: string, remotePath: string): Promise<ConflictInfo | undefined> {
    const mode = t.options.warnOnNewerRemote;
    if (mode === 'none') return undefined;
    const remote = await client.stat(remotePath);
    if (!remote || remote.type === 'dir') return undefined;
    const record = this.cache.get(t.server.id, remotePath);
    let reason: string | undefined;
    if (record) {
      const timeKnown = remote.mtime > 0 && record.remoteMtime > 0;
      const changed = remote.size !== record.remoteSize || (timeKnown && !sameTime(remote.mtime, record.remoteMtime));
      if (changed) reason = 'The remote file was modified after it was last uploaded or downloaded.';
    } else if (remote.mtime > 0) {
      const local = await fs.stat(localPath);
      if (remote.mtime > local.mtimeMs + 2000) reason = 'The remote file is newer than the local file.';
    }
    if (!reason) return undefined;
    if (mode === 'content') {
      const [remoteData, localData] = await Promise.all([client.readFile(remotePath), fs.readFile(localPath)]);
      if (remoteData.equals(localData)) return undefined;
      if (record?.sha1 && sha1Buffer(remoteData) === record.sha1) return undefined;
    }
    return { direction: 'upload', target: t, localPath, remotePath, remote, reason };
  }

  /**
   * PhpStorm "Prompt when overwriting or deleting local items": a download would replace a local file that changed
   * since the last transfer (or, never transferred, that is newer than the server copy).
   */
  private async detectLocalConflict(client: RemoteClient, t: DeploymentTarget, remotePath: string, localPath: string, remote?: RemoteStat): Promise<ConflictInfo | undefined> {
    const local = await fs.stat(localPath).catch(() => undefined);
    if (!local?.isFile()) return undefined;
    const st = remote ?? (await client.stat(remotePath));
    if (!st) return undefined;
    const record = this.cache.get(t.server.id, remotePath);
    let reason: string | undefined;
    if (record) {
      if (localUnchanged({ size: local.size, mtime: local.mtimeMs }, record)) return undefined;
      // Touched but not edited (same content as transferred) is not a change worth asking about.
      if (record.sha1 && local.size === record.localSize && (await sha1File(localPath)) === record.sha1) return undefined;
      reason = 'The local file was modified after it was last uploaded or downloaded.';
    } else if (st.mtime > 0 && local.mtimeMs > st.mtime + 2000) {
      reason = 'The local file is newer than the server version.';
    }
    return reason ? { direction: 'download', target: t, localPath, remotePath, remote: st, reason } : undefined;
  }

  /**
   * Both sides are exactly as iRemote left them after the last transfer of this file. Without such a record nothing
   * counts as up to date: equal size and close timestamps alone don't prove equal content.
   */
  private async isUpToDate(client: RemoteClient, t: DeploymentTarget, localPath: string, remotePath: string, remote?: RemoteStat): Promise<boolean> {
    const st = remote ?? (await client.stat(remotePath));
    if (!st || (st.type !== 'file' && st.targetType !== 'file')) return false;
    const local = await fs.stat(localPath).catch(() => undefined);
    if (!local?.isFile()) return false;
    const record = this.cache.get(t.server.id, remotePath);
    if (!record) return false;
    return classify({ size: local.size, mtime: local.mtimeMs }, st, record) === 'same';
  }

  /** Records the post-transfer state so later conflict checks and syncs are accurate. */
  async remember(client: RemoteClient, t: DeploymentTarget, localPath: string, remotePath: string, sha1?: string): Promise<void> {
    const [remote, local] = await Promise.all([client.stat(remotePath), fs.stat(localPath)]);
    if (!remote) return;
    this.cache.set(t.server.id, remotePath, {
      remoteMtime: remote.mtime,
      remoteSize: remote.size,
      localMtime: local.mtimeMs,
      localSize: local.size,
      sha1: sha1 ?? (await sha1File(localPath)),
    });
    if (t.options.keepMergeBase) await this.hooks.keepMergeBase?.(t.server.id, remotePath, localPath).catch((e) => this.hooks.log(`Keeping the merge base of ${remotePath} failed: ${e}`));
  }

  /** Uploads through a temporary file where possible (see writeReplacing); leftovers are removed over a new connection. */
  private putFile(client: RemoteClient, t: DeploymentTarget, localPath: string, remotePath: string, progress?: ProgressFn): Promise<void> {
    if (!t.options.useTempFile) return client.upload(localPath, remotePath, progress);
    return writeReplacing(client, remotePath, (path) => client.upload(localPath, path, progress), (tmp) => this.removeLater(t, tmp));
  }

  /** Removes a remote file over a fresh pooled connection, e.g. a temporary upload left by a cancelled transfer. */
  removeLater(t: DeploymentTarget, remotePath: string): void {
    void this.getPool(t.server.id)
      .use((c) => c.deleteFile(remotePath))
      .catch(() => undefined);
  }

  /** Uploads one file through an already-leased client. Returns false if the user chose to skip. */
  async uploadWithClient(
    client: RemoteClient,
    t: DeploymentTarget,
    localPath: string,
    remotePath: string,
    opts: { checkConflict: boolean; progress?: (b: number, total: number) => void },
  ): Promise<boolean> {
    if (opts.checkConflict) {
      const conflict = await this.detectConflict(client, t, localPath, remotePath);
      if (conflict && (await this.hooks.onConflict(conflict)) === 'skip') return false;
    }
    const started = Date.now();
    try {
      await this.putFile(client, t, localPath, remotePath, opts.progress);
    } catch (e) {
      // Servers report a missing parent as "no such file" or a generic failure; retry only if the parent was missing.
      if (!(e instanceof RemoteError) || (e.code !== 'NotFound' && e.code !== 'Unknown')) throw e;
      await this.createUploadDir(client, t, posix.dirname(remotePath), started, e);
      await this.putFile(client, t, localPath, remotePath, opts.progress);
    }
    const local = await fs.stat(localPath);
    if (t.options.preserveTimestamps && client.capabilities.setMtime) {
      await client.setMtime(remotePath, local.mtimeMs).catch((e) => this.hooks.log(`Cannot preserve timestamp on ${remotePath}: ${e}`));
    }
    // Overridden permissions win; otherwise "Preserve original file permissions" copies the local file's mode.
    const mode = parseMode(t.options.filePermissions) ?? (t.options.preserveLocalPermissions && process.platform !== 'win32' ? local.mode & 0o777 : undefined);
    if (mode !== undefined && client.capabilities.chmod) {
      await client.chmod(remotePath, mode).catch((e) => this.hooks.log(`Cannot chmod ${remotePath}: ${e}`));
    }
    await this.remember(client, t, localPath, remotePath);
    return true;
  }

  /** Queues a single file upload; with `skipUpToDate` a file that already matches the server is left alone. */
  uploadFile(
    t: DeploymentTarget,
    localPath: string,
    checkConflict: boolean,
    result = emptyResult(),
    opts: { skipUpToDate?: boolean } = {},
  ): Promise<TransferResult> {
    const remotePath = t.mapper.toRemote(localPath);
    if (!remotePath) return Promise.resolve(result);
    return this.queue
      .enqueue({
        kind: 'upload',
        serverId: t.server.id,
        serverName: t.server.name,
        source: localPath,
        target: remotePath,
        key: `${t.server.id}:${remotePath}`,
        run: async (client, progress) => {
          // An in-place server already serves the project files: nothing to copy.
          if (t.server.type === 'inplace') {
            result.upToDate++;
            return;
          }
          if (opts.skipUpToDate && (await this.isUpToDate(client, t, localPath, remotePath))) {
            result.upToDate++;
            return;
          }
          const done = await this.uploadWithClient(client, t, localPath, remotePath, { checkConflict, progress });
          if (done) result.transferred++;
          else result.skipped++;
        },
      })
      .then(
        () => result,
        (error) => {
          if (error instanceof RemoteError && error.code === 'Cancelled') throw error;
          result.failed.push({ path: localPath, error });
          return result;
        },
      );
  }

  /** Recursively collects deployable files (and directories, for empty-dir creation) under the given local paths. */
  async collectLocal(t: DeploymentTarget, roots: string[]): Promise<{ files: string[]; dirs: string[] }> {
    const files: string[] = [];
    const dirs: string[] = [];
    const seen = new Set<string>();
    const walk = async (p: string): Promise<void> => {
      if (t.mapper.isLocalExcluded(p) || !t.mapper.toRemote(p)) return;
      let st;
      try {
        st = await fs.stat(p);
      } catch {
        return;
      }
      if (st.isDirectory()) {
        const real = await fs.realpath(p);
        if (seen.has(real)) return;
        seen.add(real);
        dirs.push(p);
        const names = await fs.readdir(p);
        for (const name of names) await walk(join(p, name));
      } else if (st.isFile()) {
        files.push(p);
      }
    };
    for (const r of roots) await walk(r);
    return { files, dirs };
  }

  /** Upload files and folders (PhpStorm "Upload to…"). */
  async upload(t: DeploymentTarget, localPaths: string[], checkConflict: boolean): Promise<TransferResult> {
    const result = emptyResult();
    if (t.options.useRsync) localPaths = await this.rsyncFolders(t, 'upload', localPaths, result);
    const { files, dirs } = await this.collectLocal(t, localPaths);
    if (t.options.createEmptyDirectories) {
      const withFiles = new Set(files.map((f) => dirname(f)));
      const empty = dirs.filter((d) => !withFiles.has(d) && !dirs.some((o) => o !== d && dirname(o) === d));
      await Promise.all(empty.map((d) => this.mkdir(t, t.mapper.toRemote(d)!).catch((error) => result.failed.push({ path: d, error }))));
    }
    const skipUpToDate = !t.options.overwriteUpToDate;
    await Promise.all(files.map((f) => this.uploadFile(t, f, checkConflict, result, { skipUpToDate })));
    if (t.options.deleteMissingTargets) await this.deleteRemoteMissingLocally(t, localPaths, result);
    return result;
  }

  /**
   * PhpStorm "Use Rsync": transfers the folders among `paths` (local for upload, remote for download) with rsync and
   * returns the paths left for the normal transfer (files, unmapped paths, servers or paths rsync can't handle).
   */
  private async rsyncFolders(t: DeploymentTarget, direction: 'upload' | 'download', paths: string[], result: TransferResult): Promise<string[]> {
    const rest: string[] = [];
    for (const p of paths) {
      const local = direction === 'upload' ? p : t.mapper.toLocal(p);
      const remote = direction === 'upload' ? t.mapper.toRemote(p) : p;
      const isDir =
        direction === 'upload'
          ? await fs.stat(p).then((s) => s.isDirectory(), () => false)
          : (await this.withClient(t, (c) => c.stat(p)))?.type === 'dir';
      const why = !isDir || !local || !remote ? 'not a mapped folder' : rsyncUnsupported(t.server, remote);
      if (why || t.mapper.isLocalExcluded(local!) || t.mapper.isRemoteExcluded(remote!)) {
        if (isDir && why && why !== 'not a mapped folder') this.hooks.log(`Not using rsync for ${p}: ${why}`);
        rest.push(p);
        continue;
      }
      await this.rsyncFolder(t, direction, local!, remote!, result).catch((error) => {
        if (error instanceof RemoteError && error.code === 'Cancelled') throw error;
        result.failed.push({ path: p, error });
      });
    }
    return rest;
  }

  private rsyncFolder(t: DeploymentTarget, direction: 'upload' | 'download', localDir: string, remoteDir: string, result: TransferResult): Promise<void> {
    let stop: (() => void) | undefined;
    return this.queue.enqueue({
      kind: direction,
      serverId: t.server.id,
      serverName: t.server.name,
      source: direction === 'upload' ? localDir : remoteDir,
      target: direction === 'upload' ? `${remoteDir} (rsync)` : `${localDir} (rsync)`,
      key: `${t.server.id}:${remoteDir}`,
      abort: () => stop?.(),
      run: async (client) => {
        const ownKey = normalize(localDir);
        if (direction === 'download') this.ownWriteDirs.set(ownKey, Infinity);
        try {
          const args = rsyncArgs({
            direction,
            server: t.server,
            localDir,
            remoteDir,
            options: t.options.rsyncOptions,
            excludeNames: t.mapper.excludeNamePatterns,
            excludedRelative: [...relativeExcludes(localDir, t.mapper.excludedLocalPaths), ...relativeExcludes(remoteDir, t.mapper.excludedRemotePaths)],
            deleteMissing: t.options.deleteMissingTargets,
            ssh: this.sshCommand,
          });
          this.hooks.log(`rsync ${args.join(' ')}`);
          await runRsync(t.options.rsyncPath, args, (s) => (stop = s));
        } finally {
          if (direction === 'download') this.ownWriteDirs.set(ownKey, Date.now() + 5000);
        }
        // Record both sides so conflict checks and "up to date" keep working after rsync.
        const { files } = await this.collectRemote(client, t, remoteDir);
        for (const f of files) {
          const local = t.mapper.toLocal(f.path);
          const st = local ? await fs.stat(local).catch(() => undefined) : undefined;
          if (!local || !st?.isFile()) continue;
          const before = this.cache.get(t.server.id, f.path);
          if (!before || before.remoteSize !== f.stat.size || !sameTime(before.remoteMtime, f.stat.mtime) || !sameTime(before.localMtime, st.mtimeMs)) result.transferred++;
          else result.upToDate++;
          this.cache.set(t.server.id, f.path, { remoteMtime: f.stat.mtime, remoteSize: f.stat.size, localMtime: st.mtimeMs, localSize: st.size });
        }
      },
    });
  }

  /** ssh program for rsync's remote shell (tests substitute a local stand-in). */
  sshCommand = 'ssh';

  /** Folder upload with "Delete target items when source ones do not exist": server entries missing locally. */
  private async deleteRemoteMissingLocally(t: DeploymentTarget, localRoots: string[], result: TransferResult): Promise<void> {
    const gone: { path: string; isDir: boolean }[] = [];
    const roots: string[] = [];
    for (const r of localRoots) if (await fs.stat(r).then((s) => s.isDirectory(), () => false)) roots.push(r);
    await this.withClient(t, async (client) => {
      const walk = async (dir: string): Promise<void> => {
        for (const e of await client.list(dir)) {
          const p = posix.join(dir, e.name);
          if (t.mapper.isRemoteExcluded(p)) continue;
          const local = t.mapper.toLocal(p);
          if (!local || t.mapper.isLocalExcluded(local)) continue;
          const isDir = e.type === 'dir';
          if (!(await fs.lstat(local).then(() => true, () => false))) gone.push({ path: p, isDir });
          else if (isDir) await walk(p);
        }
      };
      for (const r of roots) {
        const remote = t.mapper.toRemote(r);
        if (remote && (await client.stat(remote))?.type === 'dir') await walk(remote);
      }
    });
    await Promise.all(
      gone.map(({ path, isDir }) =>
        this.deleteRemote(t, path, isDir, { mirrorLocal: true }).then(
          () => void result.deleted++,
          (error) => void result.failed.push({ path, error }),
        ),
      ),
    );
  }

  mkdir(t: DeploymentTarget, remotePath: string): Promise<void> {
    return this.queue.enqueue({
      kind: 'mkdir',
      serverId: t.server.id,
      serverName: t.server.name,
      source: remotePath,
      target: remotePath,
      key: `${t.server.id}:${remotePath}`,
      run: (client) => this.ensureRemoteDir(client, t, remotePath),
    });
  }

  /** Downloads one remote file to a local path, creating local folders and recording state. */
  async downloadWithClient(
    client: RemoteClient,
    t: DeploymentTarget,
    remotePath: string,
    localPath: string,
    progress?: (b: number, total: number) => void,
  ): Promise<void> {
    await fs.mkdir(dirname(localPath), { recursive: true });
    const tmp = `${localPath}.iremote-download`;
    this.markOwnWrite(tmp);
    this.markOwnWrite(localPath);
    try {
      await client.download(remotePath, tmp, progress);
      await fs.rename(tmp, localPath);
    } catch (e) {
      await fs.rm(tmp, { force: true });
      throw e;
    }
    const remote = await client.stat(remotePath);
    if (remote && remote.mtime > 0 && t.options.preserveTimestamps) {
      const time = new Date(remote.mtime);
      await fs.utimes(localPath, time, time).catch(() => undefined);
    }
    if (remote?.mode !== undefined && t.options.preserveLocalPermissions && process.platform !== 'win32') {
      await fs.chmod(localPath, remote.mode & 0o777).catch((e) => this.hooks.log(`Cannot chmod ${localPath}: ${e}`));
    }
    this.markOwnWrite(localPath);
    await this.remember(client, t, localPath, remotePath);
  }

  /** Queues a single file download; with `skipUpToDate` a local file that already matches is left alone. */
  downloadFile(
    t: DeploymentTarget,
    remotePath: string,
    localPath: string,
    result = emptyResult(),
    opts: { skipUpToDate?: boolean; remote?: RemoteStat; confirmed?: boolean } = {},
  ): Promise<TransferResult> {
    return this.queue
      .enqueue({
        kind: 'download',
        serverId: t.server.id,
        serverName: t.server.name,
        source: remotePath,
        target: localPath,
        key: `${t.server.id}:${remotePath}`,
        run: async (client, progress) => {
          if (t.server.type === 'inplace') {
            result.upToDate++;
            return;
          }
          if (opts.skipUpToDate && (await this.isUpToDate(client, t, localPath, remotePath, opts.remote))) {
            result.upToDate++;
            return;
          }
          // `confirmed`: the user already chose the server version (Sync action, remote-change notice).
          if (t.options.confirmLocalOverwrite && !opts.confirmed) {
            const conflict = await this.detectLocalConflict(client, t, remotePath, localPath, opts.remote);
            if (conflict && (await this.hooks.onConflict(conflict)) === 'skip') {
              result.skipped++;
              return;
            }
          }
          await this.downloadWithClient(client, t, remotePath, localPath, progress);
          result.transferred++;
        },
      })
      .then(
        () => result,
        (error) => {
          if (error instanceof RemoteError && error.code === 'Cancelled') throw error;
          result.failed.push({ path: remotePath, error });
          return result;
        },
      );
  }

  /** Recursively lists remote files under a path, honoring remote excludes. */
  async collectRemote(client: RemoteClient, t: DeploymentTarget, root: string): Promise<{ files: { path: string; stat: RemoteStat }[]; dirs: string[] }> {
    const files: { path: string; stat: RemoteStat }[] = [];
    const dirs: string[] = [];
    const walk = async (p: string, st: RemoteStat): Promise<void> => {
      if (t.mapper.isRemoteExcluded(p)) return;
      const isDir = st.type === 'dir' || (st.type === 'symlink' && st.targetType === 'dir');
      if (!isDir) {
        files.push({ path: p, stat: st });
        return;
      }
      if (st.type === 'symlink') return; // Do not descend through remote directory links (loop risk).
      dirs.push(p);
      for (const e of await client.list(p)) await walk(posix.join(p, e.name), e);
    };
    const st = await client.stat(root);
    if (st) await walk(root, st);
    return { files, dirs };
  }

  /** Download files and folders (PhpStorm "Download from…"). Remote paths must be mapped. */
  async download(t: DeploymentTarget, remotePaths: string[]): Promise<TransferResult> {
    const result = emptyResult();
    if (t.options.useRsync) {
      const rest = await this.rsyncFolders(t, 'download', remotePaths, result);
      // Local deletions still go through the trash, after asking, not through rsync --delete.
      const viaRsync = remotePaths.filter((p) => !rest.includes(p));
      if (viaRsync.length && t.options.deleteMissingTargets && this.hooks.trashLocal) await this.deleteLocalMissingRemotely(t, viaRsync, result);
      remotePaths = rest;
      if (remotePaths.length === 0) return result;
    }
    const all: { remote: string; local: string; stat: RemoteStat }[] = [];
    const emptyDirs: string[] = [];
    await this.withClient(t, async (client) => {
      for (const r of remotePaths) {
        const { files, dirs } = await this.collectRemote(client, t, r);
        for (const f of files) {
          const local = t.mapper.toLocal(f.path);
          if (local && !t.mapper.isLocalExcluded(local)) all.push({ remote: f.path, local, stat: f.stat });
        }
        if (t.options.createEmptyDirectories) {
          for (const d of dirs) {
            const local = t.mapper.toLocal(d);
            if (local && !files.some((f) => f.path.startsWith(`${d}/`))) emptyDirs.push(local);
          }
        }
      }
    });
    emptyDirs.forEach((d) => this.markOwnWrite(d));
    await Promise.all(emptyDirs.map((d) => fs.mkdir(d, { recursive: true })));
    const skipUpToDate = !t.options.overwriteUpToDate;
    await Promise.all(all.map(({ remote, local, stat }) => this.downloadFile(t, remote, local, result, { skipUpToDate, remote: stat })));
    if (t.options.deleteMissingTargets && this.hooks.trashLocal) await this.deleteLocalMissingRemotely(t, remotePaths, result);
    return result;
  }

  /** Folder download with "Delete target items when source ones do not exist": local entries missing on the server. */
  private async deleteLocalMissingRemotely(t: DeploymentTarget, remoteRoots: string[], result: TransferResult): Promise<void> {
    const present = new Set<string>();
    /** Remote links to folders: their local counterparts are left alone (the link is not followed). */
    const linked = new Set<string>();
    const roots: string[] = [];
    await this.withClient(t, async (client) => {
      const walk = async (dir: string): Promise<void> => {
        for (const e of await client.list(dir)) {
          const p = posix.join(dir, e.name);
          present.add(p);
          if (e.type === 'dir') await walk(p);
          else if (e.type === 'symlink') linked.add(p);
        }
      };
      for (const r of remoteRoots) {
        if ((await client.stat(r))?.type !== 'dir') continue;
        roots.push(r);
        await walk(r);
      }
    });
    const gone: string[] = [];
    const walkLocal = async (dir: string): Promise<void> => {
      for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
        const local = join(dir, name);
        if (t.mapper.isLocalExcluded(local)) continue;
        const remote = t.mapper.toRemote(local);
        if (!remote || t.mapper.isRemoteExcluded(remote) || linked.has(remote)) continue;
        if (!present.has(remote)) gone.push(local);
        else if (await fs.lstat(local).then((s) => s.isDirectory(), () => false)) await walkLocal(local);
      }
    };
    for (const r of roots) {
      const local = t.mapper.toLocal(r);
      if (local) await walkLocal(local);
    }
    if (gone.length === 0) return;
    const removed = await this.hooks.trashLocal!(gone, t.options.confirmLocalOverwrite);
    for (const p of removed) {
      const remote = t.mapper.toRemote(p);
      if (remote) this.cache.delete(t.server.id, remote, true);
    }
    result.deleted += removed.length;
  }

  /**
   * Deletes a remote file or folder. With `mirrorLocal` (propagating a local delete) a folder is emptied entry by entry
   * and excluded entries, or entries whose local copy still exists, are kept together with their parent folders.
   * Resolves with the kept paths.
   */
  async deleteRemote(t: DeploymentTarget, remotePath: string, isDir: boolean, opts: { mirrorLocal?: boolean } = {}): Promise<string[]> {
    const kept: string[] = [];
    await this.queue.enqueue({
      kind: 'delete',
      serverId: t.server.id,
      serverName: t.server.name,
      source: remotePath,
      target: remotePath,
      key: `${t.server.id}:${remotePath}`,
      run: async (client) => {
        try {
          if (isDir && opts.mirrorLocal) kept.push(...(await this.deleteTreeKeeping(client, t, remotePath)));
          else if (isDir) await client.deleteDir(remotePath, true);
          else await client.deleteFile(remotePath);
        } catch (e) {
          if (!(e instanceof RemoteError && e.code === 'NotFound')) throw e;
        }
        this.cache.delete(t.server.id, remotePath, isDir);
        if (kept.length) this.hooks.log(`Kept ${kept.length} excluded or still-present item(s) under ${remotePath}: ${kept.slice(0, 5).join(', ')}`);
      },
    });
    return kept;
  }

  /** True when a local delete must not remove this remote entry: it is excluded, or its local copy still exists. */
  private async keepOnMirroredDelete(t: DeploymentTarget, remotePath: string): Promise<boolean> {
    if (t.mapper.isRemoteExcluded(remotePath)) return true;
    const local = t.mapper.toLocal(remotePath);
    if (!local) return true;
    if (t.mapper.isLocalExcluded(local)) return true;
    return fs.lstat(local).then(() => true, () => false);
  }

  /** Deletes a folder's contents bottom-up, keeping protected entries; returns the kept paths. */
  private async deleteTreeKeeping(client: RemoteClient, t: DeploymentTarget, dir: string): Promise<string[]> {
    const kept: string[] = [];
    for (const e of await client.list(dir)) {
      const p = posix.join(dir, e.name);
      if (await this.keepOnMirroredDelete(t, p)) kept.push(p);
      else if (e.type === 'dir') kept.push(...(await this.deleteTreeKeeping(client, t, p)));
      else await client.deleteFile(p); // Files and links; links are never followed.
    }
    if (kept.length === 0) await client.deleteDir(dir, false);
    return kept;
  }

  /** True when `path` exists as spelled; a case-only rename on a case-insensitive server must not see itself. */
  private async existsExactly(client: RemoteClient, from: string, path: string): Promise<boolean> {
    if (from.toLowerCase() !== path.toLowerCase()) return !!(await client.stat(path));
    const { dir, name } = splitRemote(path);
    return (await client.list(dir || '.')).some((e) => e.name === name);
  }

  /**
   * Renames or moves a remote entry. Most servers silently replace an existing target, so unless `overwrite` is set an
   * existing target fails with an `Exists` RemoteError (callers ask the user first, then pass `overwrite: true`).
   */
  renameRemote(t: DeploymentTarget, from: string, to: string, opts: { overwrite: boolean }): Promise<void> {
    return this.queue.enqueue({
      kind: 'rename',
      serverId: t.server.id,
      serverName: t.server.name,
      source: from,
      target: to,
      key: `${t.server.id}:${from}`,
      run: async (client) => {
        if (!opts.overwrite && (await this.existsExactly(client, from, to))) {
          throw new RemoteError('Exists', `${to} already exists.`, to);
        }
        try {
          await client.rename(from, to);
        } catch (e) {
          if (!(e instanceof RemoteError) || e.code !== 'NotFound') throw e;
          if (!(await client.stat(from))) return; // Source never deployed: nothing to rename.
          await this.ensureRemoteDir(client, t, posix.dirname(to));
          await client.rename(from, to);
        }
        this.cache.rename(t.server.id, from, to);
      },
    });
  }

  /**
   * Copies a remote file or folder, on the same server or to another one (Remote Host copy / paste / duplicate).
   * Same SFTP server with shell commands allowed: `cp -Rp` on the server. Otherwise every file goes through a local
   * temporary file and is written with writeReplacing; folders are recreated, permissions kept where possible.
   * Unless `overwrite`, an existing target fails with an `Exists` RemoteError.
   */
  copyRemote(src: DeploymentTarget, from: string, dst: DeploymentTarget, to: string, opts: { overwrite: boolean }): Promise<void> {
    return this.queue.enqueue({
      kind: 'copy',
      serverId: dst.server.id,
      serverName: dst.server.name,
      source: from,
      target: to,
      key: `${dst.server.id}:${to}`,
      run: async (client) => {
        const same = src.server.id === dst.server.id;
        // One leased connection serves both sides on the same server (a second lease could wait forever at 1 connection).
        const withSrc = <T>(fn: (c: RemoteClient) => Promise<T>): Promise<T> => (same ? fn(client) : this.getPool(src.server.id).use(fn));
        const source = await withSrc((c) => c.stat(from));
        if (!source) throw new RemoteError('NotFound', `No such file or directory: ${from}`, from);
        const isDir = source.type === 'dir' || (source.type === 'symlink' && source.targetType === 'dir');
        const existing = await client.stat(to);
        if (existing && !opts.overwrite) throw new RemoteError('Exists', `${to} already exists.`, to);
        if (isDir && (to === from || to.startsWith(`${from}/`))) throw new RemoteError('Unknown', `Cannot copy ${from} into itself.`, to);
        if (existing && isDir) await client.deleteDir(to, true); // Replace, don't merge into the old folder.
        await this.ensureRemoteDir(client, dst, posix.dirname(to));
        if (same && client.capabilities.exec && dst.server.allowShellCommands) {
          const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
          const res = await client.exec(`cp -Rp -- ${q(from)} ${q(to)}`);
          if (res.code === 0) return;
          this.hooks.log(`cp on ${dst.server.name} failed (${res.stderr.trim()}); copying through this computer`);
        }
        const copyFile = async (f: string, t: string, mode?: number) => {
          const tmp = join(tmpdir(), `iremote-copy-${randomBytes(6).toString('hex')}`);
          try {
            await withSrc((c) => c.download(f, tmp));
            await writeReplacing(client, t, (p) => client.upload(tmp, p), (left) => this.removeLater(dst, left));
            if (mode !== undefined && client.capabilities.chmod) await client.chmod(t, mode).catch(() => undefined);
          } finally {
            await fs.rm(tmp, { force: true });
          }
        };
        if (!isDir) return copyFile(from, to, source.mode);
        const walk = async (f: string, t: string): Promise<void> => {
          await client.mkdirp(t);
          for (const e of await withSrc((c) => c.list(f))) {
            const child = posix.join(f, e.name);
            if (e.type === 'dir') await walk(child, posix.join(t, e.name));
            else if (e.type === 'file' || e.targetType === 'file') await copyFile(child, posix.join(t, e.name), e.mode);
          }
        };
        await walk(from, to);
      },
    });
  }

  chmod(t: DeploymentTarget, remotePath: string, mode: number): Promise<void> {
    return this.queue.enqueue({
      kind: 'chmod',
      serverId: t.server.id,
      serverName: t.server.name,
      source: remotePath,
      target: `${remotePath} → ${mode.toString(8)}`,
      key: `${t.server.id}:${remotePath}`,
      run: (client) => client.chmod(remotePath, mode),
    });
  }
}
