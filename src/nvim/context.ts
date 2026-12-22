import { promises as fs } from 'node:fs';
import { join, sep } from 'node:path';
import type { ServerManager } from '../core/ServerManager';
import type { TransferQueue } from '../core/TransferQueue';
import type { StateCache } from '../core/StateCache';
import type { Deployer, DeploymentTarget, TransferResult } from '../core/Deployer';
import type { SyncEngine } from '../core/SyncEngine';
import { RemoteError, errorMessage } from '../protocol/types';
import { confirm } from './NvimCredentials';
import type { NvimConfig, NvimProject, NvimServer } from './NvimConfig';
import { editExcluded, localExcludeEntry, resolveLocalExclude, type ExcludeKind } from '../config/excludes';
import type { NvimCredentials } from './NvimCredentials';
import type { Rpc } from './rpc';

/** Everything the RPC handlers share once `initialize` ran. */
export interface Context {
  rpc: Rpc;
  config: NvimConfig;
  credentials: NvimCredentials;
  servers: ServerManager;
  queue: TransferQueue;
  cache: StateCache;
  deployer: Deployer;
  sync: SyncEngine;
  tmpRoot: string;
  /** Plugin state folder (trusted host keys, sync state, installed SSH keys). */
  stateDir: string;
  /** Local paths saved from Neovim, with the time; the external-change watcher ignores them for a short while. */
  editorSaves: Map<string, number>;
}

export interface Summary {
  server: string;
  transferred: number;
  skipped: number;
  upToDate: number;
  deleted: number;
  failed: { path: string; error: string }[];
}

export const summary = (server: NvimServer, r: TransferResult): Summary => ({
  server: server.name,
  transferred: r.transferred,
  skipped: r.skipped,
  upToDate: r.upToDate,
  deleted: r.deleted,
  failed: r.failed.map((f) => ({ path: f.path, error: errorMessage(f.error) })),
});

/** "Confirm uploading files": asks in Neovim before a manual upload; declining cancels it. */
export const confirmUpload = async (rpc: Rpc, server: NvimServer, target: DeploymentTarget, paths: string[]): Promise<void> => {
  if (!target.options.confirmUpload || paths.length === 0) return;
  const what = paths.length === 1 ? `"${paths[0].split(/[\\/]/).pop()}"` : `${paths.length} items`;
  const shown = paths.slice(0, 8).join('\n') + (paths.length > 8 ? `\n… and ${paths.length - 8} more` : '');
  const choice = await confirm(rpc, `${what} will be uploaded to remote host "${server.name}". Do you want to proceed?`, shown, ['Upload', 'Cancel']);
  if (choice !== 'Upload') throw new RemoteError('Cancelled', 'Upload cancelled.');
};

export const projectFor = async (ctx: Context, path: string): Promise<NvimProject> => {
  const project = await ctx.config.projectFor(path);
  if (!project) throw new Error(`No .vscode/iremote.json found above ${path}.`);
  return project;
};

/** The server to use for `path`: an explicit id, else the project's default server. */
export const resolveTarget = async (
  ctx: Context,
  path: string,
  serverId?: string,
): Promise<{ project: NvimProject; server: NvimServer; target: DeploymentTarget }> => {
  const project = await projectFor(ctx, path);
  const server = serverId ? ctx.config.findServer(serverId, project) : ctx.config.defaultServer(project);
  if (!server) throw new Error(serverId ? `Unknown server "${serverId}".` : 'No default server. Run :IRemote server to pick one.');
  return { project, server, target: ctx.config.target(server) };
};

/** Adds or removes an excluded local or remote path on the server, in the server's project config. */
export const setExcluded = async (ctx: Context, server: NvimServer, kind: ExcludeKind, path: string, include: boolean): Promise<void> => {
  const { project } = server;
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const norm = (p: string) => p.replace(/\/+$/, '') || '/';
  const [entry, same] =
    kind === 'excludedLocal'
      ? [localExcludeEntry(project.root, path), (e: string) => fold(resolveLocalExclude(project.root, e)) === fold(resolveLocalExclude(project.root, path))]
      : [norm(path), (e: string) => norm(e) === norm(path)];
  await ctx.config.saveProject(project, editExcluded(project.config, { id: server.id, global: server.scope === 'global' }, kind, entry, include, same));
};

export const remotePathFor = (target: DeploymentTarget, localPath: string): string => {
  const remote = target.mapper.toRemote(localPath);
  if (!remote) throw new Error(`${localPath} is not inside a mapping of ${target.server.name}.`);
  if (target.mapper.isLocalExcluded(localPath)) throw new Error(`${localPath} is excluded from deployment to ${target.server.name}.`);
  return remote;
};

/** Segments that would climb out of the temp folder ("..", e.g. from a server file named `..\\..\\x`) are escaped. */
const tempSegment = (seg: string): string => (seg === '.' || seg === '..' ? seg.replace(/\./g, '%2E') : seg.replace(/[:*?"<>|]/g, '_'));

/**
 * Temp file named like the remote file (keeps filetype detection working). Splits on both separators and replaces
 * characters Windows forbids in names: `local` servers on Windows have paths like C:\\site\\index.php.
 */
export const tempPathFor = (ctx: Context, serverId: string, remotePath: string): string => {
  const base = join(ctx.tmpRoot, tempSegment(serverId));
  const path = join(base, ...remotePath.split(/[\\/]+/).filter(Boolean).map(tempSegment));
  if (!path.startsWith(base + sep)) throw new Error(`Refusing temp path outside ${base} for ${remotePath}`);
  return path;
};

/** Downloads a remote file into its temp location; a missing file yields an empty temp file. */
export const fetchToTemp = async (
  ctx: Context,
  target: DeploymentTarget,
  remotePath: string,
): Promise<{ tmpPath: string; exists: boolean; mtime: number; size: number }> => {
  const tmpPath = tempPathFor(ctx, target.server.id, remotePath);
  await fs.mkdir(join(tmpPath, '..'), { recursive: true });
  const got = await ctx.deployer.withClient(target, async (c) => {
    const st = await c.stat(remotePath);
    return st ? { data: await c.readFile(remotePath), mtime: st.mtime, size: st.size } : undefined;
  });
  await fs.writeFile(tmpPath, got?.data ?? '');
  return { tmpPath, exists: !!got, mtime: got?.mtime ?? 0, size: got?.size ?? 0 };
};
