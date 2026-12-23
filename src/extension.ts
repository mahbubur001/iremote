import * as vscode from 'vscode';
import { basename } from 'node:path';
import { ConfigStore } from './config/ConfigStore';
import { Credentials } from './config/Credentials';
import { ServerManager } from './core/ServerManager';
import { TransferQueue } from './core/TransferQueue';
import { StateCache } from './core/StateCache';
import { Deployer, type ConflictDecision, type ConflictInfo } from './core/Deployer';
import { SyncEngine } from './core/SyncEngine';
import { MergeBaseStore } from './core/MergeBaseStore';
import { mergeBeforeUpload } from './features/MergeOnUpload';
import { RemoteFileSystemProvider } from './fs/RemoteFileSystemProvider';
import { remoteUri } from './fs/uri';
import { RemoteHostTree } from './views/RemoteHostTree';
import { TransferView } from './views/TransferView';
import { StatusBar } from './views/StatusBar';
import { Decorations } from './views/Decorations';
import { AutoUploader } from './features/AutoUploader';
import { RemoteChangeMonitor } from './features/RemoteChangeMonitor';
import { GitIgnoreOffer } from './features/GitIgnoreOffer';
import { UploadAfterCommit } from './features/UploadAfterCommit';
import { UploadTasks } from './features/UploadTasks';
import { registerDeploymentCommands } from './commands/deployment';
import { registerRemoteCommands } from './commands/remote';
import { registerRemoteEditCommands } from './commands/remoteEdit';
import { registerAutoUploadCommands } from './commands/autoUpload';
import { registerSshCommands } from './commands/ssh';
import { RemoteError } from './protocol/types';
import { log, type LogLevel } from './util/log';
import type { Services } from './services';

let cache: StateCache | undefined;

/** Conflict prompts are shown one at a time even when several uploads run in parallel. */
const createConflictPrompt = (queue: TransferQueue, merge: (info: ConflictInfo) => Promise<boolean | undefined>) => {
  let chain: Promise<unknown> = Promise.resolve();
  const ask = async (info: ConflictInfo): Promise<ConflictDecision> => {
    const name = basename(info.localPath);
    for (;;) {
      const upload = info.direction === 'upload';
      const choice = await vscode.window.showWarningMessage(
        upload ? `"${name}" on ${info.target.server.name} has changed.` : `Your local "${name}" has changes.`,
        {
          modal: true,
          detail: `${info.reason}\n\nRemote: ${info.remotePath}\nModified: ${info.remote.mtime ? new Date(info.remote.mtime).toLocaleString() : 'unknown'}, ${info.remote.size} bytes\n\n${upload ? 'Uploading will overwrite the remote version.' : 'Downloading will overwrite your local version.'}`,
        },
        ...(upload ? ['Merge and Upload…'] : []),
        'Overwrite',
        'Compare',
        'Skip',
      );
      if (choice === 'Merge and Upload…') {
        const merged = await merge(info);
        if (merged === undefined) continue;
        return merged ? 'overwrite' : 'skip';
      }
      if (choice === 'Compare') {
        await vscode.commands.executeCommand(
          'vscode.diff',
          remoteUri(info.target.server.id, info.remotePath),
          vscode.Uri.file(info.localPath),
          `${name} (${info.target.server.name} ↔ Local)`,
        );
        continue;
      }
      if (choice === 'Overwrite') return 'overwrite';
      if (choice === 'Skip') return 'skip';
      void queue.cancel(info.target.server.id);
      throw new RemoteError('Cancelled', upload ? 'Upload cancelled.' : 'Download cancelled.');
    }
  };
  return (info: ConflictInfo): Promise<ConflictDecision> => {
    const next = chain.then(() => ask(info));
    chain = next.catch(() => undefined);
    return next;
  };
};

/** Local deletions requested by a folder download ("Delete target items when source ones do not exist"). */
const trashLocal = async (paths: string[], confirm: boolean): Promise<string[]> => {
  if (confirm) {
    const shown = paths.slice(0, 8).map((p) => vscode.workspace.asRelativePath(p)).join('\n');
    const ok = await vscode.window.showWarningMessage(
      `Move ${paths.length} local item(s) that no longer exist on the server to the trash?`,
      { modal: true, detail: `${shown}${paths.length > 8 ? `\n… and ${paths.length - 8} more` : ''}` },
      'Move to Trash',
    );
    if (!ok) return [];
  }
  const removed: string[] = [];
  for (const p of paths) {
    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(p), { recursive: true, useTrash: true });
      removed.push(p);
    } catch (e) {
      log.error(`Moving ${p} to the trash failed`, e);
    }
  }
  return removed;
};

const reportProblems = (config: ConfigStore): void => {
  const problems = config.problems;
  if (problems.length === 0) return;
  problems.forEach((p) => log.error(`Configuration: ${p}`));
  void vscode.window
    .showWarningMessage(`iRemote configuration: ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}`, 'Show Log')
    .then((c) => c && log.show());
};

/** Handed to the extension's own end-to-end tests only (extensionMode Test), never to other extensions. */
export interface TestApi {
  remoteHost: RemoteHostTree;
}

export async function activate(context: vscode.ExtensionContext): Promise<TestApi | undefined> {
  const channel = vscode.window.createOutputChannel('iRemote', { log: true });
  context.subscriptions.push(channel);
  log.attach({
    error: (m) => channel.error(m),
    info: (m) => channel.info(m),
    debug: (m) => channel.debug(m),
    show: () => channel.show(true),
    level: () => vscode.workspace.getConfiguration('iremote').get<LogLevel>('log.level', 'brief'),
  });

  const config = new ConfigStore(context);
  const credentials = new Credentials(context);
  const servers = new ServerManager(config, credentials, () => {
    const c = vscode.workspace.getConfiguration('iremote');
    return {
      timeoutMs: c.get<number>('connection.timeoutSeconds', 20) * 1000,
      idleCloseMs: c.get<number>('connection.idleCloseSeconds', 300) * 1000,
    };
  });
  const queue = new TransferQueue(
    (id) => servers.poolById(id),
    (id) => config.findServer(id)?.project.config.options.concurrency ?? 4,
  );
  cache = new StateCache(vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'sync-state.json').fsPath);
  await Promise.all([config.initialize(), cache.load()]);

  const storage = context.storageUri ?? context.globalStorageUri;
  const bases = new MergeBaseStore(vscode.Uri.joinPath(storage, 'merge-base').fsPath);
  const merge = (info: ConflictInfo) =>
    mergeBeforeUpload(info, { servers, bases, tmpRoot: vscode.Uri.joinPath(storage, 'merge').fsPath, markOwnWrite: (p) => deployer.markOwnWrite(p) }); // called once the deployer exists
  const deployer = new Deployer(
    queue,
    cache,
    {
      onConflict: createConflictPrompt(queue, merge),
      log: (m) => log.info(m),
      trashLocal,
      keepMergeBase: (serverId, remotePath, localPath) => bases.keep(serverId, remotePath, localPath),
    },
    (id) => servers.poolById(id),
  );
  // Turning "Keep base copies for merging" off deletes the stored base revisions (as PhpStorm does).
  const clearBases = () => {
    if (!config.projects.some((p) => p.config.options.keepMergeBase)) void bases.clear();
  };
  const sync = new SyncEngine(deployer, cache);
  const fsProvider = new RemoteFileSystemProvider(servers, config);
  RemoteFileSystemProvider.register(context, fsProvider);
  const tree = new RemoteHostTree(context, config, servers, queue, cache);

  const services: Services = { context, config, credentials, servers, queue, cache, deployer, sync, fsProvider, tree };

  context.subscriptions.push(
    config,
    servers,
    tree,
    new TransferView(context, queue),
    new StatusBar(config, queue),
    new Decorations(config),
    new AutoUploader(config, deployer),
    new RemoteChangeMonitor(config, servers, fsProvider, cache, deployer),
    new GitIgnoreOffer(config, context.workspaceState),
    new UploadAfterCommit(config),
    new UploadTasks(config, deployer),
    ...registerDeploymentCommands(services),
    ...registerRemoteCommands(services),
    ...registerRemoteEditCommands(services),
    ...registerAutoUploadCommands(services),
    ...registerSshCommands(services).disposables,
    config.onDidChange(() => reportProblems(config)),
    config.onDidChange(clearBases),
  );
  reportProblems(config);

  log.info(`iRemote activated (${config.allServers().length} server(s))`);
  return context.extensionMode === vscode.ExtensionMode.Test ? { remoteHost: tree } : undefined;
}

export async function deactivate(): Promise<void> {
  await cache?.flush();
}
