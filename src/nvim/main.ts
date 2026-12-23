/**
 * iRemote server for Neovim: runs the same protocol/core layers as the VS Code extension and is driven by the Lua
 * plugin over stdio (see ./rpc.ts). Only VS-Code-free modules may be imported here; the build fails otherwise.
 */
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ServerManager } from '../core/ServerManager';
import { TransferQueue } from '../core/TransferQueue';
import { StateCache } from '../core/StateCache';
import { Deployer, type ConflictDecision, type ConflictInfo } from '../core/Deployer';
import { SyncEngine } from '../core/SyncEngine';
import { localUnchanged, remoteUnchanged } from '../core/compare';
import type { AutoUploadMode } from '../config/schema';
import { RemoteError } from '../protocol/types';
import { log, type LogLevel } from '../util/log';
import { detectKeychain } from './keychain';
import { NvimConfig, defaultGlobalServersFile, type NvimServer } from './NvimConfig';
import { NvimCredentials, confirm } from './NvimCredentials';
import { Rpc } from './rpc';
import { registerSsh } from './ssh';
import { moveToTrash } from './trash';
import { confirmUpload, fetchToTemp, projectFor, remotePathFor, resolveTarget, setExcluded, summary, type Context } from './context';
import { registerRemote } from './remote';
import { registerSync } from './sync';
import { registerAutoUpload } from './autoUpload';
import { registerSettings } from './settings';

// stdout is the protocol channel: anything a dependency prints must not corrupt it.
// eslint-disable-next-line no-console
console.log = console.info = console.warn = console.debug = (...args: unknown[]) => process.stderr.write(`${args.map(String).join(' ')}\n`);

interface InitParams {
  stateDir: string;
  globalServersFile?: string;
  knownHostsFiles?: string[];
  logLevel?: LogLevel;
  timeoutSeconds?: number;
  idleCloseSeconds?: number;
}

const rpc = new Rpc(process.stdin, process.stdout);

let ctx: Context | undefined;

const ready = (): Context => {
  if (!ctx) throw new Error('iRemote server is not initialized.');
  return ctx;
};

/** Conflict prompts are shown one at a time even when several uploads run in parallel (as in VS Code). */
const createConflictPrompt = (queue: TransferQueue) => {
  let chain: Promise<unknown> = Promise.resolve();
  const ask = async (info: ConflictInfo): Promise<ConflictDecision> => {
    const name = basename(info.localPath);
    for (;;) {
      const modified = info.remote.mtime ? new Date(info.remote.mtime).toLocaleString() : 'unknown';
      const upload = info.direction === 'upload';
      const choice = await confirm(
        rpc,
        upload ? `"${name}" on ${info.target.server.name} has changed.` : `Your local "${name}" has changes.`,
        `${info.reason}\nRemote: ${info.remotePath}\nModified: ${modified}, ${info.remote.size} bytes\n${upload ? 'Uploading will overwrite the remote version.' : 'Downloading will overwrite your local version.'}`,
        ['Overwrite', 'Compare', 'Skip'],
      );
      if (choice === 'Compare') {
        const { tmpPath } = await fetchToTemp(ready(), info.target, info.remotePath);
        await rpc.request('diff', { local: info.localPath, remote: tmpPath, title: `${name} (${info.target.server.name} ↔ Local)` });
        continue;
      }
      if (choice === 'Overwrite') return 'overwrite';
      if (choice === 'Skip') return 'skip';
      void queue.cancel(info.target.server.id);
      throw new RemoteError('Cancelled', upload ? 'Upload cancelled.' : 'Download cancelled.');
    }
  };
  return (info: ConflictInfo): Promise<ConflictDecision> => {
    const next = chain.then(() => ask(info));
    chain = next.catch(() => undefined);
    return next;
  };
};

registerRemote(rpc, ready);
registerSync(rpc, ready);
registerSettings(rpc, ready);
registerSsh(rpc, ready);
const autoUpload = registerAutoUpload(rpc, ready);

rpc.on('initialize', async (p: InitParams) => {
  const level = p.logLevel ?? 'brief';
  log.attach({
    error: (message) => rpc.notify('log', { level: 'error', message }),
    info: (message) => rpc.notify('log', { level: 'info', message }),
    debug: (message) => rpc.notify('log', { level: 'debug', message }),
    level: () => level,
  });
  const config = new NvimConfig(p.globalServersFile ?? defaultGlobalServersFile());
  await config.loadGlobal();
  const keychain = await detectKeychain();
  const credentials = new NvimCredentials(rpc, keychain, join(p.stateDir, 'known_hosts.json'), () => p.knownHostsFiles ?? []);
  const servers = new ServerManager(config, credentials, () => ({
    timeoutMs: (p.timeoutSeconds ?? 20) * 1000,
    idleCloseMs: (p.idleCloseSeconds ?? 300) * 1000,
  }));
  const queue = new TransferQueue(
    (id) => servers.poolById(id),
    (id) => (config.findServer(id) as NvimServer | undefined)?.project.config.options.concurrency ?? 4,
  );
  // Progress updates are throttled by the queue (≤ 5/s per task); the plugin's File Transfer view shows them live.
  queue.on('changed', (t) => {
    rpc.notify('transfer', {
      id: t.id,
      kind: t.kind,
      server: t.serverName,
      source: t.source,
      target: t.target,
      status: t.status,
      error: t.error,
      bytes: t.bytes,
      total: t.total,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      pending: queue.pendingCount,
    });
  });
  queue.on('idle', () => rpc.notify('idle', {}));
  const cache = new StateCache(join(p.stateDir, 'sync-state.json'));
  await cache.load();
  const trashLocal = async (paths: string[], ask: boolean): Promise<string[]> => {
    if (ask) {
      const shown = paths.slice(0, 8).join('\n') + (paths.length > 8 ? `\n… and ${paths.length - 8} more` : '');
      if ((await confirm(rpc, `Move ${paths.length} local item(s) that no longer exist on the server to the trash?`, shown, ['Move to Trash', 'Cancel'])) !== 'Move to Trash') return [];
    }
    const removed: string[] = [];
    for (const p of paths) {
      try {
        await moveToTrash(p);
        removed.push(p);
      } catch (e) {
        log.error(`Moving ${p} to the trash failed`, e);
      }
    }
    return removed;
  };
  const deployer = new Deployer(queue, cache, { onConflict: createConflictPrompt(queue), log: (m) => log.info(m), trashLocal }, (id) => servers.poolById(id));
  const tmpRoot = await fs.mkdtemp(join(tmpdir(), 'iremote-nvim-'));
  ctx = { rpc, config, credentials, servers, queue, cache, deployer, sync: new SyncEngine(deployer, cache), tmpRoot, stateDir: p.stateDir, editorSaves: new Map() };
  config.onDidChange(() => {
    autoUpload.rewatch();
    rpc.notify('configChanged', {});
  });
  return { keychain: keychain.persistent, problems: config.problems };
});

rpc.on('status', async ({ path }: { path: string }) => {
  const { config } = ready();
  const project = await config.projectFor(path);
  if (!project) return { project: null };
  const server = config.defaultServer(project);
  const mapped = server ? config.target(server).mapper.isDeployable(path) : false;
  return {
    project: project.root,
    server: server ? { id: server.id, name: server.name, type: server.type } : null,
    autoUpload: project.config.options.autoUpload,
    mapped,
    problems: project.errors,
  };
});

rpc.on('servers', async ({ path }: { path: string }) => {
  const c = ready();
  const project = await projectFor(c, path);
  return {
    project: project.root,
    defaultServer: project.config.defaultServer ?? null,
    servers: c.config.servers(project).map((s) => ({
      id: s.id,
      name: s.name,
      type: s.type,
      host: s.type === 'local' ? s.rootPath : s.host,
      scope: s.scope,
      connected: c.servers.isConnected(s.id),
    })),
  };
});

rpc.on('setDefaultServer', async ({ path, serverId }: { path: string; serverId: string | null }) => {
  const c = ready();
  const project = await projectFor(c, path);
  if (serverId && !c.config.findServer(serverId, project)) throw new Error(`Unknown server "${serverId}".`);
  await c.config.setDefaultServer(project, serverId ?? undefined);
  return true;
});

rpc.on('setAutoUpload', async ({ path, mode }: { path: string; mode: AutoUploadMode }) => {
  if (!['always', 'onExplicitSave', 'never'].includes(mode)) throw new Error(`Invalid mode "${mode}".`);
  const c = ready();
  const project = await projectFor(c, path);
  if (mode !== 'never') {
    // The checks PhpStorm makes before switching automatic upload on.
    const server = c.config.defaultServer(project);
    if (!server) throw new Error('Automatic upload needs a default server (:IRemote server).');
    if (server.type === 'inplace') throw new Error(`Default server "${server.name}" does not need automatic upload: it already contains the project (In place).`);
    if (!c.config.target(server).mapper.hasMappings) throw new Error(`Automatic upload will not work, because default server "${server.name}" has no valid mappings.`);
  }
  await c.config.setAutoUpload(project, mode);
  return true;
});

rpc.on('upload', async ({ paths, serverId }: { paths: string[]; serverId?: string }) => {
  const c = ready();
  const { server, target } = await resolveTarget(c, paths[0], serverId);
  paths.forEach((p) => remotePathFor(target, p));
  await confirmUpload(rpc, server, target, paths);
  const checkConflict = target.options.warnOnNewerRemote !== 'none';
  const single = paths.length === 1 && (await fs.stat(paths[0]).then((s) => s.isFile(), () => false));
  const result = single
    ? await c.deployer.uploadFile(target, paths[0], checkConflict, undefined, { skipUpToDate: !target.options.overwriteUpToDate })
    : await c.deployer.upload(target, paths, checkConflict);
  return summary(server, result);
});

rpc.on('download', async ({ paths, serverId }: { paths: string[]; serverId?: string }) => {
  const c = ready();
  const { server, target } = await resolveTarget(c, paths[0], serverId);
  const result = await c.deployer.download(target, paths.map((p) => remotePathFor(target, p)));
  return summary(server, result);
});

/** Remote versions already reported per local path, so each server-side change is announced once. */
const announced = new Map<string, string>();

/**
 * "Notify about remote changes" for local files (checked on FocusGained): which of these mapped files changed on the
 * project's default server since the last upload or download. Only servers that connect without a prompt are asked.
 */
rpc.on('localRemoteCheck', async ({ paths }: { paths: string[] }) => {
  const c = ready();
  const changed: { path: string; remotePath: string; server: string; localEdits: boolean }[] = [];
  for (const path of paths) {
    try {
      const project = await c.config.projectFor(path);
      if (!project?.config.options.notifyRemoteChanges) continue;
      const server = c.config.defaultServer(project);
      if (!server || !c.servers.canConnectQuietly(server)) continue;
      const target = c.config.target(server);
      const remotePath = target.mapper.isDeployable(path) ? target.mapper.toRemote(path) : undefined;
      const record = remotePath && c.cache.get(server.id, remotePath);
      if (!remotePath || !record) continue;
      const st = await c.deployer.withClient(target, (cl) => cl.stat(remotePath));
      if (!st || st.type === 'dir' || remoteUnchanged(st, record)) continue;
      const version = `${st.size}:${st.mtime}`;
      if (announced.get(path) === version) continue;
      announced.set(path, version);
      const local = await fs.stat(path).catch(() => undefined);
      const localEdits = !local || !localUnchanged({ size: local.size, mtime: local.mtimeMs }, record);
      changed.push({ path, remotePath, server: server.name, localEdits });
    } catch {
      // Offline or not configured: nothing to report.
    }
  }
  return changed;
});

/** Download that always transfers (the user asked for the server version, e.g. from a remote-change notice). */
rpc.on('downloadReplacing', async ({ path }: { path: string }) => {
  const c = ready();
  const { server, target } = await resolveTarget(c, path);
  return summary(server, await c.deployer.downloadFile(target, remotePathFor(target, path), path, undefined, { confirmed: true }));
});

/** Deployment > Exclude Path / Include Path for local files (default server unless `serverId`). */
rpc.on('setExcluded', async ({ path, include, serverId }: { path: string; include: boolean; serverId?: string }) => {
  const c = ready();
  const { server } = await resolveTarget(c, path, serverId);
  await setExcluded(c, server, 'excludedLocal', path, include);
  return { server: server.name };
});

rpc.on('fetchRemote', async ({ path, serverId }: { path: string; serverId?: string }) => {
  const c = ready();
  const { server, target } = await resolveTarget(c, path, serverId);
  const remotePath = remotePathFor(target, path);
  const { tmpPath, exists } = await fetchToTemp(c, target, remotePath);
  return { tmpPath, remotePath, exists, server: server.name };
});

rpc.on('webUrl', async ({ path, serverId }: { path: string; serverId?: string }) => {
  const { target } = await resolveTarget(ready(), path, serverId);
  return target.mapper.webUrlForLocal(path) ?? null;
});

rpc.on('reload', async () => {
  await ready().config.reload();
  return ready().config.problems;
});

rpc.on('cancel', async ({ serverId }: { serverId?: string }) => {
  await ready().queue.cancel(serverId);
  return true;
});

rpc.on('disconnect', async ({ serverId }: { serverId?: string }) => {
  await ready().servers.disconnect(serverId);
  return true;
});

rpc.on('forgetCredentials', async ({ path, serverId }: { path: string; serverId?: string }) => {
  const c = ready();
  const { server } = await resolveTarget(c, path, serverId);
  await c.credentials.forget(server.id);
  if (server.type === 'sftp') await c.credentials.forgetHostKeys(server.host, server.port ?? 22);
  return server.name;
});

const shutdown = async () => {
  autoUpload.dispose();
  if (ctx) {
    await ctx.cache.flush().catch(() => undefined);
    ctx.servers.dispose();
    ctx.config.dispose();
    await fs.rm(ctx.tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
  process.exit(0);
};

rpc.on('shutdown', () => {
  setImmediate(() => void shutdown());
  return true;
});

rpc.start(() => void shutdown());
