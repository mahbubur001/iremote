import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import { posix, basename, isAbsolute } from 'node:path';
import type { Services } from '../services';
import type { ResolvedServer } from '../config/ConfigStore';
import { SERVER_TYPE_LABELS } from '../config/schema';
import { remoteUri } from '../fs/uri';
import { isDirStat, nodePath, type RemoteNode } from '../views/RemoteHostTree';
import { adHocTarget, confirmUpload, transferable, guarded, remoteBasename, reportResult } from './helpers';
import { SyncPanel } from '../webviews/SyncPanel';
import { PermissionsPanel } from '../webviews/PermissionsPanel';

type EntryNode = Extract<RemoteNode, { kind: 'entry' }>;
type PathNode = Exclude<RemoteNode, { kind: 'error' }>;

const validName = (v: string) =>
  !v.trim() ? 'Name cannot be empty' : v.includes('\\') || v.split('/').some((seg) => seg === '.' || seg === '..') ? 'Invalid name' : undefined;

export const registerRemoteCommands = (s: Services): vscode.Disposable[] => {
  const { config, deployer, tree, servers } = s;

  /** Context-menu commands receive (clicked, selection); fall back to the tree selection for keybindings. */
  const selection = (node?: RemoteNode, nodes?: RemoteNode[]): PathNode[] => {
    const list = nodes?.length ? nodes : node ? [node] : [...tree.selection];
    return list.filter((n): n is PathNode => n.kind !== 'error');
  };

  const parentOf = (node: PathNode): RemoteNode | undefined => tree.getParent(node);

  const uploadInto = async (server: ResolvedServer, targetDir: string, files: vscode.Uri[]) => {
    if (!transferable(server)) return;
    if (!(await confirmUpload(server, files.map((f) => f.fsPath)))) return;
    const base = config.target(server);
    const pairs = files.map((f) => ({ local: f.fsPath, remote: posix.join(targetDir, basename(f.fsPath)) }));
    const target = adHocTarget(base, pairs);
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Uploading to ${server.name}` },
      () => deployer.upload(target, files.map((f) => f.fsPath), base.options.warnOnNewerRemote !== 'none'),
    );
    reportResult('Uploaded', server, result);
  };

  /** Drag and drop inside the Remote Host: asks before replacing entries that already exist in the target folder. */
  const moveInto = async (server: ResolvedServer, sources: string[], targetDir: string) => {
    const target = config.target(server);
    const moves = sources.map((from) => ({ from, to: posix.join(targetDir, posix.basename(from)) }));
    const existing = await servers.pool(server).use(async (c) => {
      const names = new Set((await c.list(targetDir)).map((e) => e.name));
      return new Set(moves.filter((m) => names.has(posix.basename(m.to))).map((m) => m.to));
    });
    let overwrite = false;
    if (existing.size) {
      const what = existing.size === 1 ? `"${posix.basename([...existing][0])}" already exists` : `${existing.size} items already exist`;
      const choice = await vscode.window.showWarningMessage(
        `${what} in ${targetDir}. Replace?`,
        { modal: true, detail: 'Replaced files and folders cannot be restored.' },
        existing.size === moves.length ? 'Replace' : 'Replace All',
        ...(existing.size === moves.length ? [] : ['Skip Existing']),
      );
      if (!choice) return;
      overwrite = choice !== 'Skip Existing';
    }
    const todo = overwrite ? moves : moves.filter((m) => !existing.has(m.to));
    await Promise.all(todo.map((m) => deployer.renameRemote(target, m.from, m.to, { overwrite })));
    s.fsProvider.notifyChanged(todo.flatMap((m) => [remoteUri(server.id, m.from), remoteUri(server.id, m.to)]));
    tree.refresh();
  };

  tree.setHandlers({ dropFiles: uploadInto, move: moveInto });

  /**
   * Remote Host clipboard (Copy / Cut → Paste), like a file manager's. `local` holds files copied in the Explorer
   * (⌘C there): pasted into the Remote Host they are uploaded. `stamp` is the system clipboard text right after that
   * copy; once it differs something else was copied since, and the entry is stale.
   */
  let clipboard: { op: 'copy' | 'cut'; items: EntryNode[] } | { op: 'local'; files: vscode.Uri[]; stamp: string } | undefined;
  const setClipboard = (value: typeof clipboard) => {
    clipboard = value;
    const filled = !!value && (value.op === 'local' ? value.files.length : value.items.length) > 0;
    void vscode.commands.executeCommand('setContext', 'iremote.remoteClipboard', filled);
    tree.setClipboard(filled);
  };

  /** Clipboard text that lists only existing absolute local paths (Explorer "Copy Path", a terminal, …), as URIs. */
  const localPathsIn = async (text: string): Promise<vscode.Uri[]> => {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length || lines.length > 1000) return [];
    const uris = lines.map((l) => (l.startsWith('file://') ? vscode.Uri.parse(l) : vscode.Uri.file(l)));
    if (!uris.every((u) => isAbsolute(u.fsPath))) return [];
    const exist = await Promise.all(uris.map((u) => fs.stat(u.fsPath).then(() => true, () => false)));
    return exist.every(Boolean) ? uris : [];
  };

  /** "index.php" → "index copy.php", "index copy 2.php", … (folders: "name copy"). */
  const copyName = (name: string, isDir: boolean, taken: Set<string>): string => {
    const dot = isDir ? -1 : name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    for (let i = 1; ; i++) {
      const candidate = `${stem} copy${i > 1 ? ` ${i}` : ''}${ext}`;
      if (!taken.has(candidate)) return candidate;
    }
  };

  /** Copies or moves entries into a folder of `server`, asking before replacing existing names. */
  const pasteInto = async (server: ResolvedServer, targetDir: string, op: 'copy' | 'cut', items: EntryNode[]) => {
    const dst = config.target(server);
    const names = new Set(await servers.pool(server).use(async (c) => (await c.list(targetDir)).map((e) => e.name)));
    const plans = items
      .filter((i) => !(isDirStat(i.stat) && (targetDir === i.path || targetDir.startsWith(`${i.path}/`))))
      .map((i) => {
        const sameFolder = i.server.id === server.id && posix.dirname(i.path) === targetDir;
        // Copying into the item's own folder makes a duplicate; moving there is a no-op.
        const name = sameFolder && op === 'copy' ? copyName(posix.basename(i.path), isDirStat(i.stat), names) : posix.basename(i.path);
        if (sameFolder && op === 'copy') names.add(name);
        return { item: i, to: posix.join(targetDir, name), noop: sameFolder && op === 'cut' };
      })
      .filter((p) => !p.noop);
    const clashes = plans.filter((p) => names.has(posix.basename(p.to)) && !(p.item.server.id === server.id && posix.dirname(p.item.path) === targetDir));
    let overwrite = false;
    if (clashes.length) {
      const what = clashes.length === 1 ? `"${posix.basename(clashes[0].to)}" already exists` : `${clashes.length} items already exist`;
      const all = clashes.length === plans.length;
      const choice = await vscode.window.showWarningMessage(
        `${what} in ${targetDir}. Replace?`,
        { modal: true, detail: 'Replaced files and folders cannot be restored.' },
        all ? 'Replace' : 'Replace All',
        ...(all ? [] : ['Skip Existing']),
      );
      if (!choice) return;
      overwrite = choice !== 'Skip Existing';
    }
    const todo = overwrite ? plans : plans.filter((p) => !clashes.includes(p));
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `${op === 'copy' ? 'Copying' : 'Moving'} on ${server.name}` }, () =>
      Promise.all(
        todo.map(async ({ item, to }) => {
          const src = config.target(item.server);
          if (op === 'cut' && item.server.id === server.id) return deployer.renameRemote(src, item.path, to, { overwrite });
          await deployer.copyRemote(src, item.path, dst, to, { overwrite });
          if (op === 'cut') await deployer.deleteRemote(src, item.path, isDirStat(item.stat));
        }),
      ),
    );
    s.fsProvider.notifyChanged(todo.flatMap(({ item, to }) => [remoteUri(item.server.id, item.path), remoteUri(server.id, to)]));
    tree.refresh();
  };

  const openEntry = async (node: EntryNode, preferLocal: boolean) => {
    const local = config.target(node.server).mapper.toLocal(node.path);
    if (preferLocal && local && (await fs.stat(local).then((st) => st.isFile(), () => false))) {
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(local));
      return;
    }
    await vscode.commands.executeCommand('vscode.open', remoteUri(node.server.id, node.path));
  };

  return [
    vscode.commands.registerCommand(
      'iremote.remote.switchServer',
      guarded('Choose server', async () => {
        const sel = tree.currentServer?.id;
        const picked = await vscode.window.showQuickPick(
          config.uniqueServers().map((sv) => ({
            label: `${sv.id === sel ? '$(check) ' : ''}${sv.name}`,
            description: `${SERVER_TYPE_LABELS[sv.type]} · ${sv.type === 'local' || sv.type === 'inplace' ? sv.rootPath : sv.host}`,
            id: sv.id,
          })),
          { placeHolder: 'Show which server in Remote Host?' },
        );
        if (picked) await tree.selectServer(picked.id);
      }),
    ),

    // The ▾ on the server row in Remote Host: PhpStorm's server dropdown, as far as a tree view allows.
    vscode.commands.registerCommand('iremote.remote.switchServerInline', () => vscode.commands.executeCommand('iremote.remote.switchServer')),
    vscode.commands.registerCommand('iremote.remote.refresh', (node?: RemoteNode) => tree.refresh(node && node.kind !== 'error' ? node : undefined)),
    vscode.commands.registerCommand('iremote.remote.collapseAll', () => tree.collapseAll()),
    vscode.commands.registerCommand('iremote.remote.selectOpened', guarded('Select opened file', () => tree.revealActiveEditor())),

    // PhpStorm's Show Size / Show Date / Show Permissions view options. VS Code menus cannot show a check mark for an
    // extension command, so each option has an "on" twin (titled with ✓) that the "…" menu shows while it is enabled.
    ...(
      [
        ['toggleShowSize', 'size'],
        ['toggleShowDate', 'date'],
        ['toggleShowPermissions', 'permissions'],
        ['toggleShowTooltips', 'tooltips'],
        ['toggleHighlightSymlinks', 'symlinks'],
        ['toggleHighlightMappings', 'mappings'],
      ] as const
    ).flatMap(([command, option]) => [
      vscode.commands.registerCommand(`iremote.remote.${command}`, () => tree.toggleDetail(option)),
      vscode.commands.registerCommand(`iremote.remote.${command}.on`, () => tree.toggleDetail(option)),
    ]),

    vscode.commands.registerCommand(
      'iremote.remote.open',
      guarded('Open remote file', async (node?: RemoteNode) => {
        const [n] = selection(node);
        if (n?.kind !== 'entry' || isDirStat(n.stat)) return;
        const behavior = vscode.workspace.getConfiguration('iremote').get<string>('remoteHost.openBehavior', 'remote');
        await openEntry(n, behavior === 'localIfMapped');
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.remote.openLocal',
      guarded('Open local file', async (node?: RemoteNode) => {
        const [n] = selection(node);
        if (n?.kind !== 'entry') return;
        const local = config.target(n.server).mapper.toLocal(n.path);
        if (!local) return;
        if (!(await fs.stat(local).then(() => true, () => false))) {
          const c = await vscode.window.showInformationMessage(`${basename(local)} does not exist locally.`, 'Download');
          if (c) await vscode.commands.executeCommand('iremote.remote.download', n);
          return;
        }
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(local));
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.remote.newFile',
      guarded('New file', async (node?: RemoteNode) => {
        const [n] = selection(node);
        if (!n) return;
        const dir = n.kind === 'server' || isDirStat(n.stat) ? nodePath(n) : posix.dirname(n.path);
        const inline = await tree.editName('newFile', dir);
        const name = inline !== null ? inline : await vscode.window.showInputBox({ prompt: `New file in ${dir}`, validateInput: validName });
        if (!name) return;
        const uri = remoteUri(n.server.id, posix.join(dir, name));
        const parentDir = posix.dirname(uri.path);
        if (parentDir !== dir) await vscode.workspace.fs.createDirectory(remoteUri(n.server.id, parentDir));
        await vscode.workspace.fs.writeFile(uri, new Uint8Array());
        tree.refresh(n.kind === 'server' || isDirStat(n.stat) ? n : parentOf(n));
        await vscode.commands.executeCommand('vscode.open', uri);
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.remote.newFolder',
      guarded('New folder', async (node?: RemoteNode) => {
        const [n] = selection(node);
        if (!n) return;
        const dir = n.kind === 'server' || isDirStat(n.stat) ? nodePath(n) : posix.dirname(n.path);
        const inline = await tree.editName('newFolder', dir);
        const name = inline !== null ? inline : await vscode.window.showInputBox({ prompt: `New folder in ${dir}`, validateInput: validName });
        if (!name) return;
        await deployer.mkdir(config.target(n.server), posix.join(dir, name));
        tree.refresh(n.kind === 'server' || isDirStat(n.stat) ? n : parentOf(n));
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.remote.rename',
      guarded('Rename', async (node?: RemoteNode) => {
        const [n] = selection(node);
        if (n?.kind !== 'entry') return;
        const oldName = posix.basename(n.path);
        const inline = await tree.editName('rename', n.path, oldName);
        const name =
          inline !== null
            ? inline
            : await vscode.window.showInputBox({
                prompt: `Rename ${n.path}`,
                value: oldName,
                valueSelection: [0, oldName.lastIndexOf('.') > 0 ? oldName.lastIndexOf('.') : oldName.length],
                validateInput: (v) => (v.includes('/') ? 'Use the Remote Host drag and drop to move files' : validName(v)),
              });
        if (!name || name === oldName) return;
        const to = posix.join(posix.dirname(n.path), name);
        const exists = await servers.pool(n.server).use((c) => c.stat(to));
        if (exists) {
          const ok = await vscode.window.showWarningMessage(`${name} already exists. Replace it?`, { modal: true }, 'Replace');
          if (!ok) return;
        }
        await deployer.renameRemote(config.target(n.server), n.path, to, { overwrite: !!exists });
        s.fsProvider.notifyChanged([remoteUri(n.server.id, n.path), remoteUri(n.server.id, to)]);
        tree.refresh(parentOf(n));
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.remote.delete',
      guarded('Delete', async (node?: RemoteNode, nodes?: RemoteNode[]) => {
        const items = selection(node, nodes).filter((n): n is EntryNode => n.kind === 'entry');
        if (items.length === 0) return;
        const server = items[0].server;
        if (server.project.config.options.confirmRemoteDelete) {
          const what = items.length === 1 ? `"${items[0].path}"` : `${items.length} items`;
          const ok = await vscode.window.showWarningMessage(
            `Delete ${what} on ${server.name}?`,
            { modal: true, detail: items.some((i) => isDirStat(i.stat)) ? 'Folders are deleted with all their contents. This cannot be undone.' : 'This cannot be undone.' },
            'Delete',
          );
          if (!ok) return;
        }
        await Promise.all(items.map((i) => deployer.deleteRemote(config.target(i.server), i.path, i.stat.type === 'dir')));
        s.fsProvider.notifyChanged(items.map((i) => remoteUri(i.server.id, i.path)));
        new Set(items.map((i) => parentOf(i))).forEach((p) => tree.refresh(p));
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.remote.download',
      guarded('Download', async (node?: RemoteNode, nodes?: RemoteNode[]) => {
        const items = selection(node, nodes);
        if (items.length === 0) return;
        const server = items[0].server;
        const base = config.target(server);
        const paths = items.map(nodePath);
        const mapped = paths.filter((p) => base.mapper.toLocal(p));
        if (mapped.length) {
          const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Downloading from ${server.name}` }, () =>
            deployer.download(base, mapped),
          );
          reportResult('Downloaded', server, result);
        }
        const unmapped = paths.filter((p) => !base.mapper.toLocal(p));
        if (unmapped.length) {
          const dest = await vscode.window.showOpenDialog({
            canSelectFolders: true,
            canSelectFiles: false,
            openLabel: 'Download Here',
            title: `${unmapped.length} item(s) are not mapped — choose a local folder`,
            defaultUri: server.project.folder.uri,
          });
          if (!dest?.[0]) return;
          const target = adHocTarget(base, unmapped.map((r) => ({ local: posix.join(dest[0].fsPath.replace(/\\/g, '/'), remoteBasename(r)), remote: r })));
          const result = await deployer.download(target, unmapped);
          reportResult('Downloaded', server, result);
        }
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.remote.uploadHere',
      guarded('Upload', async (node?: RemoteNode) => {
        const [n] = selection(node);
        if (!n) return;
        const dir = n.kind === 'server' || isDirStat(n.stat) ? nodePath(n) : posix.dirname(n.path);
        const files = await vscode.window.showOpenDialog({
          canSelectMany: true,
          canSelectFiles: true,
          canSelectFolders: true,
          openLabel: 'Upload',
          title: `Upload to ${n.server.name}:${dir}`,
          defaultUri: n.server.project.folder.uri,
        });
        if (!files?.length) return;
        await uploadInto(n.server, dir, files);
        tree.refresh(n.kind === 'server' || isDirStat(n.stat) ? n : parentOf(n));
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.remote.compareWithLocal',
      guarded('Compare', async (node?: RemoteNode) => {
        const [n] = selection(node);
        if (n?.kind !== 'entry') return;
        const local = config.target(n.server).mapper.toLocal(n.path);
        if (!local) return;
        if (!(await fs.stat(local).then(() => true, () => false))) {
          return void vscode.window.showInformationMessage(`${basename(local)} does not exist locally.`);
        }
        await vscode.commands.executeCommand('vscode.diff', remoteUri(n.server.id, n.path), vscode.Uri.file(local), `${posix.basename(n.path)} (${n.server.name} ↔ Local)`);
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.remote.syncWithLocal',
      guarded('Sync', async (node?: RemoteNode) => {
        const [n] = selection(node);
        if (!n) return;
        const target = config.target(n.server);
        const localRoots = n.kind === 'server' ? target.mapper.localRoots : [target.mapper.toLocal(n.path)].filter((p): p is string => !!p);
        if (localRoots.length === 0) return void vscode.window.showWarningMessage('This remote folder is not mapped to a local folder.');
        SyncPanel.show(s, n.server, localRoots);
      }),
    ),

    ...(['excludePath', 'includePath'] as const).map((cmd) =>
      vscode.commands.registerCommand(
        `iremote.remote.${cmd}`,
        guarded(cmd === 'excludePath' ? 'Exclude path' : 'Include path', async (node?: RemoteNode, nodes?: RemoteNode[]) => {
          const items = selection(node, nodes).filter((n): n is EntryNode => n.kind === 'entry');
          for (const n of items) await config.setRemoteExcluded(n.server, n.path, cmd === 'includePath');
          new Set(items.map((i) => parentOf(i))).forEach((p) => tree.refresh(p));
        }),
      ),
    ),

    vscode.commands.registerCommand('iremote.remote.copy', (node?: RemoteNode, nodes?: RemoteNode[]) =>
      setClipboard({ op: 'copy', items: selection(node, nodes).filter((n): n is EntryNode => n.kind === 'entry') }),
    ),
    vscode.commands.registerCommand('iremote.remote.cut', (node?: RemoteNode, nodes?: RemoteNode[]) =>
      setClipboard({ op: 'cut', items: selection(node, nodes).filter((n): n is EntryNode => n.kind === 'entry') }),
    ),
    vscode.commands.registerCommand(
      'iremote.remote.paste',
      guarded('Paste', async (node?: RemoteNode) => {
        const [n] = selection(node);
        if (!n) return;
        const dir = n.kind === 'server' ? nodePath(n) : isDirStat(n.stat) ? n.path : posix.dirname(n.path);
        const text = await vscode.env.clipboard.readText();
        if (clipboard?.op === 'local' && clipboard.stamp !== text) setClipboard(undefined);
        if (clipboard?.op === 'local') return uploadInto(n.server, dir, clipboard.files);
        if (clipboard?.items.length) {
          const { op, items } = clipboard;
          if (op === 'cut') setClipboard(undefined); // A cut is pasted once.
          return pasteInto(n.server, dir, op, items);
        }
        // Nothing copied here: local paths on the system clipboard are uploaded.
        const files = await localPathsIn(text);
        if (files.length) await uploadInto(n.server, dir, files);
      }),
    ),
    // ⌘C in the Explorer: the normal Explorer copy, and the selection is remembered so ⌘V in the Remote Host uploads
    // it. VS Code keeps Explorer copies in a private clipboard format, so the paths are read through "Copy Path".
    vscode.commands.registerCommand('iremote.explorer.copy', async () => {
      let files: vscode.Uri[];
      try {
        await vscode.commands.executeCommand('copyFilePath');
        files = await localPathsIn(await vscode.env.clipboard.readText());
      } finally {
        await vscode.commands.executeCommand('filesExplorer.copy');
      }
      if (files.length) setClipboard({ op: 'local', files, stamp: await vscode.env.clipboard.readText() });
    }),
    vscode.commands.registerCommand(
      'iremote.remote.duplicate',
      guarded('Duplicate', async (node?: RemoteNode, nodes?: RemoteNode[]) => {
        const items = selection(node, nodes).filter((n): n is EntryNode => n.kind === 'entry');
        const byDir = new Map<string, EntryNode[]>();
        for (const i of items) byDir.set(posix.dirname(i.path), [...(byDir.get(posix.dirname(i.path)) ?? []), i]);
        for (const [dir, list] of byDir) await pasteInto(list[0].server, dir, 'copy', list);
      }),
    ),

    vscode.commands.registerCommand('iremote.remote.copyPath', async (node?: RemoteNode, nodes?: RemoteNode[]) => {
      const items = selection(node, nodes);
      if (items.length) await vscode.env.clipboard.writeText(items.map(nodePath).join('\n'));
    }),

    // Copy Paths ▸ Path from Server Root / File Name / Local Path (PhpStorm's Copy Paths submenu).
    vscode.commands.registerCommand('iremote.remote.copyRelativePath', async (node?: RemoteNode, nodes?: RemoteNode[]) => {
      const items = selection(node, nodes);
      const rel = (n: PathNode) => posix.relative(posix.normalize(n.server.rootPath || '/'), nodePath(n)) || '.';
      if (items.length) await vscode.env.clipboard.writeText(items.map(rel).join('\n'));
    }),
    vscode.commands.registerCommand('iremote.remote.copyName', async (node?: RemoteNode, nodes?: RemoteNode[]) => {
      const items = selection(node, nodes);
      if (items.length) await vscode.env.clipboard.writeText(items.map((n) => remoteBasename(nodePath(n))).join('\n'));
    }),
    vscode.commands.registerCommand('iremote.remote.copyLocalPath', async (node?: RemoteNode, nodes?: RemoteNode[]) => {
      const locals = selection(node, nodes)
        .map((n) => config.target(n.server).mapper.toLocal(nodePath(n)))
        .filter((p): p is string => !!p);
      if (locals.length) await vscode.env.clipboard.writeText(locals.join('\n'));
    }),

    vscode.commands.registerCommand('iremote.remote.copyWebUrl', async (node?: RemoteNode) => {
      const [n] = selection(node);
      const url = n && config.target(n.server).mapper.webUrlForRemote(nodePath(n));
      if (url) await vscode.env.clipboard.writeText(url);
    }),

    vscode.commands.registerCommand('iremote.remote.openInBrowser', async (node?: RemoteNode) => {
      const [n] = selection(node);
      const url = n && config.target(n.server).mapper.webUrlForRemote(nodePath(n));
      if (url) await vscode.env.openExternal(vscode.Uri.parse(url));
    }),

    // New ▸ File / Directory in the Remote Host context menu (short titles, same actions).
    vscode.commands.registerCommand('iremote.remote.newFile.menu', (...args: unknown[]) => vscode.commands.executeCommand('iremote.remote.newFile', ...args)),
    vscode.commands.registerCommand('iremote.remote.newFolder.menu', (...args: unknown[]) => vscode.commands.executeCommand('iremote.remote.newFolder', ...args)),

    PermissionsPanel.register(s.context),
    vscode.commands.registerCommand(
      'iremote.remote.chmod',
      guarded('Change permissions', async (node?: RemoteNode, nodes?: RemoteNode[]) => {
        const items = selection(node, nodes).filter((n): n is EntryNode => n.kind === 'entry');
        if (items.length === 0) return;
        const first = items[0];
        const title =
          items.length === 1 ? `${isDirStat(first.stat) ? 'Folder' : 'File'} '${posix.basename(first.path)}' Permissions` : `Permissions of ${items.length} Items`;
        const choice = await PermissionsPanel.ask(s.context, { title, mode: first.stat.mode, hasDirs: items.some((i) => isDirStat(i.stat)) });
        if (!choice) return;
        const { mode, recursive } = choice;
        for (const item of items) {
          const target = config.target(item.server);
          await deployer.chmod(target, item.path, mode);
          if (recursive && isDirStat(item.stat)) {
            const { files, dirs } = await deployer.withClient(target, (c) => deployer.collectRemote(c, target, item.path));
            await Promise.all([...dirs.filter((d) => d !== item.path), ...files.map((f) => f.path)].map((p) => deployer.chmod(target, p, mode)));
          }
        }
        new Set(items.map((i) => parentOf(i))).forEach((p) => tree.refresh(p));
      }),
    ),

    vscode.commands.registerCommand('iremote.remote.revealLocal', async (node?: RemoteNode) => {
      const [n] = selection(node);
      if (!n) return;
      const local = config.target(n.server).mapper.toLocal(nodePath(n));
      if (local) await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(local));
    }),

    vscode.commands.registerCommand(
      'iremote.remote.mountWorkspace',
      guarded('Add workspace folder', async (node?: RemoteNode) => {
        const [n] = selection(node);
        if (!n) return;
        const path = nodePath(n);
        const uri = remoteUri(n.server.id, path);
        const count = vscode.workspace.workspaceFolders?.length ?? 0;
        if (vscode.workspace.workspaceFolders?.some((f) => f.uri.toString() === uri.toString())) return;
        vscode.workspace.updateWorkspaceFolders(count, 0, { uri, name: `${n.server.name}: ${path}` });
      }),
    ),
  ];
};

