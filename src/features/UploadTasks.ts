import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { ConfigStore, Project, ResolvedServer } from '../config/ConfigStore';
import type { Deployer } from '../core/Deployer';
import { errorMessage } from '../protocol/types';

const TYPE = 'iremote';

interface UploadTaskDefinition extends vscode.TaskDefinition {
  /** 'upload': the given paths (default: the whole project); 'uploadChanged': files git reports as changed. */
  action: 'upload' | 'uploadChanged';
  /** Server id; the project's default server when omitted. */
  server?: string;
  /** Paths relative to the workspace folder ('upload' only; default: the local folders of the server's mappings). */
  paths?: string[];
}

const run = (cwd: string, args: string[]): Promise<string | undefined> =>
  new Promise((resolve) => execFile('git', args, { cwd, timeout: 20_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, out) => resolve(err ? undefined : String(out))));

/** Changed and untracked files of the project's git repository (deleted ones excluded), as absolute paths. */
const gitChangedFiles = async (root: string): Promise<string[] | undefined> => {
  const top = (await run(root, ['rev-parse', '--show-toplevel']))?.trim();
  const status = await run(root, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (!top || status === undefined) return undefined;
  // git reports paths with symlinks resolved (macOS: /var → /private/var); re-root them in the project folder.
  const [realTop, realRoot] = await Promise.all([fs.realpath(top), fs.realpath(root)]);
  const entries = status.split('\0');
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    if (xy[0] === 'R' || xy[0] === 'C') i++; // the next entry is the original path
    if (xy.includes('D')) continue;
    const rel = relative(realRoot, join(realTop, e.slice(3)));
    if (!rel.startsWith('..') && !isAbsolute(rel)) files.push(join(root, rel));
  }
  return files;
};

/**
 * PhpStorm's "Upload files before run" step as VS Code tasks: `iremote` tasks upload the project (or some paths, or
 * the files git reports as changed) to a server. Run them from Run Task or as a launch configuration's preLaunchTask.
 */
export class UploadTasks implements vscode.TaskProvider, vscode.Disposable {
  private readonly registration: vscode.Disposable;

  constructor(
    private readonly config: ConfigStore,
    private readonly deployer: Deployer,
  ) {
    this.registration = vscode.tasks.registerTaskProvider(TYPE, this);
  }

  provideTasks(): vscode.Task[] {
    const tasks: vscode.Task[] = [];
    for (const project of this.config.projects) {
      const def = this.config.defaultServer(project);
      const servers = [...(def ? [def] : []), ...this.config.servers(project).filter((s) => s.id !== def?.id)];
      for (const server of servers) {
        const suffix = this.config.projects.length > 1 ? ` (${project.folder.name})` : '';
        tasks.push(this.task(project, { type: TYPE, action: 'upload', server: server.id }, `Upload project to ${server.name}${suffix}`));
        tasks.push(this.task(project, { type: TYPE, action: 'uploadChanged', server: server.id }, `Upload changed files (git) to ${server.name}${suffix}`));
      }
      for (const group of this.config.groups(project).filter((g) => g.servers.length)) {
        const suffix = this.config.projects.length > 1 ? ` (${project.folder.name})` : '';
        tasks.push(this.task(project, { type: TYPE, action: 'upload', server: group.id }, `Upload project to ${group.name}${suffix}`));
        tasks.push(this.task(project, { type: TYPE, action: 'uploadChanged', server: group.id }, `Upload changed files (git) to ${group.name}${suffix}`));
      }
    }
    return tasks;
  }

  resolveTask(task: vscode.Task): vscode.Task | undefined {
    const def = task.definition as UploadTaskDefinition;
    if (def.type !== TYPE) return undefined;
    const folder = typeof task.scope === 'object' ? task.scope : vscode.workspace.workspaceFolders?.[0];
    const project = folder && this.config.projects.find((p) => p.folder.uri.toString() === folder.uri.toString());
    if (!project) return undefined;
    // resolveTask must keep the original definition object.
    return new vscode.Task(def, project.folder, task.name, TYPE, this.execution(project, def));
  }

  private task(project: Project, def: UploadTaskDefinition, name: string): vscode.Task {
    const task = new vscode.Task(def, project.folder, name, TYPE, this.execution(project, def));
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Silent, clear: true };
    return task;
  }

  private execution(project: Project, def: UploadTaskDefinition): vscode.CustomExecution {
    return new vscode.CustomExecution(async () => {
      const write = new vscode.EventEmitter<string>();
      const close = new vscode.EventEmitter<number>();
      const line = (s = '') => write.fire(`${s.replace(/\n/g, '\r\n')}\r\n`);
      return {
        onDidWrite: write.event,
        onDidClose: close.event,
        open: () => {
          void this.upload(project, def, line).then(
            (code) => close.fire(code),
            (e) => {
              line(`Upload failed: ${errorMessage(e)}`);
              close.fire(1);
            },
          );
        },
        close: () => undefined,
      };
    });
  }

  private async upload(project: Project, def: UploadTaskDefinition, line: (s?: string) => void): Promise<number> {
    // A server id, a group id (all members), or nothing: the default server or group.
    const group = def.server ? this.config.groups(project).find((g) => g.id === def.server) : undefined;
    const one = def.server && !group ? this.config.findServer(def.server, project) : undefined;
    const servers: ResolvedServer[] = group ? group.servers : one ? [one] : def.server ? [] : this.config.defaultServers(project);
    if (!servers.length) {
      line(def.server ? `Server or group "${def.server}" is not configured for ${project.folder.name}.` : `${project.folder.name} has no default deployment server.`);
      return 1;
    }
    let code = 0;
    for (const server of servers) code = Math.max(code, await this.uploadTo(project, server, def, line));
    return code;
  }

  private async uploadTo(project: Project, server: ResolvedServer, def: UploadTaskDefinition, line: (s?: string) => void): Promise<number> {
    const target = this.config.target(server);
    let paths: string[];
    if (def.action === 'uploadChanged') {
      const changed = await gitChangedFiles(project.root);
      if (!changed) {
        line(`${project.folder.name} is not a git repository (or git is not installed).`);
        return 1;
      }
      paths = changed.filter((p) => target.mapper.isDeployable(p));
      if (!paths.length) {
        line(`No changed files to upload to ${server.name}.`);
        return 0;
      }
    } else {
      // The whole project is what its mappings deploy (their local folders).
      paths = def.paths?.length ? def.paths.map((p) => join(project.root, p)) : [...target.mapper.localRoots];
      if (!paths.length) {
        line(`${server.name} has no mappings for ${project.folder.name}. Add one in Deployment Settings ▸ Mappings.`);
        return 1;
      }
    }
    line(`Uploading ${def.action === 'uploadChanged' ? `${paths.length} changed file(s)` : paths.map((p) => vscode.workspace.asRelativePath(p)).join(', ')} to ${server.name}…`);
    const result = await this.deployer.upload(target, paths, target.options.warnOnNewerRemote !== 'none');
    const parts = [`${result.transferred} uploaded`];
    if (result.upToDate) parts.push(`${result.upToDate} up to date`);
    if (result.skipped) parts.push(`${result.skipped} skipped`);
    if (result.failed.length) parts.push(`${result.failed.length} failed`);
    for (const f of result.failed) line(`  ✗ ${vscode.workspace.asRelativePath(f.path)}: ${errorMessage(f.error)}`);
    line(parts.join(', '));
    return result.failed.length ? 1 : 0;
  }

  dispose(): void {
    this.registration.dispose();
  }
}
