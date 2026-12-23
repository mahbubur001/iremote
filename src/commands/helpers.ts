import * as vscode from 'vscode';
import { posix } from 'node:path';
import type { ConfigStore, Project, ResolvedServer } from '../config/ConfigStore';
import { SERVER_TYPE_LABELS } from '../config/schema';
import type { DeploymentTarget, TransferResult } from '../core/Deployer';
import { PathMapper } from '../core/PathMapper';
import { errorMessage, isRemoteError } from '../protocol/types';
import { log } from '../util/log';

/** Wraps a command so errors surface once, cancellations stay silent, and details land in the log. */
export const guarded =
  <A extends unknown[]>(name: string, fn: (...args: A) => Promise<unknown> | unknown) =>
  async (...args: A): Promise<void> => {
    try {
      await fn(...args);
    } catch (e) {
      if (isRemoteError(e, 'Cancelled')) return;
      log.error(`${name} failed`, e);
      const choice = await vscode.window.showErrorMessage(`${name}: ${errorMessage(e)}`, 'Show Log');
      if (choice === 'Show Log') log.show();
    }
  };

/**
 * Local files a command acts on. The Explorer passes (clicked, selection); editor menus the document URI; Source
 * Control its selected resource states (each an argument) or a resource group; the palette nothing (active editor).
 */
export const resolveTargets = (...args: unknown[]): vscode.Uri[] => {
  const found: vscode.Uri[] = [];
  const collect = (v: unknown): void => {
    if (v instanceof vscode.Uri) found.push(v);
    else if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === 'object') {
      const o = v as { resourceUri?: unknown; resourceStates?: unknown };
      if (o.resourceUri instanceof vscode.Uri) found.push(o.resourceUri);
      else if (Array.isArray(o.resourceStates)) o.resourceStates.forEach(collect);
    }
  };
  // Explorer: the selection (second argument) includes the clicked item.
  const [first, second] = args;
  if (first instanceof vscode.Uri && Array.isArray(second) && second.length) collect(second);
  else args.forEach(collect);
  const unique = [...new Map(found.filter((u) => u.scheme === 'file').map((u) => [u.toString(), u])).values()];
  if (unique.length || args.some((a) => a !== undefined)) return unique;
  const active = vscode.window.activeTextEditor?.document.uri;
  return active?.scheme === 'file' ? [active] : [];
};

export const groupByProject = (config: ConfigStore, uris: vscode.Uri[]): Map<Project, string[]> => {
  const map = new Map<Project, string[]>();
  for (const u of uris) {
    const p = config.projectFor(u);
    if (!p) continue;
    map.set(p, [...(map.get(p) ?? []), u.fsPath]);
  }
  return map;
};

export const pickServer = async (config: ConfigStore, project: Project, placeHolder: string): Promise<ResolvedServer | undefined> => {
  const servers = config.servers(project);
  if (servers.length === 0) {
    const choice = await vscode.window.showWarningMessage(`No deployment servers are configured for ${project.folder.name}.`, 'Configure…');
    if (choice) await vscode.commands.executeCommand('iremote.openSettings');
    return undefined;
  }
  if (servers.length === 1) return servers[0];
  const picked = await vscode.window.showQuickPick(
    servers.map((s) => ({
      label: s.name,
      description: `${SERVER_TYPE_LABELS[s.type]} · ${s.type === 'local' || s.type === 'inplace' ? s.rootPath : s.host}`,
      detail: s.id === project.config.defaultServer ? '$(star-full) Default server' : undefined,
      server: s,
    })),
    { placeHolder, matchOnDescription: true },
  );
  return picked?.server;
};

/**
 * Multi-select server picker ("Upload to Several Servers…"). The previous choice per project is preselected; only
 * servers that map the selection are offered.
 */
export const pickServers = async (
  config: ConfigStore,
  project: Project,
  memento: vscode.Memento,
  placeHolder: string,
  usable: (s: ResolvedServer) => boolean,
): Promise<ResolvedServer[]> => {
  const servers = config.servers(project).filter(usable);
  if (servers.length === 0) {
    void vscode.window.showWarningMessage(`No server of ${project.folder.name} maps the selection.`);
    return [];
  }
  const key = `iremote.uploadGroup:${project.folder.uri.toString()}`;
  const last = new Set(memento.get<string[]>(key) ?? []);
  const items = servers.map((s) => ({
    label: s.name,
    description: `${SERVER_TYPE_LABELS[s.type]} · ${s.type === 'local' || s.type === 'inplace' ? s.rootPath : s.host}`,
    picked: last.has(s.id),
    server: s,
  }));
  const picked = await vscode.window.showQuickPick(items, { placeHolder, canPickMany: true, matchOnDescription: true });
  if (!picked?.length) return [];
  await memento.update(key, picked.map((p) => p.server.id));
  return picked.map((p) => p.server);
};

/**
 * Picks where to upload: a server, or a server group (all its members). One server and no groups: no question.
 */
export const pickTargets = async (config: ConfigStore, project: Project, placeHolder: string): Promise<ResolvedServer[]> => {
  const groups = config.groups(project).filter((g) => g.servers.length);
  if (!groups.length) {
    const one = await pickServer(config, project, placeHolder);
    return one ? [one] : [];
  }
  const servers = config.servers(project);
  type Item = vscode.QuickPickItem & { targets?: ResolvedServer[] };
  const items: Item[] = [
    { label: 'Servers', kind: vscode.QuickPickItemKind.Separator },
    ...servers.map((s) => ({
      label: s.name,
      description: `${SERVER_TYPE_LABELS[s.type]} · ${s.type === 'local' || s.type === 'inplace' ? s.rootPath : s.host}`,
      detail: s.id === project.config.defaultServer ? '$(star-full) Default server' : undefined,
      targets: [s],
    })),
    { label: 'Server groups', kind: vscode.QuickPickItemKind.Separator },
    ...groups.map((g) => ({
      label: `$(layers) ${g.name}`,
      description: g.servers.map((s) => s.name).join(', '),
      detail: g.id === project.config.defaultServer ? '$(star-full) Default' : undefined,
      targets: g.servers,
    })),
  ];
  const picked = await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true });
  return picked?.targets ?? [];
};

/** The project of the active editor; otherwise the only project, or one picked from the list. */
export const pickProjectFor = async (config: ConfigStore, placeHolder: string): Promise<Project | undefined> => {
  const active = vscode.window.activeTextEditor?.document.uri;
  const fromEditor = active && config.projectFor(active);
  if (fromEditor) return fromEditor;
  const projects = config.projects;
  if (projects.length <= 1) return projects[0];
  const picked = await vscode.window.showQuickPick(projects.map((p) => ({ label: p.folder.name, description: p.root, project: p })), { placeHolder });
  return picked?.project;
};

export const defaultOrPick = async (config: ConfigStore, project: Project, placeHolder: string): Promise<ResolvedServer | undefined> =>
  config.defaultServer(project) ?? pickServer(config, project, placeHolder);

/**
 * PhpStorm "Confirm uploading files": asks before a manual upload when the option is on. `paths` are local paths
 * (files or folders) shown relative to the workspace.
 */
export const confirmUpload = async (servers: ResolvedServer | ResolvedServer[], paths: string[]): Promise<boolean> => {
  const list = Array.isArray(servers) ? servers : [servers];
  const server = list[0];
  if (!server?.project.config.options.confirmUpload || paths.length === 0) return true;
  const shown = paths.slice(0, 8).map((p) => vscode.workspace.asRelativePath(p));
  const choice = await vscode.window.showInformationMessage(
    `${paths.length === 1 ? `"${posix.basename(paths[0].replace(/\\/g, '/'))}"` : `${paths.length} items`} will be uploaded to remote host${list.length > 1 ? 's' : ''} ${list.map((s) => `"${s.name}"`).join(', ')}. Do you want to proceed?`,
    { modal: true, detail: `${shown.join('\n')}${paths.length > 8 ? `\n… and ${paths.length - 8} more` : ''}` },
    'Upload',
  );
  return choice === 'Upload';
};

/**
 * An in-place server already serves the project files: transfers to or from it have nothing to do. Says so and
 * returns false for such a server.
 */
export const transferable = (server: ResolvedServer): boolean => {
  if (server.type !== 'inplace') return true;
  void vscode.window.showInformationMessage(`${server.name} is an "In place" server: the web server already serves the project files, so there is nothing to transfer.`);
  return false;
};

/** Report the outcome of a batch transfer without spamming notifications for routine success. */
export const reportResult = (verb: string, server: ResolvedServer, result: TransferResult): void => {
  const parts = [`${verb} ${result.transferred} file(s) ${verb === 'Uploaded' ? 'to' : 'from'} ${server.name}`];
  if (result.skipped) parts.push(`${result.skipped} skipped`);
  if (result.upToDate) parts.push(`${result.upToDate} already up to date`);
  if (result.deleted) parts.push(`${result.deleted} deleted (no longer in the source)`);
  if (result.failed.length === 0 && result.transferred === 0 && result.skipped === 0 && result.deleted === 0 && result.upToDate > 0) {
    // An explicit transfer that did nothing must say why.
    const what = result.upToDate === 1 ? 'The file is' : `All ${result.upToDate} files are`;
    void vscode.window.showInformationMessage(
      `${what} already up to date on ${server.name}. Turn on "Overwrite up-to-date files" in Deployment Options to transfer them anyway.`,
    );
    log.info(parts.join(', '));
    return;
  }
  if (result.failed.length === 0) {
    vscode.window.setStatusBarMessage(`$(check) ${parts.join(', ')}`, 5000);
    log.info(parts.join(', '));
    return;
  }
  result.failed.forEach((f) => log.error(`${f.path}`, f.error));
  void vscode.window
    .showErrorMessage(`${parts.join(', ')}; ${result.failed.length} failed: ${errorMessage(result.failed[0].error)}`, 'Show Log')
    .then((c) => c && log.show());
};

/**
 * Builds a deployment target with ad-hoc mappings, used for transfers between arbitrary local folders and remote
 * folders that are not covered by the configured mappings (Remote Host "Upload here" / unmapped downloads).
 */
export const adHocTarget = (base: DeploymentTarget, pairs: { local: string; remote: string }[]): DeploymentTarget => {
  const server = { ...base.server, rootPath: '/', mappings: pairs.map((p) => ({ local: p.local, remote: p.remote, web: '/' })), excludedLocal: [], excludedRemote: [] };
  return { ...base, server, mapper: new PathMapper(base.projectRoot, server, base.options.excludeNames) };
};

export const remoteBasename = (p: string): string => posix.basename(p) || p;
