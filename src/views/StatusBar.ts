import * as vscode from 'vscode';
import type { ConfigStore, Project } from '../config/ConfigStore';
import type { TransferQueue } from '../core/TransferQueue';

/** Shows the default server and auto-upload mode for the active project, plus a live transfer counter. */
export class StatusBar implements vscode.Disposable {
  private readonly server: vscode.StatusBarItem;
  private readonly transfers: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly config: ConfigStore,
    private readonly queue: TransferQueue,
  ) {
    // Right side, before the editor's Ln/Col (priority 100.5): IDE-wide state sits with the file facts, as in PhpStorm.
    this.server = vscode.window.createStatusBarItem('iremote.server', vscode.StatusBarAlignment.Right, 200);
    this.server.name = 'iRemote Default Server';
    this.transfers = vscode.window.createStatusBarItem('iremote.transfers', vscode.StatusBarAlignment.Right, 199);
    this.transfers.name = 'iRemote Transfers';
    this.transfers.command = 'iremote.showTransferLog';
    const update = () => this.update();
    // Queue events fire several times per file; a folder upload must not flood the window with status bar updates.
    const schedule = () => {
      if (this.timer) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.update();
      }, 150);
    };
    queue.on('changed', schedule);
    queue.on('idle', schedule);
    this.disposables.push(
      this.server,
      this.transfers,
      new vscode.Disposable(() => {
        queue.off('changed', schedule);
        queue.off('idle', schedule);
        if (this.timer) clearTimeout(this.timer);
      }),
      config.onDidChange(update),
      vscode.window.onDidChangeActiveTextEditor(update),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('iremote.statusBar') && update()),
    );
    this.update();
  }

  private activeProject(): Project | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return (uri && this.config.projectFor(uri)) ?? this.config.projects.find((p) => p.exists) ?? this.config.projects[0];
  }

  private update(): void {
    const enabled = vscode.workspace.getConfiguration('iremote').get<boolean>('statusBar.enabled', true);
    const project = this.activeProject();
    // The Remote Host … menu shows "✓ Automatic Upload (mode)" for the active project.
    void vscode.commands.executeCommand('setContext', 'iremote.autoUpload', project?.config.options.autoUpload ?? 'never');
    if (!enabled) {
      this.server.hide();
      this.transfers.hide();
      return;
    }
    if (project && this.usesDeployment(project)) this.showServer(project);
    else this.server.hide();
    this.showTransfers();
  }

  /**
   * The project deploys somewhere: a default server is set, or a server has mappings for it. Servers are shared with
   * all projects by default, so merely having servers does not count — other projects keep a quiet status bar.
   */
  private usesDeployment(project: Project): boolean {
    return !!project.config.defaultServer || this.config.servers(project).some((s) => s.mappings.length > 0);
  }

  private showServer(project: Project): void {
    const targets = this.config.defaultServers(project);
    const group = this.config.defaultGroup(project);
    const name = group ? `${group.name} (${targets.length})` : targets[0]?.name;
    const mode = project.config.options.autoUpload;
    const auto = targets.length > 0 && mode !== 'never';
    this.server.text = `$(${auto ? 'cloud-upload' : 'cloud'}) ${name ?? 'No default server'}`;
    this.server.tooltip = new vscode.MarkdownString(
      `**iRemote** — ${project.folder.name}\n\nDefault ${group ? `server group: ${group.name} — ${targets.map((s) => s.name).join(', ') || 'no servers'}` : `server: ${name ?? '—'}`}\n\nAutomatic upload: ${
        mode === 'always' ? 'Always' : mode === 'onExplicitSave' ? 'On explicit save' : 'Never'
      }\n\nClick for Automatic Upload and the default server.`,
    );
    this.server.command = 'iremote.statusBarMenu';
    this.server.show();
  }

  /** Transfers in progress or failed, whichever project they belong to. */
  private showTransfers(): void {
    const pending = this.queue.pendingCount;
    const failed = this.queue.tasks.filter((t) => t.status === 'failed').length;
    if (pending) {
      this.transfers.text = `$(sync~spin) ${pending}`;
      this.transfers.tooltip = `${pending} transfer(s) in progress`;
      this.transfers.backgroundColor = undefined;
      this.transfers.show();
    } else if (failed) {
      this.transfers.text = `$(error) ${failed}`;
      this.transfers.tooltip = `${failed} failed transfer(s) — click to view`;
      this.transfers.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      this.transfers.show();
    } else {
      this.transfers.hide();
    }
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}
