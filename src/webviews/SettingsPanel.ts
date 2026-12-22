import * as vscode from 'vscode';
import { relative, isAbsolute, join, sep, posix } from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import type { Services } from '../services';
import type { Project, ResolvedServer } from '../config/ConfigStore';
import type { GlobalServer, ProjectConfigFile, ServerConfig } from '../config/schema';
import type { RemoteClient } from '../protocol/types';
import { errorMessage, RemoteError } from '../protocol/types';
import { log } from '../util/log';
import { mergeGlobalServers } from '../config/globalServers';
import { webviewHtml } from './html';
import type { SecretChange, SettingsToHost, SettingsToWebview, UiProject, UiServer } from '../../webview/shared/protocol';

const SETTINGS_VIEW_TYPE = 'iremote.deploymentSettings';
const SETTINGS_SCHEME = 'iremote-settings';
/**
 * Placeholder resource the popup is opened on (never read). Its own scheme keeps the breadcrumb bar away, and a path
 * at the workspace root makes VS Code show no folder next to the popup title.
 */
const settingsUri = (): vscode.Uri => {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.path ?? '/';
  return vscode.Uri.from({ scheme: SETTINGS_SCHEME, path: posix.join(root, 'Deployment.iremote-deployment') });
};
/** VS Code's internal MODAL_EDITOR_GROUP and AUX_WINDOW_GROUP. */
const MODAL_GROUP = -4;
const AUX_WINDOW_GROUP = -3;

const projectKey = (p: Project) => p.folder.uri.toString();

const toUi = (s: ResolvedServer): UiServer => {
  const { project: _p, ...rest } = s;
  return rest;
};

const fromUi = (s: UiServer): ServerConfig => {
  const { scope: _s, ...rest } = s;
  return rest;
};

const connectionOnly = (s: UiServer): GlobalServer => {
  const { scope: _s, mappings: _m, excludedLocal: _l, excludedRemote: _r, ...rest } = s;
  return rest;
};

/** Fields that decide how the dialog connects; editing others (name, root path, mappings) keeps its connection. */
const connectionKey = (s: UiServer, secret: SecretChange | undefined): string =>
  JSON.stringify([
    s.id, s.type, s.host, s.port, s.username, s.auth, s.privateKeyPath, s.sshConfigHost, s.jumpHost, s.passive,
    s.allowUntrustedCertificate, s.trustedCertificateFingerprint, s.webdavAuth, s.encoding, s.disableTls13, s.sudo, s.sftpServerPath, s.hiddenFiles, s.alwaysUseList, s.listInFolder,
    secret?.password, secret?.passphrase,
  ]);

/** The dialog closes its connection after this long without a request. */
const SESSION_IDLE_MS = 3 * 60_000;

type RequestResult = { ok: boolean; message?: string; path?: string; entries?: { name: string; isDir: boolean }[] };

const byDirThenName = (a: { name: string; isDir: boolean }, b: { name: string; isDir: boolean }) =>
  Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name);

/** Connection settings of the global servers shown in the dialog (the first copy wins: all projects share them). */
const globalServersOf = (projects: UiProject[]): GlobalServer[] => {
  const byId = new Map<string, GlobalServer>();
  for (const p of projects) for (const sv of p.servers) if (sv.scope === 'global' && !byId.has(sv.id)) byId.set(sv.id, connectionOnly(sv));
  return [...byId.values()];
};

/** PhpStorm-style "Deployment" settings dialog: servers (Connection / Mappings / Excluded Paths) and Options. */
export class SettingsPanel {
  private static current?: SettingsPanel;
  private readonly disposables: vscode.Disposable[] = [];

  /** Global servers as the dialog last received them; saving applies only the differences to servers.json. */
  private openedGlobals: GlobalServer[] = [];

  /**
   * The dialog's connection to the server being edited. Test connection, Browse and Autodetect open it (and may ask
   * for a password); path suggestions only reuse it, so typing never triggers a login prompt. Requests run one at a
   * time because FTP connections cannot overlap commands.
   */
  private session?: { key: string; client: RemoteClient; cleanup?: () => void; queue: Promise<unknown>; idle?: ReturnType<typeof setTimeout> };
  private connecting?: { key: string; promise: Promise<RemoteClient> };

  private static pendingServer?: string;
  private static pendingModal = false;

  /**
   * "popup" opens the panel in VS Code's modal editor (a centered dialog over the window, `workbench.editor.useModal`),
   * "window" in a new floating window. The public API cannot target either group, so both go through
   * `_workbench.openWith` with the internal group (-4 modal, -3 new window) and a custom editor on a placeholder
   * resource. The panel is opened straight into its target: moving "the active editor" afterwards could move another
   * tab (e.g. a terminal) if focus changed in between. If the command is unavailable it opens as an editor tab.
   */
  static register(s: Services): vscode.Disposable {
    return vscode.window.registerCustomEditorProvider(
      SETTINGS_VIEW_TYPE,
      {
        openCustomDocument: (uri) => ({ uri, dispose: () => undefined }),
        resolveCustomEditor: (doc, panel) => {
          if (doc.uri.scheme !== SETTINGS_SCHEME || SettingsPanel.current) {
            panel.dispose();
            return;
          }
          panel.title = 'Deployment';
          panel.webview.options = SettingsPanel.webviewOptions(s);
          SettingsPanel.current = new SettingsPanel(s, panel, SettingsPanel.pendingServer, SettingsPanel.pendingModal);
          SettingsPanel.pendingServer = undefined;
        },
      } satisfies vscode.CustomReadonlyEditorProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    );
  }

  static show(s: Services, serverId?: string): void {
    if (SettingsPanel.current) {
      // reveal() would pull a modal editor out of its popup; it is on top already.
      if (!SettingsPanel.current.modal) SettingsPanel.current.panel.reveal();
      void SettingsPanel.current.sendInit(serverId);
      return;
    }
    const openIn = vscode.workspace.getConfiguration('iremote').get<string>('settings.openIn', 'popup');
    if (openIn === 'editor') return SettingsPanel.open(s, serverId);
    const modal = openIn === 'popup' && vscode.workspace.getConfiguration('workbench.editor').get<string>('useModal', 'off') !== 'off';
    SettingsPanel.pendingServer = serverId;
    SettingsPanel.pendingModal = modal;
    const fallback = (why: string) => {
      log.info(`Deployment ${modal ? 'popup' : 'window'} unavailable (${why}), using an editor tab`);
      SettingsPanel.pendingServer = undefined;
      if (!SettingsPanel.current) SettingsPanel.open(s, serverId);
    };
    // The editor is resolved before the command returns; nothing open afterwards means the internal command changed.
    void Promise.resolve(
      vscode.commands.executeCommand('_workbench.openWith', settingsUri(), SETTINGS_VIEW_TYPE, [modal ? MODAL_GROUP : AUX_WINDOW_GROUP, { pinned: true }]),
    ).then(
      () => SettingsPanel.current || fallback('no editor opened'),
      (e) => fallback(errorMessage(e)),
    );
  }

  private static webviewOptions(s: Services): vscode.WebviewOptions {
    return { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(s.context.extensionUri, 'dist', 'webview')] };
  }

  private static open(s: Services, serverId: string | undefined): void {
    const panel = vscode.window.createWebviewPanel('iremote.settings', 'Deployment', vscode.ViewColumn.Active, {
      ...SettingsPanel.webviewOptions(s),
      retainContextWhenHidden: true,
    });
    SettingsPanel.current = new SettingsPanel(s, panel, serverId);
  }

  private constructor(
    private readonly s: Services,
    private readonly panel: vscode.WebviewPanel,
    private initialServer?: string,
    private readonly modal = false,
  ) {
    panel.iconPath = {
      light: vscode.Uri.joinPath(s.context.extensionUri, 'media', 'settings-light.svg'),
      dark: vscode.Uri.joinPath(s.context.extensionUri, 'media', 'settings-dark.svg'),
    };
    panel.webview.html = webviewHtml(panel.webview, s.context.extensionUri, 'settings', 'Deployment');
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((m: SettingsToHost) => void this.onMessage(m)),
    );
  }

  private post(msg: SettingsToWebview): void {
    void this.panel.webview.postMessage(msg);
  }

  private activeProjectKey(): string {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const p = (uri && this.s.config.projectFor(uri)) ?? this.s.config.projects[0];
    return p ? projectKey(p) : '';
  }

  private async sendInit(selectedServer?: string): Promise<void> {
    const { config, credentials } = this.s;
    const projects: UiProject[] = config.projects.map((p) => ({
      key: projectKey(p),
      name: p.folder.name,
      root: p.root,
      defaultServer: p.config.defaultServer,
      groups: (p.config.groups ?? []).map((g) => ({ ...g, servers: [...g.servers] })),
      options: p.config.options,
      servers: config.servers(p).map(toUi),
    }));
    const secrets: Record<string, { hasPassword: boolean; hasPassphrase: boolean }> = {};
    for (const sv of config.uniqueServers()) {
      secrets[sv.id] = {
        hasPassword: (await credentials.getStored(sv.id, 'password')) !== undefined,
        hasPassphrase: (await credentials.getStored(sv.id, 'passphrase')) !== undefined,
      };
    }
    let active = this.activeProjectKey();
    if (selectedServer) {
      const owner = config.projects.find((p) => config.servers(p).some((x) => x.id === selectedServer));
      if (owner) active = projectKey(owner);
    }
    this.openedGlobals = globalServersOf(projects);
    const logLevel = vscode.workspace.getConfiguration('iremote').get<'errors' | 'brief' | 'details'>('log.level', 'brief');
    this.post({ type: 'init', projects, activeProject: active, selectedServer, secrets, problems: config.problems, pathSeparator: sep, logLevel });
  }

  private project(key: string): Project | undefined {
    return this.s.config.projects.find((p) => projectKey(p) === key);
  }

  private async onMessage(m: SettingsToHost): Promise<void> {
    switch (m.type) {
      case 'ready':
        await this.sendInit(this.initialServer);
        this.initialServer = undefined;
        return;
      case 'cancel':
        this.panel.dispose();
        return;
      case 'save':
        if (m.logLevel !== vscode.workspace.getConfiguration('iremote').get('log.level', 'brief')) {
          await vscode.workspace.getConfiguration('iremote').update('log.level', m.logLevel, vscode.ConfigurationTarget.Global);
        }
        return this.save(m.projects, m.secrets, m.close);
      case 'test':
        return this.withSession(m.requestId, m.server, m.secret, 'fresh', async (c) => {
          const root = m.server.rootPath || '/';
          const st = await c.stat(root);
          if (!st) return { ok: false, message: `Connected, but the root path "${root}" does not exist.` };
          if (st.type !== 'dir' && st.targetType !== 'dir') return { ok: false, message: `Connected, but "${root}" is not a directory.` };
          await c.list(root);
          return { ok: true, message: `Connected to ${m.server.name || m.server.host} successfully.` };
        });
      case 'detectRoot':
        return this.withSession(m.requestId, m.server, m.secret, 'connect', async (c) => ({ ok: true, path: await c.homeDir() }));
      case 'listDir': {
        if (m.side === 'local') return this.listLocal(m.requestId, m.projectKey, m.path);
        if (!m.server) return this.post({ type: 'result', requestId: m.requestId, ok: false, message: 'No server.' });
        return this.withSession(m.requestId, m.server, m.secret, m.connect ? 'connect' : 'reuse', async (c) => {
          const path = m.path || (await c.homeDir());
          try {
            const entries = (await c.list(path)).map((e) => ({ name: e.name, isDir: e.type === 'dir' || e.targetType === 'dir' })).sort(byDirThenName);
            return { ok: true, path, entries };
          } catch (e) {
            if (e instanceof RemoteError && e.code === 'NotFound') return { ok: false, message: `${path} does not exist on the server (yet) — the path is kept as typed.` };
            throw e;
          }
        });
      }
      case 'browseLocal': {
        const project = this.project(m.projectKey);
        const base = project?.folder.uri;
        const start = m.current && isAbsolute(m.current) ? vscode.Uri.file(m.current) : base && m.current ? vscode.Uri.joinPath(base, m.current) : base;
        const picked = await vscode.window.showOpenDialog({
          defaultUri: start,
          canSelectFiles: !m.folders,
          canSelectFolders: m.folders,
          canSelectMany: false,
          openLabel: 'Select',
        });
        if (!picked?.[0]) return this.post({ type: 'result', requestId: m.requestId, ok: false });
        let path = picked[0].fsPath;
        if (m.relative && project) {
          const rel = relative(project.root, path);
          if (!rel.startsWith('..') && !isAbsolute(rel)) path = rel.split(sep).join('/');
        }
        return this.post({ type: 'result', requestId: m.requestId, ok: true, path });
      }
    }
  }

  /** Lists a project folder (relative to the project root) or an absolute local folder for the path suggestions. */
  private async listLocal(requestId: number, key: string, path: string): Promise<void> {
    const project = this.project(key);
    const dir = isAbsolute(path) ? path : project ? join(project.root, path) : undefined;
    if (!dir) return this.post({ type: 'result', requestId, ok: false, message: 'No project folder.' });
    try {
      const dirents = (await readdir(dir, { withFileTypes: true })).slice(0, 1000);
      const entries = await Promise.all(
        dirents.map(async (d) => ({
          name: d.name,
          isDir: d.isDirectory() || (d.isSymbolicLink() && (await stat(join(dir, d.name)).then((st) => st.isDirectory(), () => false))),
        })),
      );
      this.post({ type: 'result', requestId, ok: true, path, entries: entries.sort(byDirThenName) });
    } catch (e) {
      this.post({ type: 'result', requestId, ok: false, message: errorMessage(e) });
    }
  }

  /**
   * Runs `fn` on the dialog's connection. `reuse` answers "notConnected" when there is none for these settings,
   * `connect` opens one if needed, `fresh` always reconnects (Test connection).
   */
  private async withSession(
    requestId: number,
    ui: UiServer,
    secret: SecretChange | undefined,
    mode: 'reuse' | 'connect' | 'fresh',
    fn: (c: RemoteClient) => Promise<RequestResult>,
  ): Promise<void> {
    try {
      const client = await this.sessionClient(ui, secret, mode);
      if (!client) return this.post({ type: 'result', requestId, ok: false, code: 'notConnected' });
      const session = this.session;
      const run = (session?.queue ?? Promise.resolve()).then(() => fn(client));
      if (session) session.queue = run.catch(() => undefined);
      this.post({ type: 'result', requestId, ...(await run) });
    } catch (e) {
      if (mode !== 'reuse') log.error(`Deployment settings: ${ui.name}`, e);
      if (!this.session?.client.connected) await this.closeSession();
      this.post({ type: 'result', requestId, ok: false, message: errorMessage(e) });
    } finally {
      this.touchSession();
    }
  }

  private async sessionClient(ui: UiServer, secret: SecretChange | undefined, mode: 'reuse' | 'connect' | 'fresh'): Promise<RemoteClient | undefined> {
    const key = connectionKey(ui, secret);
    if (mode !== 'fresh') {
      if (this.session?.key === key && this.session.client.connected) return this.session.client;
      if (this.connecting?.key === key) return this.connecting.promise;
      if (mode === 'reuse') return undefined;
    }
    await this.closeSession();
    const server = fromUi(ui);
    if (secret?.password !== undefined) this.s.credentials.setSession(server.id, 'password', secret.password);
    if (secret?.passphrase !== undefined) this.s.credentials.setSession(server.id, 'passphrase', secret.passphrase);
    const promise = this.s.servers.connectClient(server).then(({ client, cleanup }) => {
      this.session = { key, client, cleanup, queue: Promise.resolve() };
      client.onClose(() => {
        if (this.session?.client === client) void this.closeSession();
      });
      return client;
    });
    this.connecting = { key, promise };
    try {
      return await promise;
    } finally {
      if (this.connecting?.promise === promise) this.connecting = undefined;
    }
  }

  private touchSession(): void {
    const session = this.session;
    if (!session) return;
    if (session.idle) clearTimeout(session.idle);
    session.idle = setTimeout(() => this.session === session && void this.closeSession(), SESSION_IDLE_MS);
  }

  private async closeSession(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (!session) return;
    if (session.idle) clearTimeout(session.idle);
    await session.client.close().catch(() => undefined);
    session.cleanup?.();
  }

  private async save(projects: UiProject[], secrets: Record<string, SecretChange>, close: boolean): Promise<void> {
    const { config, credentials, cache, servers } = this.s;
    const before = new Set(config.allServers().map((x) => x.id));
    try {
      const opened = this.openedGlobals;
      await config.updateGlobal((onDisk) => mergeGlobalServers(onDisk, opened, globalServersOf(projects)));

      for (const p of projects) {
        const project = this.project(p.key);
        if (!project) continue;
        const touched = project.exists || p.servers.length > 0;
        if (!touched) continue;
        const file: ProjectConfigFile = {
          version: 1,
          defaultServer: p.defaultServer,
          groups: p.groups.length ? p.groups.map((g) => ({ id: g.id, name: g.name.trim() || g.id, servers: g.servers })) : undefined,
          options: p.options,
          servers: p.servers.filter((x) => x.scope === 'project').map(fromUi),
          globalServerData: Object.fromEntries(
            p.servers.filter((x) => x.scope === 'global').map((x) => [x.id, { mappings: x.mappings, excludedLocal: x.excludedLocal, excludedRemote: x.excludedRemote }]),
          ),
        };
        await config.saveProject(project, file);
      }

      for (const [id, change] of Object.entries(secrets)) {
        for (const kind of ['password', 'passphrase'] as const) {
          const value = change[kind];
          const persist = kind === 'password' ? change.savePassword : change.savePassphrase;
          if (value !== undefined) {
            if (persist) await credentials.store(id, kind, value);
            else {
              await credentials.forget(id, kind);
              credentials.setSession(id, kind, value);
            }
          } else if (!persist) {
            await credentials.forget(id, kind);
          }
        }
      }

      const after = new Set(config.allServers().map((x) => x.id));
      for (const id of before) {
        if (after.has(id)) continue;
        await credentials.forget(id);
        cache.forgetServer(id);
        await servers.disconnect(id);
      }
      this.post({ type: 'saved', ok: true, problems: config.problems });
      if (close) this.panel.dispose();
      else await this.sendInit();
    } catch (e) {
      log.error('Saving deployment settings failed', e);
      this.post({ type: 'saved', ok: false, message: errorMessage(e) });
    }
  }

  private dispose(): void {
    SettingsPanel.current = undefined;
    void this.closeSession();
    this.disposables.forEach((d) => d.dispose());
  }
}
