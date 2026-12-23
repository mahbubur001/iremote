import * as vscode from 'vscode';
import { posix, basename } from 'node:path';
import type { ConfigStore, Project, ResolvedServer } from '../config/ConfigStore';
import type { ServerManager } from '../core/ServerManager';
import type { TransferQueue } from '../core/TransferQueue';
import type { StateCache } from '../core/StateCache';
import { sameTime } from '../core/compare';
import { errorMessage, type RemoteEntry, type RemoteStat } from '../protocol/types';
import { parseRemoteUri, SCHEME } from '../fs/uri';
import { log } from '../util/log';
import { webviewHtml } from '../webviews/html';
import { formatDate, formatPermissions, formatSize, type DetailOptions } from './entryDetails';
import type { RemoteHostToHost, RemoteHostToWebview, RhIcon, RhRow, RhServer } from '../../webview/shared/protocol';
import { FileIconTheme } from './FileIconTheme';

export type RemoteNode =
  | { kind: 'server'; server: ResolvedServer }
  | { kind: 'entry'; server: ResolvedServer; path: string; stat: RemoteStat }
  | { kind: 'error'; server: ResolvedServer; path: string; message: string };

type EntryNode = Extract<RemoteNode, { kind: 'entry' }>;

const VIEW_ID = 'iremote.remoteHost';
/** 1.7.2 and older: one chosen server for the whole window (migrated into SELECTIONS_KEY). */
const SELECTED_KEY = 'iremote.remoteHost.selectedServer';
/** The server chosen in the Remote Host, per project root. */
const SELECTIONS_KEY = 'iremote.remoteHost.selectedServers';
/** Show Size / Show Date / Show Permissions: view state (like PhpStorm), synced with Settings Sync. */
const DETAILS_KEY = 'iremote.remoteHost.details';
const DETAIL_CONTEXT: Record<keyof DetailOptions, string> = {
  size: 'iremote.remoteHost.showSize',
  date: 'iremote.remoteHost.showDate',
  permissions: 'iremote.remoteHost.showPermissions',
  tooltips: 'iremote.remoteHost.showTooltips',
  symlinks: 'iremote.remoteHost.highlightSymlinks',
  mappings: 'iremote.remoteHost.highlightMappings',
};
/** Commands the view may run directly (toolbar, empty and error states). */
const VIEW_COMMANDS = new Set(['iremote.openSettings', 'iremote.remote.refresh', 'iremote.ssh.startSession', 'iremote.showLog']);

export interface TreeHandlers {
  dropFiles: (server: ResolvedServer, targetDir: string, files: vscode.Uri[]) => Promise<void>;
  move: (server: ResolvedServer, sources: string[], targetDir: string) => Promise<void>;
}

export const isDirStat = (st: RemoteStat): boolean => st.type === 'dir' || (st.type === 'symlink' && st.targetType === 'dir');

export const nodePath = (n: RemoteNode): string => (n.kind === 'server' ? n.server.rootPath || '/' : n.path);

/** "user@host:port" (the URL of a WebDAV server, the folder of a local one). */
const addressOf = (s: ResolvedServer): string =>
  s.type === 'local' || s.type === 'inplace' ? s.rootPath : s.type === 'webdav' ? s.host : `${s.username ? `${s.username}@` : ''}${s.host}${s.port ? `:${s.port}` : ''}`;

/**
 * PhpStorm's Remote Host tool window: one server at a time, its folders lazily listed. Rendered by a webview
 * (webview/remote) for the server switcher, columns, row states and menus a tree view cannot show; the commands keep
 * receiving the same `RemoteNode`s they got from the former tree view. VS Code forwards key presses from webviews to
 * its keybindings, but not as `focusedView`: the view reports tree focus as `iremote.remoteHost.focus` instead.
 */
export class RemoteHostTree implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private view?: vscode.WebviewView;
  private handlers?: TreeHandlers;
  private selected: RemoteNode[] = [];
  /** Listed entries by server and path: menu commands get nodes with their real stats. */
  private readonly known = new Map<string, EntryNode>();
  private readonly edits = new Map<number, (value: string | undefined) => void>();
  private editSeq = 0;
  private clipboardFilled = false;
  private busyTimer?: ReturnType<typeof setTimeout>;
  private details?: DetailOptions;

  private readonly icons = new FileIconTheme();
  private iconEpoch = 0;
  /** Icon ids and font ids the webview already has (reset with each epoch and each new webview). */
  private readonly sentIcons = new Set<string>();
  private readonly sentFonts = new Set<string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly config: ConfigStore,
    private readonly servers: ServerManager,
    private readonly queue: TransferQueue,
    private readonly cache: StateCache,
  ) {
    this.disposables.push(
      this.icons,
      this.icons.onDidChange(() => {
        this.iconEpoch++;
        this.sentIcons.clear();
        this.sentFonts.clear();
        this.refresh();
      }),
      vscode.window.registerWebviewViewProvider(VIEW_ID, this, { webviewOptions: { retainContextWhenHidden: true } }),
      config.onDidChange(() => this.refresh()),
      servers.onDidChangeConnection(() => this.postState()),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('iremote.remoteHost') && this.refresh()),
      // Each project has its own server in the view: it follows the project of the active editor.
      vscode.window.onDidChangeActiveTextEditor(() => {
        const before = this.shownProject;
        if (this.currentProject()?.root !== before) this.refresh();
      }),
    );
    const busy = () => {
      if (!this.busyTimer) this.busyTimer = setTimeout(() => ((this.busyTimer = undefined), this.postBusy()), 200);
    };
    queue.on('changed', busy);
    queue.on('idle', busy);
    this.disposables.push({ dispose: () => (queue.off('changed', busy), queue.off('idle', busy)) });
    context.globalState.setKeysForSync([DETAILS_KEY]);
    this.updateDetailContext();
  }

  /** Drag-and-drop actions are supplied by the command layer, which owns the transfer logic. */
  setHandlers(handlers: TreeHandlers): void {
    this.handlers = handlers;
  }

  /** The rows selected in the view (what keybindings and commands without arguments act on). */
  get selection(): readonly RemoteNode[] {
    return this.selected;
  }

  private shownProject?: string;

  /** The project the view works for: the active editor's, else the one shown last, else the first. */
  currentProject(): Project | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const project =
      (uri?.scheme === 'file' ? this.config.projectFor(uri) : undefined) ??
      this.config.projects.find((p) => p.root === this.shownProject) ??
      this.config.projects[0];
    this.shownProject = project?.root;
    return project;
  }

  private selections(): Record<string, string> {
    const map = { ...this.context.workspaceState.get<Record<string, string>>(SELECTIONS_KEY) };
    const legacy = this.context.workspaceState.get<string>(SELECTED_KEY);
    const project = this.config.projects[0];
    if (legacy && project && !map[project.root]) map[project.root] = legacy;
    return map;
  }

  get selectedServerId(): string | undefined {
    const project = this.currentProject();
    return project ? this.selections()[project.root] : undefined;
  }

  /** Shows `id` for the current project (undefined: back to its default server, or nothing). */
  async selectServer(id: string | undefined): Promise<void> {
    const project = this.currentProject();
    if (project) {
      const map = this.selections();
      if (id) map[project.root] = id;
      else delete map[project.root];
      await this.context.workspaceState.update(SELECTIONS_KEY, map);
      await this.context.workspaceState.update(SELECTED_KEY, undefined);
    }
    this.selected = [];
    this.refresh();
  }

  /**
   * Like PhpStorm, Remote Host shows one server: the one chosen in this project, else the project's default server,
   * else none — it never connects to an arbitrary server by itself. The server is resolved for the current project
   * (shared servers get that project's mappings).
   */
  get currentServer(): ResolvedServer | undefined {
    const project = this.currentProject();
    if (!project) return undefined;
    const sel = this.selectedServerId;
    const chosen = sel ? (this.config.servers(project).find((s) => s.id === sel) ?? this.config.uniqueServers().find((s) => s.id === sel)) : undefined;
    return chosen ?? this.config.defaultServer(project);
  }

  /** Lists again: one folder (and what is open below it), or everything with the server list when no node is given. */
  refresh(node?: RemoteNode): void {
    if (!node) {
      this.postState();
      this.post({ type: 'invalidate' });
      return;
    }
    this.post({ type: 'invalidate', serverId: node.server.id, path: nodePath(node) });
  }

  collapseAll(): void {
    this.post({ type: 'collapseAll' });
  }

  /** Paste is offered while the Remote Host clipboard (or an Explorer copy) holds something. */
  setClipboard(filled: boolean): void {
    this.clipboardFilled = filled;
    this.post({ type: 'clipboard', filled });
  }

  /**
   * View options from the "…" menu. Kept in globalState rather than settings: an extension updated in place (without a
   * window reload) runs its new commands before VS Code registers its new settings, so writing a setting could fail.
   * 1.4.0 used settings; their values seed the state once.
   */
  detailOptions(): DetailOptions {
    this.details ??= this.storedDetails();
    return { ...this.details };
  }

  private storedDetails(): DetailOptions {
    const stored = this.context.globalState.get<Partial<DetailOptions>>(DETAILS_KEY);
    const legacy = vscode.workspace.getConfiguration('iremote.remoteHost');
    return {
      size: stored?.size ?? legacy.get('showSize', false),
      date: stored?.date ?? legacy.get('showDate', false),
      permissions: stored?.permissions ?? legacy.get('showPermissions', false),
      tooltips: stored?.tooltips ?? false,
      symlinks: stored?.symlinks ?? true,
      mappings: stored?.mappings ?? true,
    };
  }

  /** The options live in memory and are persisted: reading globalState right after writing it is not guaranteed. */
  async toggleDetail(which: keyof DetailOptions): Promise<void> {
    const opts = this.detailOptions();
    opts[which] = !opts[which];
    this.details = opts;
    this.updateDetailContext();
    this.postState();
    await this.context.globalState.update(DETAILS_KEY, opts);
  }

  /** Context keys the "…" menu uses to show "✓ Show …" for the enabled options. */
  private updateDetailContext(): void {
    const opts = this.detailOptions();
    for (const key of Object.keys(DETAIL_CONTEXT) as (keyof DetailOptions)[]) {
      void vscode.commands.executeCommand('setContext', DETAIL_CONTEXT[key], opts[key]);
    }
  }

  /** What the view shows for an entry: columns, deployment state and the flags its context menu needs. */
  rowFor(node: EntryNode): RhRow {
    const { server, path, stat } = node;
    const dir = isDirStat(stat);
    const target = this.config.target(server);
    const local = target.mapper.toLocal(path);
    const excluded = target.mapper.isRemoteExcluded(path);
    const rootIndex = target.mapper.remoteRoots.indexOf(path);
    const record = dir ? undefined : this.cache.get(server.id, path);
    const changed = !!record && (record.remoteSize !== stat.size || (!!stat.mtime && !!record.remoteMtime && !sameTime(record.remoteMtime, stat.mtime)));
    const perms = formatPermissions(stat);
    return {
      name: posix.basename(path),
      path,
      isDir: dir,
      isLink: stat.type === 'symlink',
      linkTarget: stat.linkTarget,
      size: dir ? '' : formatSize(stat.size),
      date: formatDate(stat.mtime),
      permissions: perms ? `${dir ? 'd' : stat.type === 'symlink' ? 'l' : '-'}${perms}` : '',
      state: excluded ? 'excluded' : local ? 'mapped' : 'unmapped',
      excludedListed: server.excludedRemote.some((e) => (e.replace(/\/+$/, '') || '/') === path),
      mappingRoot: rootIndex >= 0 ? basename(target.mapper.localRoots[rootIndex]) || server.project.folder.name : undefined,
      mappingLocal: rootIndex >= 0 ? vscode.workspace.asRelativePath(target.mapper.localRoots[rootIndex], true) : undefined,
      localPath: local && !excluded ? vscode.workspace.asRelativePath(local, true) : undefined,
      web: !!target.mapper.webUrlForRemote(path),
      chmod: server.type !== 'webdav',
      ssh: server.type === 'sftp',
      changed,
      mtime: stat.mtime,
      bytes: stat.size,
      mode: stat.mode !== undefined ? (stat.mode & 0o7777).toString(8).padStart(3, '0') : undefined,
      icon: dir ? this.icons.folderIcon(posix.basename(path), false) : this.icons.fileIcon(posix.basename(path)),
      iconOpen: dir ? this.icons.folderIcon(posix.basename(path), true) : undefined,
    };
  }

  /** Children of a node, sorted folders first (also the data source of the end-to-end tests). */
  async getChildren(node?: RemoteNode): Promise<RemoteNode[]> {
    if (!node) {
      const server = this.currentServer;
      return server ? [{ kind: 'server', server }] : [];
    }
    if (node.kind === 'error') return [];
    if (node.kind === 'entry' && !isDirStat(node.stat)) return [];
    const dir = nodePath(node);
    const { server } = node;
    let entries: RemoteEntry[];
    try {
      entries = await this.servers.pool(server).use((c) => c.list(dir));
    } catch (e) {
      return [{ kind: 'error', server, path: dir, message: errorMessage(e) }];
    }
    const showHidden = vscode.workspace.getConfiguration('iremote').get<boolean>('remoteHost.showHiddenFiles', true);
    return entries
      .filter((e) => showHidden || !e.name.startsWith('.'))
      .sort((a, b) => Number(isDirStat(b)) - Number(isDirStat(a)) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
      .map((e): EntryNode => {
        const n: EntryNode = { kind: 'entry', server, path: posix.join(dir, e.name), stat: e };
        this.known.set(`${server.id}\0${n.path}`, n);
        return n;
      });
  }

  getParent(node: RemoteNode): RemoteNode | undefined {
    if (node.kind === 'server') return undefined;
    const root = posix.normalize(node.server.rootPath || '/');
    const parent = posix.dirname(node.path);
    if (parent === root || parent === node.path || !parent.startsWith(root)) return { kind: 'server', server: node.server };
    return this.known.get(`${node.server.id}\0${parent}`) ?? { kind: 'entry', server: node.server, path: parent, stat: { type: 'dir', size: 0, mtime: 0 } };
  }

  /** Expands the view down to a remote path and selects it. */
  async reveal(server: ResolvedServer, path: string, stat: RemoteStat): Promise<void> {
    if (this.currentServer?.id !== server.id) await this.selectServer(server.id);
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    this.post({ type: 'reveal', serverId: server.id, path, expand: isDirStat(stat) });
  }

  /** PhpStorm's "Select Opened File in Remote Host": the active editor's remote file, or its mapped server path. */
  async revealActiveEditor(): Promise<void> {
    const uri = vscode.window.activeTextEditor?.document.uri ?? vscode.window.activeNotebookEditor?.notebook.uri;
    if (!uri) return;
    let server: ResolvedServer | undefined;
    let path: string | undefined;
    if (uri.scheme === SCHEME) {
      const parsed = parseRemoteUri(uri);
      server = this.config.findServer(parsed.serverId);
      path = parsed.path;
    } else if (uri.scheme === 'file') {
      const candidates = [this.currentServer, ...this.config.uniqueServers()].filter((s): s is ResolvedServer => !!s);
      server = candidates.find((s) => this.config.target(s).mapper.toRemote(uri.fsPath));
      path = server && this.config.target(server).mapper.toRemote(uri.fsPath);
    }
    if (!server || !path) {
      void vscode.window.showInformationMessage('The active file is not mapped to a deployment server.');
      return;
    }
    const target = server;
    const stat = await this.servers.pool(target).use((c) => c.stat(path!));
    if (!stat) {
      void vscode.window.showInformationMessage(`${path} does not exist on ${target.name} yet.`);
      return;
    }
    await this.reveal(target, path, stat);
  }

  /**
   * Inline name editor in the view (Rename, New ▸ File / Directory). Resolves to the entered name, undefined when
   * cancelled, or null when the view is not visible (callers fall back to an input box).
   */
  async editName(mode: 'rename' | 'newFile' | 'newFolder', path: string, value = ''): Promise<string | undefined | null> {
    if (!this.view?.visible) return null;
    const id = ++this.editSeq;
    const done = new Promise<string | undefined>((resolve) => this.edits.set(id, resolve));
    this.post({ type: 'editName', id, mode, path, value });
    return done;
  }

  // ---- Webview ---------------------------------------------------------------------------------

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.sentIcons.clear();
    this.sentFonts.clear();
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview')] };
    view.webview.html = webviewHtml(view.webview, this.context.extensionUri, 'remote', 'Remote Host');
    const subs = [
      view.webview.onDidReceiveMessage((m: RemoteHostToHost) => void this.onMessage(m).catch((e) => log.error('Remote Host', e))),
      view.onDidDispose(() => {
        this.view = undefined;
        for (const resolve of this.edits.values()) resolve(undefined);
        this.edits.clear();
        subs.forEach((d) => d.dispose());
      }),
    ];
  }

  private post(m: RemoteHostToWebview): void {
    void this.view?.webview.postMessage(m);
  }

  private postState(): void {
    if (!this.view) return;
    const current = this.currentServer;
    const project = this.currentProject();
    const projectDefault = project && !this.config.defaultGroup(project) ? this.config.defaultServer(project)?.id : undefined;
    const servers: RhServer[] = this.config.uniqueServers().map((s) => ({
      id: s.id,
      name: s.name,
      type: s.type,
      address: addressOf(s),
      rootPath: s.rootPath || '/',
      scope: s.scope,
      isDefault: projectDefault === s.id,
      connected: s.type === 'local' || s.type === 'inplace' || this.servers.isConnected(s.id),
    }));
    const target = current && this.config.target(current);
    this.post({
      type: 'state',
      servers,
      current: current?.id,
      details: this.detailOptions(),
      root: current && target ? { path: posix.normalize(current.rootPath || '/'), mapped: target.mapper.hasMappings, web: !!current.webUrl, ssh: current.type === 'sftp' } : undefined,
      groups: [
        ...new Map(
          this.config.projects.flatMap((p) =>
            this.config.groups(p).filter((g) => g.servers.length).map((g) => [g.id, { id: g.id, name: g.name, isDefault: project?.config.defaultServer === g.id, servers: g.servers.map((s) => s.id) }] as const),
          ),
        ).values(),
      ],
      project: project ? { name: project.folder.name, hasDefault: this.config.defaultServers(project).length > 0 } : undefined,
      fileIcons: this.icons.active ? { epoch: this.iconEpoch, hidesArrows: this.icons.hidesArrows } : undefined,
      twistie: this.icons.twistie(),
      clipboard: this.clipboardFilled,
      isMac: process.platform === 'darwin',
    });
    this.postBusy();
  }

  /** Definitions of the icons in `rows` the webview does not have yet. */
  private newIcons(rows: RhRow[]): Record<string, RhIcon> | undefined {
    const out: Record<string, RhIcon> = {};
    for (const id of rows.flatMap((r) => [r.icon, r.iconOpen])) {
      if (!id || this.sentIcons.has(id)) continue;
      this.sentIcons.add(id);
      const def = this.icons.definition(id);
      if (!def) continue;
      if (def.font && this.sentFonts.has(def.font.id)) out[id] = { ...def, font: { id: def.font.id } };
      else {
        if (def.font) this.sentFonts.add(def.font.id);
        out[id] = def;
      }
    }
    return Object.keys(out).length ? out : undefined;
  }

  /** Remote paths with queued or running transfers (spinners) and a one-line summary for the footer. */
  private postBusy(): void {
    const server = this.currentServer;
    if (!this.view || !server) return;
    const active = this.queue.tasks.filter((t) => t.serverId === server.id && (t.status === 'running' || t.status === 'queued'));
    const paths = active.flatMap((t) => (t.kind === 'upload' || t.kind === 'mkdir' || t.kind === 'chmod' ? [t.target] : t.kind === 'rename' || t.kind === 'copy' ? [t.source, t.target] : [t.source]));
    let summary: string | undefined;
    if (active.length) {
      const verb = { upload: 'Uploading', download: 'Downloading', delete: 'Deleting', mkdir: 'Creating folders', rename: 'Moving', chmod: 'Changing permissions', copy: 'Copying' }[active[0].kind];
      summary = `${verb} · ${active.length} item${active.length > 1 ? 's' : ''} left`;
    }
    this.post({ type: 'busy', paths, summary });
  }

  /** The node for a path of the current view (the server itself for its root path). */
  private node(serverId: string, path: string): RemoteNode | undefined {
    const server = this.config.uniqueServers().find((s) => s.id === serverId);
    if (!server) return undefined;
    if (path === posix.normalize(server.rootPath || '/')) return { kind: 'server', server };
    return this.known.get(`${server.id}\0${path}`) ?? { kind: 'entry', server, path, stat: { type: 'file', size: 0, mtime: 0 } };
  }

  private nodes(serverId: string, paths: string[]): RemoteNode[] {
    return paths.map((p) => this.node(serverId, p)).filter((n): n is RemoteNode => !!n);
  }

  private async onMessage(m: RemoteHostToHost): Promise<void> {
    switch (m.type) {
      case 'ready':
        return this.postState();
      case 'list': {
        const known = this.node(m.serverId, m.path);
        if (!known) return;
        // The view only lists folders; a folder not seen yet (or renamed meanwhile) has no stat here.
        const node: RemoteNode = known.kind === 'entry' && !isDirStat(known.stat) ? { ...known, stat: { type: 'dir', size: 0, mtime: 0 } } : known;
        const children = await this.getChildren(node);
        const error = children.find((c) => c.kind === 'error');
        if (error?.kind === 'error') return this.post({ type: 'children', serverId: m.serverId, path: m.path, error: error.message });
        const rows = children.map((c) => this.rowFor(c as EntryNode));
        this.post({ type: 'children', serverId: m.serverId, path: m.path, rows, icons: this.newIcons(rows) });
        // Listing connects the server: the switcher's connection dot follows.
        return this.postState();
      }
      case 'select':
        this.selected = this.nodes(m.serverId, m.paths);
        return;
      case 'open': {
        const node = this.node(m.serverId, m.path);
        if (node) await vscode.commands.executeCommand('iremote.remote.open', node);
        return;
      }
      case 'command': {
        if (!m.command.startsWith('iremote.')) return;
        const nodes = this.nodes(m.serverId, m.paths);
        if (nodes.length) this.selected = nodes;
        await vscode.commands.executeCommand(m.command, nodes[0], nodes);
        return;
      }
      case 'run':
        if (m.command === 'iremote.showLog') return log.show();
        if (VIEW_COMMANDS.has(m.command)) await vscode.commands.executeCommand(m.command, ...(m.args ?? []));
        return;
      case 'switchServer':
        return this.selectServer(m.id || undefined);
      case 'setDefault': {
        const project = this.currentProject();
        if (project && this.config.findServer(m.id, project)) await this.config.saveProject(project, { ...project.config, defaultServer: m.id });
        return;
      }
      case 'move': {
        const server = this.config.uniqueServers().find((s) => s.id === m.serverId);
        // Skip no-op moves and moving a folder into itself or one of its subfolders.
        const sources = m.paths.filter((p) => posix.dirname(p) !== m.targetDir && p !== m.targetDir && !m.targetDir.startsWith(`${p}/`));
        if (server && sources.length) await this.handlers?.move(server, sources, m.targetDir);
        return;
      }
      case 'dropFiles': {
        const server = this.config.uniqueServers().find((s) => s.id === m.serverId);
        const files = m.uris.map((u) => vscode.Uri.parse(u)).filter((u) => u.scheme === 'file');
        if (server && files.length) await this.handlers?.dropFiles(server, m.targetDir, files);
        return;
      }
      case 'nameDone':
        this.edits.get(m.id)?.(m.value);
        this.edits.delete(m.id);
        return;
      case 'treeFocus':
        await vscode.commands.executeCommand('setContext', 'iremote.remoteHost.focus', m.focused);
        return;
    }
  }

  dispose(): void {
    if (this.busyTimer) clearTimeout(this.busyTimer);
    this.disposables.forEach((d) => d.dispose());
  }
}
