import * as vscode from 'vscode';
import type { Services } from '../services';
import type { ConfigStore, Project, ResolvedServer } from '../config/ConfigStore';
import { SERVER_TYPE_LABELS, type AutoUploadMode } from '../config/schema';
import { guarded, pickProjectFor } from './helpers';

const lastModeKey = (p: Project) => `iremote.autoUpload.lastMode:${p.folder.uri.toString()}`;
const MODE_LABEL: Record<AutoUploadMode, string> = { always: 'Always', onExplicitSave: 'On Explicit Save', never: 'Never' };

/** PhpStorm's menu title: "Automatic Upload (Always)", "Automatic Upload (On Explicit Save)", or "Automatic Upload" when off. */
export const autoUploadTitle = (project?: Project): string => {
  const mode = project?.config.options.autoUpload ?? 'never';
  return mode === 'never' ? 'Automatic Upload' : `Automatic Upload (${MODE_LABEL[mode]})`;
};

/** Servers automatic upload can use: they transfer (not In place) and have mappings. */
const usable = (config: ConfigStore, s: ResolvedServer) => s.type !== 'inplace' && config.target(s).mapper.hasMappings;

/**
 * Why the project's default server or group cannot take automatic uploads (PhpStorm's checks before switching it
 * on), or undefined when it can. `serverId` points at the server whose mappings are missing.
 */
export const autoUploadProblem = (config: ConfigStore, project: Project): { message: string; serverId?: string } | undefined => {
  const group = config.defaultGroup(project);
  const servers = config.defaultServers(project);
  if (!servers.length) return undefined;
  const what = group ? `default group "${group.name}"` : `default server "${servers[0].name}"`;
  const transferring = servers.filter((s) => s.type !== 'inplace');
  if (!transferring.length) return { message: `The ${what} does not need automatic upload: it already contains the project (In place).` };
  if (!transferring.some((s) => usable(config, s))) {
    return { message: `Automatic upload will not work, because the ${what} has no valid mappings.`, serverId: transferring[0].id };
  }
  return undefined;
};

/**
 * PhpStorm's Tools ▸ Deployment ▸ Automatic Upload: a per-project on/off switch for "Upload changed files
 * automatically to the default server". Off sets Never; on restores the last mode used (Always at first) after checking
 * the default server, or asks for one among the servers that can take uploads. The three-way choice stays available
 * as Automatic Upload Mode…; the status bar item opens a small menu with both.
 */
export const registerAutoUploadCommands = (s: Services): vscode.Disposable[] => {
  const { config, context } = s;

  const setOptions = (project: Project, autoUpload: AutoUploadMode, defaultServer = project.config.defaultServer) =>
    config.saveProject(project, { ...project.config, defaultServer, options: { ...project.config.options, autoUpload } });

  const refuse = async (message: string, serverId?: string) => {
    const choice = await vscode.window.showWarningMessage(message, { modal: true, detail: 'Automatic upload is not enabled.' }, ...(serverId ? ['Open Mappings'] : ['Open Deployment Settings']));
    if (choice) await vscode.commands.executeCommand('iremote.openSettings', serverId);
  };

  /** No default server yet: pick one (or a group) that can take uploads; it becomes the default. */
  const chooseDefault = async (project: Project): Promise<string | undefined> => {
    const servers = config.servers(project).filter((sv) => usable(config, sv));
    const groups = config.groups(project).filter((g) => g.servers.some((sv) => usable(config, sv)));
    if (!servers.length && !groups.length) {
      await refuse(`${project.folder.name} has no default server, and no server with mappings to upload to.`);
      return undefined;
    }
    type Item = vscode.QuickPickItem & { id?: string };
    const skipped = config.servers(project).filter((sv) => !usable(config, sv));
    const items: Item[] = [
      ...servers.map((sv) => ({
        label: sv.name,
        description: `${SERVER_TYPE_LABELS[sv.type]} · ${sv.type === 'local' ? sv.rootPath : sv.host}`,
        detail: `${sv.mappings.length} mapping${sv.mappings.length === 1 ? '' : 's'}`,
        id: sv.id,
      })),
      ...(groups.length ? [{ label: 'Server groups', kind: vscode.QuickPickItemKind.Separator }] : []),
      ...groups.map((g) => ({ label: `$(layers) ${g.name}`, description: g.servers.map((sv) => sv.name).join(', '), id: g.id })),
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Choose the default server for automatic upload',
      placeHolder: skipped.length ? `Not offered: ${skipped.map((sv) => `${sv.name} (${sv.type === 'inplace' ? 'In place' : 'no mappings'})`).join(', ')}` : undefined,
      matchOnDescription: true,
    });
    return picked?.id;
  };

  const toggle = async () => {
    const project = await pickProjectFor(config, 'Automatic upload for which project?');
    if (!project) return;
    const current = project.config.options.autoUpload;
    if (current !== 'never') {
      await context.workspaceState.update(lastModeKey(project), current);
      await setOptions(project, 'never');
      vscode.window.setStatusBarMessage(`$(cloud) Automatic upload is off for ${project.folder.name}`, 4000);
      return;
    }
    if (!config.servers(project).length) {
      const c = await vscode.window.showWarningMessage(`No deployment servers are configured for ${project.folder.name}.`, 'Configure…');
      if (c) await vscode.commands.executeCommand('iremote.openSettings');
      return;
    }
    let defaultServer = project.config.defaultServer;
    if (!config.defaultServers(project).length) {
      defaultServer = await chooseDefault(project);
      if (!defaultServer) return;
    } else {
      const problem = autoUploadProblem(config, project);
      if (problem) return refuse(problem.message, problem.serverId);
    }
    const mode = context.workspaceState.get<AutoUploadMode>(lastModeKey(project)) ?? 'always';
    await setOptions(project, mode === 'never' ? 'always' : mode, defaultServer);
    const fresh = config.projects.find((p) => p.root === project.root) ?? project;
    vscode.window.setStatusBarMessage(`$(cloud-upload) ${autoUploadTitle(fresh)} to ${config.defaultName(fresh)}`, 4000);
  };

  const pickMode = async () => {
    const project = await pickProjectFor(config, 'Configure automatic upload for…');
    if (!project) return;
    const current = project.config.options.autoUpload;
    const items: { label: string; mode: AutoUploadMode; description?: string }[] = [
      { label: 'Always', mode: 'always', description: 'Upload on every save, including auto-save' },
      { label: 'On explicit save action', mode: 'onExplicitSave', description: `Upload only on ${process.platform === 'darwin' ? '⌘S' : 'Ctrl+S'}` },
      { label: 'Never', mode: 'never' },
    ];
    const picked = await vscode.window.showQuickPick(
      items.map((i) => ({ ...i, label: `${i.mode === current ? '$(check) ' : ''}${i.label}` })),
      { placeHolder: `Upload changed files automatically to ${config.defaultName(project) ?? 'the default server'}` },
    );
    if (!picked || picked.mode === current) return;
    if (picked.mode === 'never') return setOptions(project, 'never');
    let defaultServer = project.config.defaultServer;
    if (!config.defaultServers(project).length) {
      defaultServer = await chooseDefault(project);
      if (!defaultServer) return;
    } else {
      const problem = autoUploadProblem(config, project);
      if (problem) return refuse(problem.message, problem.serverId);
    }
    await setOptions(project, picked.mode, defaultServer);
  };

  /** The status bar item's menu: the switch, the default server and the mode. */
  const statusMenu = async () => {
    const project = await pickProjectFor(config, 'Which project?');
    if (!project) return;
    const on = project.config.options.autoUpload !== 'never';
    type Item = vscode.QuickPickItem & { command: string };
    const items: Item[] = [
      { label: `$(cloud-upload) ${autoUploadTitle(project)}`, description: on ? 'on — click to turn off' : 'off — click to turn on', command: 'iremote.toggleAutoUpload' },
      { label: '$(star-empty) Set Default Server…', description: config.defaultName(project) ?? 'none', command: 'iremote.setDefaultServer' },
      { label: '$(list-selection) Automatic Upload Mode…', description: MODE_LABEL[project.config.options.autoUpload], command: 'iremote.autoUploadMode' },
      { label: '$(settings-gear) Deployment Settings…', command: 'iremote.openSettings' },
    ];
    const picked = await vscode.window.showQuickPick(items, { title: `iRemote — ${project.folder.name}` });
    if (picked) await vscode.commands.executeCommand(picked.command);
  };

  return [
    vscode.commands.registerCommand('iremote.toggleAutoUpload', guarded('Automatic upload', toggle)),
    // The "✓" twins the menus show while it is on (VS Code menus cannot draw a check mark for an extension command).
    vscode.commands.registerCommand('iremote.toggleAutoUpload.always', guarded('Automatic upload', toggle)),
    vscode.commands.registerCommand('iremote.toggleAutoUpload.explicit', guarded('Automatic upload', toggle)),
    vscode.commands.registerCommand('iremote.autoUploadMode', guarded('Automatic upload', pickMode)),
    vscode.commands.registerCommand('iremote.statusBarMenu', guarded('iRemote', statusMenu)),
  ];
};
