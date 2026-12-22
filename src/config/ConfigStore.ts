import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { resolveInPlace } from './inPlace';
import { PathMapper } from '../core/PathMapper';
import type { DeploymentTarget } from '../core/Deployer';
import { normalizeGlobalConfig, normalizeProjectConfig, toJson } from './normalize';
import { editExcluded, localExcludeEntry, resolveLocalExclude, type ExcludeKind } from './excludes';
import { defaultOptions, type GlobalConfigFile, type GlobalServer, type ProjectConfigFile, type ServerConfig } from './schema';

export const CONFIG_RELATIVE_PATH = '.vscode/iremote.json';

export interface Project {
  folder: vscode.WorkspaceFolder;
  root: string;
  configUri: vscode.Uri;
  config: ProjectConfigFile;
  exists: boolean;
  errors: string[];
}

export interface ResolvedServer extends ServerConfig {
  scope: 'project' | 'global';
  project: Project;
}

/** A server group with its member servers that exist (in the group's order). */
export interface ResolvedGroup {
  id: string;
  name: string;
  servers: ResolvedServer[];
  project: Project;
}

const emptyProjectConfig = (): ProjectConfigFile => ({ version: 1, options: defaultOptions(), servers: [], globalServerData: {} });

export class ConfigStore implements vscode.Disposable {
  private _projects: Project[] = [];
  private global: GlobalConfigFile = { version: 1, servers: [] };
  private globalErrors: string[] = [];
  private readonly emitter = new vscode.EventEmitter<void>();
  private readonly createdEmitter = new vscode.EventEmitter<Project>();
  private readonly disposables: vscode.Disposable[] = [];
  private watchers: vscode.Disposable[] = [];
  private reloadTimer?: NodeJS.Timeout;
  /** Path mappers are rebuilt only when the configuration changes; they are hit for every tree item and decoration. */
  private readonly mappers = new Map<string, PathMapper>();

  readonly onDidChange = this.emitter.event;
  /** Fires when saving creates a project's .vscode/iremote.json for the first time. */
  readonly onDidCreateProjectConfig = this.createdEmitter.event;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.disposables.push(
      this.emitter,
      this.createdEmitter,
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.reload()),
    );
  }

  private get globalUri(): vscode.Uri {
    return vscode.Uri.joinPath(this.context.globalStorageUri, 'servers.json');
  }

  get projects(): readonly Project[] {
    return this._projects;
  }

  get globalServers(): GlobalConfigFile['servers'] {
    return this.global.servers;
  }

  get problems(): string[] {
    return [...this.globalErrors, ...this._projects.flatMap((p) => p.errors.map((e) => `${p.folder.name}: ${e}`))];
  }

  async initialize(): Promise<void> {
    await this.reload();
  }

  /**
   * Config files always live on the local disk (workspace folders are filtered to the file scheme and global storage
   * is local), so Node's fs is used directly: it settles reliably, while workspace.fs may not resolve for a missing file
   * under a not-yet-created global storage folder.
   */
  private async readJson(uri: vscode.Uri): Promise<{ raw: unknown; exists: boolean; error?: string }> {
    let text: string;
    try {
      text = await fs.readFile(uri.fsPath, 'utf8');
    } catch {
      return { raw: undefined, exists: false };
    }
    try {
      return { raw: JSON.parse(text), exists: true };
    } catch (e) {
      return { raw: undefined, exists: true, error: `${uri.fsPath} is not valid JSON: ${(e as Error).message}` };
    }
  }

  /** Atomic write (temp file + rename) so watchers never see a half-written config. */
  private async writeJson(uri: vscode.Uri, content: string): Promise<void> {
    await fs.mkdir(dirname(uri.fsPath), { recursive: true });
    const tmp = `${uri.fsPath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, content, 'utf8');
    await fs.rename(tmp, uri.fsPath);
  }

  async reload(): Promise<void> {
    const g = await this.readJson(this.globalUri);
    this.globalErrors = g.error ? [g.error] : [];
    this.global = normalizeGlobalConfig(g.raw, this.globalErrors);

    const folders = vscode.workspace.workspaceFolders ?? [];
    this._projects = await Promise.all(
      folders
        .filter((f) => f.uri.scheme === 'file')
        .map(async (folder) => {
          const configUri = vscode.Uri.joinPath(folder.uri, CONFIG_RELATIVE_PATH);
          const { raw, exists, error } = await this.readJson(configUri);
          const errors = error ? [error] : [];
          const config = exists && !error ? normalizeProjectConfig(raw, errors) : emptyProjectConfig();
          return { folder, root: folder.uri.fsPath, configUri, config, exists, errors };
        }),
    );
    this.mappers.clear();
    this.rewatch();
    await vscode.commands.executeCommand('setContext', 'iremote.hasServers', this.allServers().length > 0);
    await vscode.commands.executeCommand('setContext', 'iremote.hasDefaultServer', this._projects.some((p) => !!this.defaultServer(p)));
    // Explorer menus offer "Include Path" for paths explicitly excluded on the project's default server.
    const excluded = this._projects.flatMap((p) => (this.defaultServer(p)?.excludedLocal ?? []).map((e) => resolveLocalExclude(p.root, e)));
    await vscode.commands.executeCommand('setContext', 'iremote.excludedLocalPaths', excluded);
    this.emitter.fire();
  }

  /** Watches the project configs and the global servers file, which other windows and Neovim also write. */
  private rewatch(): void {
    this.watchers.forEach((w) => w.dispose());
    const schedule = () => {
      if (this.reloadTimer) clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => void this.reload(), 300);
    };
    const patterns = [
      ...this._projects.map((p) => new vscode.RelativePattern(p.folder, CONFIG_RELATIVE_PATH)),
      new vscode.RelativePattern(this.context.globalStorageUri, 'servers.json'),
    ];
    this.watchers = patterns.map((pattern) => {
      const w = vscode.workspace.createFileSystemWatcher(pattern);
      w.onDidChange(schedule);
      w.onDidCreate(schedule);
      w.onDidDelete(schedule);
      return w;
    });
  }

  /** Servers usable in a project: its own plus global (IDE-level) ones with project-specific mappings. */
  servers(project: Project): ResolvedServer[] {
    const own = project.config.servers.map((s): ResolvedServer => ({ ...s, scope: 'project', project }));
    const global = this.global.servers.map((s): ResolvedServer => {
      const data = project.config.globalServerData?.[s.id] ?? { mappings: [], excludedLocal: [], excludedRemote: [] };
      return { ...s, ...data, scope: 'global', project };
    });
    return [...own, ...global].map((s) => resolveInPlace(s, project.root));
  }

  allServers(): ResolvedServer[] {
    return this._projects.flatMap((p) => this.servers(p));
  }

  /** Unique servers by id, preferring the project-scoped definition (connections are shared across projects). */
  uniqueServers(): ResolvedServer[] {
    const map = new Map<string, ResolvedServer>();
    for (const s of this.allServers()) if (!map.has(s.id) || s.scope === 'project') map.set(s.id, s);
    return [...map.values()];
  }

  findServer(id: string, project?: Project): ResolvedServer | undefined {
    if (project) return this.servers(project).find((s) => s.id === id);
    return this.uniqueServers().find((s) => s.id === id);
  }

  projectFor(uri: vscode.Uri): Project | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return folder ? this._projects.find((p) => p.folder.uri.toString() === folder.uri.toString()) : undefined;
  }

  groups(project: Project): ResolvedGroup[] {
    const servers = this.servers(project);
    return (project.config.groups ?? []).map((g) => ({
      id: g.id,
      name: g.name,
      project,
      servers: g.servers.map((id) => servers.find((s) => s.id === id)).filter((s): s is ResolvedServer => !!s),
    }));
  }

  /** The default group, when the project's default "server" is a server group. */
  defaultGroup(project: Project): ResolvedGroup | undefined {
    const id = project.config.defaultServer;
    return id ? this.groups(project).find((g) => g.id === id) : undefined;
  }

  /** Where "to the default server" uploads go: the default server, or every member of the default group. */
  defaultServers(project: Project): ResolvedServer[] {
    const group = this.defaultGroup(project);
    if (group) return group.servers;
    const id = project.config.defaultServer;
    const server = id ? this.servers(project).find((s) => s.id === id) : undefined;
    return server ? [server] : [];
  }

  /** The default server for single-server actions (compare, download, browse): with a default group, its first member. */
  defaultServer(project: Project): ResolvedServer | undefined {
    return this.defaultServers(project)[0];
  }

  /** Name of the default server or group, for menus and the status bar. */
  defaultName(project: Project): string | undefined {
    return this.defaultGroup(project)?.name ?? this.defaultServer(project)?.name;
  }

  target(server: ResolvedServer): DeploymentTarget {
    const { project } = server;
    const key = `${project.root}\u0000${server.id}`;
    let mapper = this.mappers.get(key);
    if (!mapper) {
      mapper = new PathMapper(project.root, server, project.config.options.excludeNames);
      this.mappers.set(key, mapper);
    }
    return { server, projectRoot: project.root, options: project.config.options, mapper };
  }

  async saveProject(project: Project, config: ProjectConfigFile): Promise<void> {
    const errors: string[] = [];
    const clean = normalizeProjectConfig(config, errors);
    // Keep only mapping data for global servers that still exist.
    const globalIds = new Set(this.global.servers.map((s) => s.id));
    clean.globalServerData = Object.fromEntries(Object.entries(clean.globalServerData ?? {}).filter(([id]) => globalIds.has(id)));
    const known = (id: string) => clean.servers.some((s) => s.id === id) || globalIds.has(id);
    // Groups keep only members that still exist.
    clean.groups = clean.groups?.map((g) => ({ ...g, servers: g.servers.filter(known) }));
    if (clean.defaultServer && !known(clean.defaultServer) && !clean.groups?.some((g) => g.id === clean.defaultServer)) {
      clean.defaultServer = undefined;
    }
    const created = !(await fs.stat(project.configUri.fsPath).then(() => true, () => false));
    await this.writeJson(project.configUri, toJson(clean));
    await this.reload();
    if (created) this.createdEmitter.fire(this._projects.find((p) => p.root === project.root) ?? project);
  }

  /** Adds (`include` false) or removes a local path in the server's excluded paths for its project. */
  async setLocalExcluded(server: ResolvedServer, localPath: string, include: boolean): Promise<void> {
    const { project } = server;
    const target = resolveLocalExclude(project.root, localPath);
    const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const same = (e: string) => fold(resolveLocalExclude(project.root, e)) === fold(target);
    await this.editExcludes(server, 'excludedLocal', localExcludeEntry(project.root, localPath), include, same);
  }

  /** Adds or removes a remote path in the server's excluded remote paths. */
  async setRemoteExcluded(server: ResolvedServer, remotePath: string, include: boolean): Promise<void> {
    const norm = (p: string) => p.replace(/\/+$/, '') || '/';
    await this.editExcludes(server, 'excludedRemote', norm(remotePath), include, (e) => norm(e) === norm(remotePath));
  }

  private async editExcludes(server: ResolvedServer, kind: ExcludeKind, entry: string, include: boolean, same: (e: string) => boolean): Promise<void> {
    const project = this._projects.find((p) => p.root === server.project.root) ?? server.project;
    await this.saveProject(project, editExcluded(project.config, { id: server.id, global: server.scope === 'global' }, kind, entry, include, same));
  }

  async pinCertificate(serverId: string, fingerprint: string): Promise<void> {
    const resolved = this.findServer(serverId);
    if (!resolved) return;
    if (resolved.scope === 'global') {
      await this.updateGlobal((servers) => servers.map((s) => (s.id === serverId ? { ...s, trustedCertificateFingerprint: fingerprint } : s)));
    } else {
      const project = resolved.project;
      const servers = project.config.servers.map((s) => (s.id === serverId ? { ...s, trustedCertificateFingerprint: fingerprint } : s));
      await this.saveProject(project, { ...project.config, servers });
    }
  }

  /**
   * Edits the global servers as they are on disk now, not as this window last loaded them: another window or Neovim
   * may have changed the file since.
   */
  async updateGlobal(edit: (servers: GlobalServer[]) => GlobalServer[]): Promise<void> {
    const { raw, exists, error } = await this.readJson(this.globalUri);
    if (error) throw new Error(error);
    const current = exists ? normalizeGlobalConfig(raw).servers : [];
    await this.writeJson(this.globalUri, toJson(normalizeGlobalConfig({ version: 1, servers: edit(current) })));
    await this.reload();
  }

  dispose(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.watchers.forEach((w) => w.dispose());
    this.disposables.forEach((d) => d.dispose());
  }
}
