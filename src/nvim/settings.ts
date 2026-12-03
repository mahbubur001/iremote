/**
 * Deployment settings dialog for Neovim (PhpStorm: Settings → Deployment): read the project configuration, save an
 * edited copy (validated by the same normalizer as VS Code), test a server before saving, and manage its secrets.
 */
import { normalizeGlobalConfig, normalizeProjectConfig, normalizeServer } from '../config/normalize';
import { mergeGlobalServers } from '../config/globalServers';
import type { RemoteClient } from '../protocol/types';
import { SERVER_TYPE_LABELS, defaultOptions, defaultPort, type GlobalServer, type ProjectConfigFile } from '../config/schema';

/** Connection settings of a global server (its mappings and excluded paths stay per project). */
const connectionOnly = (s: Record<string, unknown>): GlobalServer => {
  const { mappings: _m, excludedLocal: _l, excludedRemote: _r, scope: _s, project: _p, ...rest } = s;
  return rest as unknown as GlobalServer;
};
import { errorMessage } from '../protocol/types';
import type { SecretKind } from '../config/CredentialProvider';
import type { Context } from './context';
import type { Rpc } from './rpc';

export const registerSettings = (rpc: Rpc, getCtx: () => Context): void => {
  rpc.on('configGet', async ({ path }: { path: string }) => {
    const ctx = getCtx();
    const project = (await ctx.config.projectFor(path)) ?? (await ctx.config.ensureProject(path));
    const globals = ctx.config.servers(project).filter((s) => s.scope === 'global');
    return {
      root: project.root,
      configPath: project.configPath,
      config: project.config,
      // Global (IDE-level) servers, shared with VS Code; mappings/excludes are per project (globalServerData).
      globalServers: globals.map(({ project: _p, scope: _s, ...rest }) => rest),
      problems: project.errors,
      typeLabels: SERVER_TYPE_LABELS,
      defaultOptions: defaultOptions(),
      defaultPorts: Object.fromEntries(Object.keys(SERVER_TYPE_LABELS).map((t) => [t, defaultPort(t as never) ?? null])),
    };
  });

  /**
   * Saves the project file and, when given, the global servers: only the ones added, changed or removed in this dialog
   * (compared with `openedGlobals`) are applied to servers.json as it is on disk now, so VS Code's edits survive.
   */
  rpc.on(
    'configSave',
    async ({ root, config, globals, openedGlobals }: { root: string; config: ProjectConfigFile; globals?: Record<string, unknown>[]; openedGlobals?: Record<string, unknown>[] }) => {
      const ctx = getCtx();
      const project = await ctx.config.ensureProject(root);
      const errors: string[] = [];
      normalizeProjectConfig(config, errors);
      if (globals) normalizeGlobalConfig({ version: 1, servers: globals.map(connectionOnly) }, errors);
      if (errors.length) return { saved: false, errors };
      if (globals) {
        const edited = globals.map(connectionOnly);
        const opened = (openedGlobals ?? []).map(connectionOnly);
        await ctx.config.updateGlobal((onDisk) => mergeGlobalServers(onDisk, opened, edited));
      }
      await ctx.config.saveProject(project, config);
      return { saved: true, errors: [], configPath: project.configPath };
    },
  );

  /** Runs `fn` on a one-off connection made from a (possibly unsaved) server definition. */
  const withServer = async <T>(server: Record<string, unknown>, fn: (c: RemoteClient) => Promise<T>): Promise<T> => {
    const errors: string[] = [];
    const s = normalizeServer(server, 0, errors);
    if (!s) throw new Error(errors.join('; ') || 'Invalid server definition.');
    const conn = await getCtx().servers.connectClient(s);
    try {
      return await fn(conn.client);
    } finally {
      await conn.client.close().catch(() => undefined);
      conn.cleanup?.();
    }
  };

  /** "Autodetect": the folder the server puts the user in after login. */
  rpc.on('detectRoot', ({ server }: { server: Record<string, unknown> }) => withServer(server, (c) => c.homeDir()));

  /** Folders of a server path (home folder when empty), for picking the root path. */
  rpc.on('browseRemote', ({ server, path }: { server: Record<string, unknown>; path?: string }) =>
    withServer(server, async (c) => {
      const dir = path || (await c.homeDir());
      const dirs = (await c.list(dir)).filter((e) => e.type === 'dir' || e.targetType === 'dir').map((e) => e.name);
      return { path: dir, dirs: dirs.sort((a, b) => a.localeCompare(b)) };
    }),
  );

  /** Connects with the (possibly unsaved) server definition and lists its root path. */
  rpc.on('testConnection', async ({ server }: { server: Record<string, unknown> }) => {
    const ctx = getCtx();
    const errors: string[] = [];
    const s = normalizeServer(server, 0, errors);
    if (!s) return { ok: false, message: errors.join('; ') || 'Invalid server definition.' };
    let conn: Awaited<ReturnType<typeof ctx.servers.connectClient>> | undefined;
    try {
      conn = await ctx.servers.connectClient(s);
      const root = s.rootPath || '/';
      const st = await conn.client.stat(root);
      if (!st) return { ok: false, message: `Connected, but the root path ${root} does not exist.` };
      const entries = await conn.client.list(root);
      return { ok: true, message: `Connected to ${s.name}: ${root} (${entries.length} entries).` };
    } catch (e) {
      return { ok: false, message: errorMessage(e) };
    } finally {
      await conn?.client.close().catch(() => undefined);
      conn?.cleanup?.();
    }
  });

  rpc.on('setSecret', async ({ serverId, kind, value }: { serverId: string; kind: SecretKind; value: string }) => {
    return getCtx().credentials.store(serverId, kind, value);
  });

  rpc.on('hasSecret', async ({ serverId, kind }: { serverId: string; kind: SecretKind }) => {
    return (await getCtx().credentials.getStored(serverId, kind)) !== undefined;
  });

  rpc.on('forgetSecret', async ({ serverId }: { serverId: string }) => {
    await getCtx().credentials.forget(serverId);
    return true;
  });
};
