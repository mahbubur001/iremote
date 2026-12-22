import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { ConfigStore } from '../config/ConfigStore';
import { log } from '../util/log';

/** The part of the built-in Git extension's API (vscode.git, API version 1) used here. */
interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly onDidCommit?: vscode.Event<void>;
}
interface GitApi {
  readonly repositories: GitRepository[];
  readonly onDidOpenRepository: vscode.Event<GitRepository>;
}

/** Files changed by the commit at HEAD (also for the first commit of a repository). */
const committedFiles = (root: string): Promise<string[]> =>
  new Promise((resolve) =>
    execFile('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '-z', 'HEAD'], { cwd: root, timeout: 10_000, windowsHide: true }, (err, stdout) =>
      resolve(err ? [] : String(stdout).split('\0').filter(Boolean).map((rel) => join(root, rel))),
    ),
  );

/**
 * PhpStorm's commit dialog option "Upload files to <server>": after each commit made in VS Code, the committed files
 * (deleted ones excepted) are uploaded to their project's default server — after asking, or directly, per the
 * project's `uploadAfterCommit` option.
 */
export class UploadAfterCommit implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly watched = new Set<string>();

  constructor(private readonly config: ConfigStore) {
    void this.attach();
    this.disposables.push(config.onDidChange(() => void this.attach()));
  }

  private wanted(): boolean {
    return this.config.projects.some((p) => p.config.options.uploadAfterCommit !== 'never');
  }

  /** Subscribes to the Git extension once a project uses the option (activating Git is not free). */
  private async attach(): Promise<void> {
    if (this.watched.size || !this.wanted()) return;
    const ext = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>('vscode.git');
    if (!ext) return;
    try {
      const api = (ext.isActive ? ext.exports : await ext.activate()).getAPI(1);
      const watch = (repo: GitRepository) => {
        const key = repo.rootUri.toString();
        if (this.watched.has(key) || !repo.onDidCommit) return;
        this.watched.add(key);
        log.detail(`Upload after commit: watching commits in ${repo.rootUri.fsPath}`);
        this.disposables.push(repo.onDidCommit(() => void this.committed(repo.rootUri.fsPath)));
      };
      api.repositories.forEach(watch);
      this.disposables.push(api.onDidOpenRepository(watch));
    } catch (e) {
      log.error('Upload after commit: the Git extension is not available', e);
    }
  }

  /**
   * The workspace path of a committed file. Git reports paths with symlinks resolved (macOS: /var → /private/var), so
   * files are matched against the projects' real paths and re-rooted in the project folder as VS Code knows it.
   */
  private async toWorkspace(files: string[]): Promise<vscode.Uri[]> {
    const real = (p: string) => fs.realpath(p).catch(() => p);
    const roots = await Promise.all(this.config.projects.map(async (p) => ({ root: p.root, real: await real(p.root) })));
    const out: vscode.Uri[] = [];
    for (const file of files) {
      const st = await fs.stat(file).catch(() => undefined);
      if (!st?.isFile()) continue; // deleted by the commit
      const fileReal = await real(file);
      for (const r of roots) {
        const rel = relative(r.real, fileReal);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
          out.push(vscode.Uri.file(join(r.root, rel)));
          break;
        }
      }
    }
    return out;
  }

  private async committed(root: string): Promise<void> {
    const files = await committedFiles(root);
    log.detail(`Upload after commit: ${files.length} file(s) committed in ${root}`);
    const byProject = new Map<string, vscode.Uri[]>();
    for (const uri of await this.toWorkspace(files)) {
      const project = this.config.projectFor(uri);
      const server = project && this.config.defaultServer(project);
      if (!project || !server || project.config.options.uploadAfterCommit === 'never') continue;
      if (this.config.defaultServers(project).every((sv) => sv.type === 'inplace')) continue; // already on the web server
      if (!this.config.target(server).mapper.isDeployable(uri.fsPath)) continue;
      const key = project.folder.uri.toString();
      byProject.set(key, [...(byProject.get(key) ?? []), uri]);
    }
    for (const uris of byProject.values()) {
      const project = this.config.projectFor(uris[0])!;
      const name = this.config.defaultName(project)!;
      if (project.config.options.uploadAfterCommit === 'ask') {
        const what = uris.length === 1 ? `"${vscode.workspace.asRelativePath(uris[0], false)}"` : `${uris.length} files`;
        const choice = await vscode.window.showInformationMessage(`Committed ${what}. Upload to ${name}?`, 'Upload', 'Not Now');
        if (choice !== 'Upload') continue;
      }
      log.info(`Uploading ${uris.length} committed file(s) to ${name}`);
      await vscode.commands.executeCommand('iremote.uploadToDefault', uris[0], uris);
    }
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}
