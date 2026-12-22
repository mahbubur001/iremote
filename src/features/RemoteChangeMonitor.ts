import * as vscode from 'vscode';
import { posix } from 'node:path';
import type { ConfigStore } from '../config/ConfigStore';
import type { ServerManager } from '../core/ServerManager';
import type { RemoteFileSystemProvider } from '../fs/RemoteFileSystemProvider';
import type { StateCache } from '../core/StateCache';
import type { Deployer } from '../core/Deployer';
import { localUnchanged, remoteUnchanged } from '../core/compare';
import { parseRemoteUri, SCHEME } from '../fs/uri';
import { errorMessage } from '../protocol/types';
import { log } from '../util/log';

const MIN_INTERVAL_MS = 5000;

/**
 * PhpStorm "Notify about remote changes": when VS Code regains focus or an editor becomes active, open files are
 * re-checked against the server.
 * - Remote (`iremote://`) editors: clean ones reload silently; dirty ones get a warning.
 * - Local files mapped on the project's default server: when the server copy changed since the last upload or
 *   download, a notice offers Compare / Download. Only servers that can connect without a prompt are checked.
 */
export class RemoteChangeMonitor implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly lastCheck = new Map<string, number>();
  private readonly warned = new Set<string>();
  /** Local files: the remote version (size:mtime) already reported, so each change is announced once. */
  private readonly announced = new Map<string, string>();

  constructor(
    private readonly config: ConfigStore,
    private readonly servers: ServerManager,
    private readonly provider: RemoteFileSystemProvider,
    private readonly cache: StateCache,
    private readonly deployer: Deployer,
  ) {
    this.disposables.push(
      vscode.window.onDidChangeWindowState((s) => s.focused && void this.checkVisible()),
      vscode.window.onDidChangeActiveTextEditor((e) => e && void this.check([e.document])),
      vscode.workspace.onDidCloseTextDocument((d) => {
        this.lastCheck.delete(d.uri.toString());
        this.warned.delete(d.uri.toString());
        this.announced.delete(d.uri.toString());
      }),
    );
  }

  private enabledFor(serverId: string): boolean {
    const server = this.config.findServer(serverId);
    return !!server && server.project.config.options.notifyRemoteChanges && this.servers.canConnectQuietly(server);
  }

  private checkVisible(): Promise<void> {
    return this.check(vscode.window.visibleTextEditors.map((e) => e.document));
  }

  private async check(docs: readonly vscode.TextDocument[]): Promise<void> {
    const now = Date.now();
    for (const doc of docs) {
      if (doc.uri.scheme === 'file') {
        await this.checkLocal(doc, now);
        continue;
      }
      if (doc.uri.scheme !== SCHEME) continue;
      const key = doc.uri.toString();
      const { serverId, path } = parseRemoteUri(doc.uri);
      if (!this.enabledFor(serverId) || now - (this.lastCheck.get(key) ?? 0) < MIN_INTERVAL_MS) continue;
      this.lastCheck.set(key, now);
      const known = this.provider.knownVersion(doc.uri);
      if (!known) continue;
      try {
        const st = await this.servers.poolById(serverId).use((c) => c.stat(path));
        if (!st) continue;
        if (!(await this.provider.changedSince(doc.uri, st))) {
          this.warned.delete(key);
          continue;
        }
        if (!doc.isDirty) {
          this.provider.notifyChanged([doc.uri]);
          continue;
        }
        if (this.warned.has(key)) continue;
        this.warned.add(key);
        const choice = await vscode.window.showWarningMessage(
          `"${posix.basename(path)}" was modified on the server while you have unsaved changes.`,
          'Reload from Server',
          'Keep Mine',
        );
        if (choice === 'Reload from Server') {
          await vscode.window.showTextDocument(doc);
          await vscode.commands.executeCommand('workbench.action.files.revert');
          this.warned.delete(key);
        }
      } catch (e) {
        log.detail(`Remote change check failed for ${key}: ${e}`);
      }
    }
  }

  private async checkLocal(doc: vscode.TextDocument, now: number): Promise<void> {
    const key = doc.uri.toString();
    const project = this.config.projectFor(doc.uri);
    if (!project?.config.options.notifyRemoteChanges) return;
    const server = this.config.defaultServer(project);
    if (!server || server.type === 'inplace' || !this.servers.canConnectQuietly(server)) return;
    const target = this.config.target(server);
    const remotePath = target.mapper.isDeployable(doc.uri.fsPath) ? target.mapper.toRemote(doc.uri.fsPath) : undefined;
    // Without a record of a previous transfer there is no baseline to call the server copy "changed".
    const record = remotePath && this.cache.get(server.id, remotePath);
    if (!remotePath || !record || now - (this.lastCheck.get(key) ?? 0) < MIN_INTERVAL_MS) return;
    this.lastCheck.set(key, now);
    try {
      const st = await this.servers.pool(server).use((c) => c.stat(remotePath));
      if (!st || st.type === 'dir' || remoteUnchanged(st, record)) return;
      const version = `${st.size}:${st.mtime}`;
      if (this.announced.get(key) === version) return;
      this.announced.set(key, version);
      const local = await vscode.workspace.fs.stat(doc.uri).then(
        (s) => ({ size: s.size, mtime: s.mtime }),
        () => undefined,
      );
      const localEdits = doc.isDirty || !local || !localUnchanged(local, record);
      const choice = await vscode.window.showWarningMessage(
        `"${posix.basename(remotePath)}" was changed on ${server.name} since your last upload or download.${localEdits ? ' You have local changes too.' : ''}`,
        'Compare',
        'Download',
      );
      if (choice === 'Compare') await vscode.commands.executeCommand('iremote.compareWithDeployed', doc.uri);
      if (choice === 'Download') {
        if (localEdits) {
          const ok = await vscode.window.showWarningMessage(
            `Replace your local changes to "${posix.basename(remotePath)}" with the server version?`,
            { modal: true },
            'Download',
          );
          if (!ok) return;
        }
        const result = await this.deployer.downloadFile(target, remotePath, doc.uri.fsPath, undefined, { confirmed: true });
        if (result.failed.length) {
          log.error(`Downloading ${remotePath} from ${server.name} failed`, result.failed[0].error);
          void vscode.window.showErrorMessage(`Downloading "${posix.basename(remotePath)}" failed: ${errorMessage(result.failed[0].error)}`);
          return;
        }
        log.info(`Downloaded ${remotePath} from ${server.name}`);
        // The editor reloads a clean document by itself; unsaved edits are discarded as the user confirmed.
        if (doc.isDirty) {
          await vscode.window.showTextDocument(doc);
          await vscode.commands.executeCommand('workbench.action.files.revert');
        }
      }
    } catch (e) {
      log.detail(`Remote change check failed for ${key}: ${e}`);
    }
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}
