import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import { basename } from 'node:path';
import type { Services } from '../services';
import type { Project } from '../config/ConfigStore';
import type { AutoUploadMode } from '../config/schema';
import { remoteUri } from '../fs/uri';
import { transferable, confirmUpload, defaultOrPick, groupByProject, guarded, pickTargets, pickServer, pickServers, reportResult, resolveTargets } from './helpers';
import { errorMessage, isRemoteError } from '../protocol/types';
import { SyncPanel } from '../webviews/SyncPanel';
import { SettingsPanel } from '../webviews/SettingsPanel';
import { log } from '../util/log';

type QuickListItem = vscode.QuickPickItem & { command?: string; key?: string };

/**
 * PhpStorm's "Deployment" quick list: the deployment actions for the active file in one popup. Items are numbered;
 * typing a number runs that item.
 */
const showDeploymentQuickList = async (config: Services['config']): Promise<void> => {
  const uri = vscode.window.activeTextEditor?.document.uri;
  const project = uri?.scheme === 'file' ? config.projectFor(uri) : undefined;
  const hasDefault = !!project && !!config.defaultServer(project);
  const remote = uri?.scheme === 'iremote';
  const sep = (label: string): QuickListItem => ({ label, kind: vscode.QuickPickItemKind.Separator });
  const entries: (QuickListItem | false)[] = [
    remote && sep('Remote file'),
    remote && { label: 'Upload Current Remote File', command: 'iremote.uploadCurrentRemoteFile', iconPath: new vscode.ThemeIcon('cloud-upload') },
    remote && { label: 'Refresh Current Remote File', command: 'iremote.refreshCurrentRemoteFile', iconPath: new vscode.ThemeIcon('refresh') },
    remote && { label: 'Compare with Last Uploaded Version', command: 'iremote.compareWithLastUploaded', iconPath: new vscode.ThemeIcon('diff') },
    !!project && sep('Deployment'),
    hasDefault && { label: 'Upload to Default Server', description: config.defaultName(project!), command: 'iremote.uploadToDefault', iconPath: new vscode.ThemeIcon('cloud-upload') },
    !!project && { label: 'Upload To…', command: 'iremote.uploadTo', iconPath: new vscode.ThemeIcon('cloud-upload') },
    { label: 'Upload All Open Files', description: hasDefault ? 'to the default server' : undefined, command: hasDefault ? 'iremote.uploadAllOpenFiles' : 'iremote.uploadAllOpenFilesTo', iconPath: new vscode.ThemeIcon('files') },
    hasDefault && { label: 'Download from Default Server', command: 'iremote.downloadFromDefault', iconPath: new vscode.ThemeIcon('cloud-download') },
    !!project && { label: 'Download From…', command: 'iremote.downloadFrom', iconPath: new vscode.ThemeIcon('cloud-download') },
    !!project && { label: 'Compare with Deployed Version', command: hasDefault ? 'iremote.compareWithDeployed' : 'iremote.compareWithDeployedOn', iconPath: new vscode.ThemeIcon('diff') },
    !!project && { label: 'Sync with Deployed To…', command: 'iremote.syncWithDeployed', iconPath: new vscode.ThemeIcon('sync') },
    hasDefault && { label: 'Open in Browser', command: 'iremote.openInBrowser', iconPath: new vscode.ThemeIcon('globe') },
    sep('Remote Host'),
    (remote || !!project) && { label: 'Select in Remote Host', command: 'iremote.remote.selectOpened', iconPath: new vscode.ThemeIcon('target') },
    { label: 'Browse Remote Host', command: 'iremote.browseRemoteHost', iconPath: new vscode.ThemeIcon('remote-explorer') },
    sep('Settings'),
    { label: 'Automatic Upload…', command: 'iremote.toggleAutoUpload', iconPath: new vscode.ThemeIcon('cloud') },
    { label: 'Deployment Settings…', command: 'iremote.openSettings', iconPath: new vscode.ThemeIcon('settings-gear') },
  ];
  const items = entries.filter((e): e is QuickListItem => !!e).filter((e, i, all) => e.kind !== vscode.QuickPickItemKind.Separator || all[i + 1]?.kind !== vscode.QuickPickItemKind.Separator);
  let n = 0;
  for (const it of items) {
    if (it.kind === vscode.QuickPickItemKind.Separator || n >= 10) continue;
    it.key = String(++n % 10);
    it.label = `${it.key}  ${it.label}`;
  }
  const qp = vscode.window.createQuickPick<QuickListItem>();
  qp.title = 'Deployment';
  qp.placeholder = 'Type a number or filter';
  qp.items = items;
  const run = (it?: QuickListItem) => {
    qp.hide();
    if (it?.command) void vscode.commands.executeCommand(it.command);
  };
  qp.onDidChangeValue((v) => {
    const hit = /^\d$/.test(v) && items.find((it) => it.key === v);
    if (hit) run(hit);
  });
  qp.onDidAccept(() => run(qp.selectedItems[0]));
  qp.onDidHide(() => qp.dispose());
  qp.show();
};

/** Paths that exist locally (Source Control also lists deleted files, which cannot be uploaded). */
const existing = async (uris: vscode.Uri[]): Promise<vscode.Uri[]> => {
  const exists = await Promise.all(uris.map((u) => fs.stat(u.fsPath).then(() => true, () => false)));
  const kept = uris.filter((_, i) => exists[i]);
  if (kept.length < uris.length) log.info(`Upload: skipped ${uris.length - kept.length} path(s) that no longer exist locally`);
  return kept;
};

const noTargets = () => void vscode.window.showInformationMessage('Select a file or folder inside a workspace folder first.');

export const registerDeploymentCommands = (s: Services): vscode.Disposable[] => {
  const { config, deployer, queue, servers, tree } = s;

  /** Upload to a group of servers in parallel; each server reports its own result. */
  const uploadToMany = async (args: unknown[]) => {
    const groups = groupByProject(config, resolveTargets(...args));
    if (groups.size === 0) return noTargets();
    for (const [project, paths] of groups) {
      const chosen = await pickServers(config, project, s.context.workspaceState, 'Upload to these servers…', (sv) =>
        sv.type !== 'inplace' && paths.some((p) => !!config.target(sv).mapper.toRemote(p)),
      );
      if (chosen.length && !(await confirmUpload(chosen, paths))) continue;
      await Promise.all(
        chosen.map(async (server) => {
          const target = config.target(server);
          try {
            const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Uploading to ${server.name}` }, () =>
              deployer.upload(target, paths, target.options.warnOnNewerRemote !== 'none'),
            );
            reportResult('Uploaded', server, result);
          } catch (e) {
            if (!isRemoteError(e, 'Cancelled')) void vscode.window.showErrorMessage(`Upload to ${server.name} failed: ${errorMessage(e)}`);
          }
        }),
      );
    }
  };

  const upload = async (useDefault: boolean, args: unknown[]) => {
    const groups = groupByProject(config, await existing(resolveTargets(...args)));
    if (groups.size === 0) return noTargets();
    for (const [project, paths] of groups) {
      // A server group (as default server or picked) uploads to every member, in parallel.
      const fromDefault = useDefault ? config.defaultServers(project) : [];
      const servers = fromDefault.length ? fromDefault : await pickTargets(config, project, 'Upload to…');
      const usable = servers.filter(transferable).filter((server) => {
        if (paths.some((p) => config.target(server).mapper.toRemote(p))) return true;
        void vscode.window.showWarningMessage(`${basename(paths[0])} is not mapped on ${server.name}. Check the Mappings tab in Deployment Settings.`, 'Open Settings').then(
          (c) => c && vscode.commands.executeCommand('iremote.openSettings', server.id),
        );
        return false;
      });
      if (!usable.length || !(await confirmUpload(usable, paths))) continue;
      await Promise.all(
        usable.map(async (server) => {
          const target = config.target(server);
          try {
            const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Uploading to ${server.name}` }, () =>
              deployer.upload(target, paths, target.options.warnOnNewerRemote !== 'none'),
            );
            reportResult('Uploaded', server, result);
          } catch (e) {
            if (usable.length === 1) throw e;
            if (!isRemoteError(e, 'Cancelled')) void vscode.window.showErrorMessage(`Upload to ${server.name} failed: ${errorMessage(e)}`);
          }
        }),
      );
    }
  };

  /** PhpStorm "Upload All Open Files": every open editor tab with a local file; unsaved ones are saved first. */
  const uploadOpenFiles = async (useDefault: boolean) => {
    const uris = new Map<string, vscode.Uri>();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const uri = tab.input instanceof vscode.TabInputText ? tab.input.uri : undefined;
        if (uri?.scheme === 'file' && config.projectFor(uri)) uris.set(uri.toString(), uri);
      }
    }
    if (uris.size === 0) return void vscode.window.showInformationMessage('No open files belong to a project with deployment servers.');
    const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && uris.has(d.uri.toString()));
    await Promise.all(dirty.map((d) => d.save()));
    await upload(useDefault, [[...uris.values()]]);
  };

  const download = async (useDefault: boolean, args: unknown[]) => {
    const groups = groupByProject(config, resolveTargets(...args));
    if (groups.size === 0) return noTargets();
    for (const [project, paths] of groups) {
      const server = useDefault ? await defaultOrPick(config, project, 'Download from…') : await pickServer(config, project, 'Download from…');
      if (!server || !transferable(server)) continue;
      const target = config.target(server);
      const remotes = paths.map((p) => target.mapper.toRemote(p)).filter((r): r is string => !!r);
      if (remotes.length === 0) {
        void vscode.window.showWarningMessage(`The selection is not mapped on ${server.name}.`);
        continue;
      }
      const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && paths.some((p) => d.uri.fsPath === p || d.uri.fsPath.startsWith(`${p}/`) || d.uri.fsPath.startsWith(`${p}\\`)));
      if (dirty.length) {
        const ok = await vscode.window.showWarningMessage(
          `${dirty.length} file(s) have unsaved changes that will be overwritten by the download.`,
          { modal: true },
          'Download Anyway',
        );
        if (!ok) continue;
      }
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `Downloading from ${server.name}` },
        () => deployer.download(target, remotes),
      );
      reportResult('Downloaded', server, result);
    }
  };

  const compare = async (useDefault: boolean, args: unknown[]) => {
    const [local] = resolveTargets(...args);
    if (!local) return noTargets();
    const project = config.projectFor(local);
    if (!project) return noTargets();
    const server = useDefault ? await defaultOrPick(config, project, 'Compare with…') : await pickServer(config, project, 'Compare with…');
    if (!server || !transferable(server)) return;
    const target = config.target(server);
    const remote = target.mapper.toRemote(local.fsPath);
    if (!remote) return void vscode.window.showWarningMessage(`${basename(local.fsPath)} is not mapped on ${server.name}.`);
    const isDir = await fs.stat(local.fsPath).then((st) => st.isDirectory(), () => false);
    if (isDir) return SyncPanel.show(s, server, [local.fsPath]);
    await vscode.commands.executeCommand(
      'vscode.diff',
      remoteUri(server.id, remote),
      local,
      `${basename(local.fsPath)} (${server.name} ↔ Local)`,
    );
  };

  const setAutoUpload = async (project: Project, mode: AutoUploadMode) => {
    await config.saveProject(project, { ...project.config, options: { ...project.config.options, autoUpload: mode } });
  };

  const pickProject = async (placeHolder: string): Promise<Project | undefined> => {
    const active = vscode.window.activeTextEditor?.document.uri;
    const fromEditor = active && config.projectFor(active);
    if (fromEditor) return fromEditor;
    const projects = config.projects;
    if (projects.length <= 1) return projects[0];
    const picked = await vscode.window.showQuickPick(projects.map((p) => ({ label: p.folder.name, description: p.root, project: p })), { placeHolder });
    return picked?.project;
  };

  return [
    vscode.commands.registerCommand('iremote.uploadToDefault', guarded('Upload', (...args: unknown[]) => upload(true, args))),
    vscode.commands.registerCommand('iremote.uploadTo', guarded('Upload', (...args: unknown[]) => upload(false, args))),
    vscode.commands.registerCommand('iremote.uploadAllOpenFiles', guarded('Upload', () => uploadOpenFiles(true))),
    vscode.commands.registerCommand('iremote.uploadAllOpenFilesTo', guarded('Upload', () => uploadOpenFiles(false))),
    vscode.commands.registerCommand('iremote.deploymentQuickList', guarded('Deployment', () => showDeploymentQuickList(config))),
    vscode.commands.registerCommand('iremote.uploadToServers', guarded('Upload', (...args: unknown[]) => uploadToMany(args))),
    vscode.commands.registerCommand('iremote.downloadFromDefault', guarded('Download', (...args: unknown[]) => download(true, args))),
    vscode.commands.registerCommand('iremote.downloadFrom', guarded('Download', (...args: unknown[]) => download(false, args))),
    vscode.commands.registerCommand('iremote.compareWithDeployed', guarded('Compare', (...args: unknown[]) => compare(true, args))),
    vscode.commands.registerCommand('iremote.compareWithDeployedOn', guarded('Compare', (...args: unknown[]) => compare(false, args))),

    vscode.commands.registerCommand(
      'iremote.syncWithDeployed',
      guarded('Sync', async (...args: unknown[]) => {
        let targets = resolveTargets(...args);
        if (args.every((a) => a === undefined)) {
          const project = await pickProject('Synchronize which project?');
          if (!project) return;
          targets = [project.folder.uri];
        }
        const groups = groupByProject(config, targets);
        if (groups.size === 0) return noTargets();
        for (const [project, paths] of groups) {
          const server = await pickServer(config, project, 'Sync with deployed to…');
          if (server && transferable(server)) SyncPanel.show(s, server, paths);
        }
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.toggleAutoUpload',
      guarded('Automatic upload', async () => {
        const project = await pickProject('Configure automatic upload for…');
        if (!project) return;
        if (!config.defaultServer(project)) {
          const c = await vscode.window.showWarningMessage('Automatic upload needs a default server.', 'Set Default Server…');
          if (c) await vscode.commands.executeCommand('iremote.setDefaultServer');
          if (!config.defaultServer(project)) return;
        }
        const current = project.config.options.autoUpload;
        const items: { label: string; mode: AutoUploadMode; description?: string }[] = [
          { label: 'Always', mode: 'always', description: 'Upload on every save, including auto-save' },
          { label: 'On explicit save action', mode: 'onExplicitSave', description: 'Upload only on Ctrl/Cmd+S' },
          { label: 'Never', mode: 'never' },
        ];
        const picked = await vscode.window.showQuickPick(
          items.map((i) => ({ ...i, label: `${i.mode === current ? '$(check) ' : ''}${i.label}` })),
          { placeHolder: `Automatic upload to ${config.defaultName(project)}` },
        );
        if (picked) await setAutoUpload(project, picked.mode);
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.setDefaultServer',
      guarded('Default server', async () => {
        const project = await pickProject('Set the default server for…');
        if (!project) return;
        const all = config.servers(project);
        if (all.length === 0) return vscode.commands.executeCommand('iremote.openSettings');
        const star = (id: string) => (id === project.config.defaultServer ? '$(star-full) ' : '');
        const groups = config.groups(project);
        const picked = await vscode.window.showQuickPick(
          [
            ...all.map((sv) => ({ label: `${star(sv.id)}${sv.name}`, description: sv.host, id: sv.id as string | undefined })),
            ...(groups.length ? [{ label: 'Server groups', kind: vscode.QuickPickItemKind.Separator, id: undefined as string | undefined }] : []),
            ...groups.map((g) => ({ label: `${star(g.id)}$(layers) ${g.name}`, description: g.servers.map((sv) => sv.name).join(', '), id: g.id as string | undefined })),
            { label: '', kind: vscode.QuickPickItemKind.Separator, id: undefined },
            { label: '$(close) No default server', description: '', id: undefined },
          ],
          { placeHolder: 'Default deployment server (target of automatic upload)' },
        );
        if (!picked) return;
        await config.saveProject(project, { ...project.config, defaultServer: picked.id });
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.browseRemoteHost',
      guarded('Browse Remote Host', async (uri?: vscode.Uri) => {
        await vscode.commands.executeCommand('iremote.remoteHost.focus');
        const [local] = uri ? resolveTargets(uri) : [];
        const project = local && config.projectFor(local);
        if (!local || !project) return;
        const server = await defaultOrPick(config, project, 'Browse which server?');
        if (!server) return;
        const remote = config.target(server).mapper.toRemote(local.fsPath);
        if (!remote) return;
        const st = await servers.pool(server).use((c) => c.stat(remote));
        if (st) {
          await tree.selectServer(server.id);
          await tree.reveal(server, remote, st);
        }
      }),
    ),

    ...(['excludePath', 'includePath'] as const).map((cmd) =>
      vscode.commands.registerCommand(
        `iremote.${cmd}`,
        guarded(cmd === 'excludePath' ? 'Exclude path' : 'Include path', async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
          const groups = groupByProject(config, resolveTargets(uri, uris));
          if (groups.size === 0) return noTargets();
          for (const [project, paths] of groups) {
            const server = await defaultOrPick(config, project, cmd === 'excludePath' ? 'Exclude from deployment to…' : 'Include in deployment to…');
            if (!server) continue;
            for (const p of paths) await config.setLocalExcluded(server, p, cmd === 'includePath');
            const what = paths.length === 1 ? `"${basename(paths[0])}"` : `${paths.length} paths`;
            vscode.window.setStatusBarMessage(`$(check) ${what} ${cmd === 'excludePath' ? 'excluded from' : 'included in'} deployment to ${server.name}`, 4000);
          }
        }),
      ),
    ),

    vscode.commands.registerCommand(
      'iremote.openInBrowser',
      guarded('Open in browser', async (uri?: vscode.Uri) => {
        const [local] = resolveTargets(uri);
        const project = local && config.projectFor(local);
        if (!local || !project) return noTargets();
        const server = await defaultOrPick(config, project, 'Open on which server?');
        if (!server) return;
        const url = config.target(server).mapper.webUrlForLocal(local.fsPath);
        if (!url) return void vscode.window.showWarningMessage(`No web URL for this file on ${server.name}. Set the Web server URL and web path mapping.`);
        await vscode.env.openExternal(vscode.Uri.parse(url));
      }),
    ),

    vscode.commands.registerCommand('iremote.showTransferLog', () => vscode.commands.executeCommand('iremote.transfers.focus')),
    vscode.commands.registerCommand('iremote.cancelTransfers', guarded('Cancel transfers', () => queue.cancel())),
    vscode.commands.registerCommand('iremote.clearTransfers', () => queue.clearFinished()),
    vscode.commands.registerCommand('iremote.disconnectAll', guarded('Disconnect', () => servers.disconnect())),

    vscode.commands.registerCommand(
      'iremote.forgetCredentials',
      guarded('Forget credentials', async () => {
        const all = config.uniqueServers();
        const picked = await vscode.window.showQuickPick(all.map((sv) => ({ label: sv.name, description: sv.host, server: sv })), {
          placeHolder: 'Forget saved password, passphrase and trusted host key for…',
        });
        if (!picked) return;
        await s.credentials.forget(picked.server.id);
        if (picked.server.type === 'sftp') await s.credentials.forgetHostKeys(picked.server.host, picked.server.port ?? 22);
        await servers.disconnect(picked.server.id);
        void vscode.window.showInformationMessage(`Saved credentials for ${picked.server.name} were removed.`);
      }),
    ),

    SettingsPanel.register(s),
    vscode.commands.registerCommand('iremote.openSettings', (serverId?: string) => SettingsPanel.show(s, typeof serverId === 'string' ? serverId : undefined)),
  ];
};
