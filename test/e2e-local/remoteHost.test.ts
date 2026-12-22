import * as assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { TestApi } from '../../src/extension';
import type { RemoteNode } from '../../src/views/RemoteHostTree';

const serverRoot = process.env.IREMOTE_E2E_LOCAL_ROOT ?? '';
const posixPerms = process.platform !== 'win32';

/** Polls until the predicate holds (tree refreshes and dialogs open asynchronously). */
const eventually = async <T>(fn: () => T | Promise<T>, ok: (v: T) => boolean, timeoutMs = 10_000): Promise<T> => {
  const start = Date.now();
  let last: T | undefined;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (ok(last)) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Condition not met in ${timeoutMs} ms (last: ${JSON.stringify(last)})`);
};

describe('Remote Host (local server)', () => {
  let api: TestApi;

  const entries = async (): Promise<RemoteNode[]> => {
    const [server] = await api.remoteHost.getChildren();
    assert.ok(server, 'the Remote Host shows the server');
    return api.remoteHost.getChildren(server);
  };
  const entry = async (name: string): Promise<RemoteNode> => {
    const found = (await entries()).find((n) => n.kind === 'entry' && n.path.endsWith(`/${name}`));
    assert.ok(found, `${name} is listed`);
    return found;
  };
  /** The columns the Remote Host shows for an entry, as far as they are enabled in the view options. */
  const columns = async (name: string) => {
    const node = await entry(name);
    assert.ok(node.kind === 'entry');
    const row = api.remoteHost.rowFor(node);
    const on = api.remoteHost.detailOptions();
    return [on.size ? row.size : '', on.date ? row.date : '', on.permissions ? row.permissions : ''].filter(Boolean).join('  ') || undefined;
  };

  before(async () => {
    const ext = vscode.extensions.getExtension<TestApi | undefined>('itemcoder.iremote');
    assert.ok(ext, 'extension is installed');
    const exported = await ext.activate();
    assert.ok(exported, 'the test API is exported in test mode');
    api = exported;
  });

  it('shows no columns until a view option is enabled', async () => {
    assert.equal(await columns('two-kb.txt'), undefined);
    assert.equal(await columns('dir'), undefined);
  });

  it('Show Size / Show Date / Show Permissions toggle the columns', async () => {
    await vscode.commands.executeCommand('iremote.remote.toggleShowSize');
    assert.equal(await columns('two-kb.txt'), '2.0 KB');
    assert.equal(await columns('dir'), undefined, 'no size for folders');

    await vscode.commands.executeCommand('iremote.remote.toggleShowDate');
    const file = await entry('two-kb.txt');
    assert.ok(file.kind === 'entry');
    // On failure, show what the view would draw: the options and the row's raw date.
    const why = () => JSON.stringify({ options: api.remoteHost.detailOptions(), row: api.remoteHost.rowFor(file as Extract<RemoteNode, { kind: 'entry' }>) });
    assert.match(String(await columns('two-kb.txt')), /^2\.0 KB {2}\d{4}-\d\d-\d\d \d\d:\d\d$/, why());

    await vscode.commands.executeCommand('iremote.remote.toggleShowPermissions');
    if (posixPerms) {
      assert.match(String(await columns('two-kb.txt')), /^2\.0 KB {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}-rw-r-----$/);
      assert.match(String(await columns('dir')), /^\d{4}-\d\d-\d\d \d\d:\d\d {2}drwxr-x---$/);
    }

    // The "✓ Show …" twins shown while an option is on turn it off again.
    await vscode.commands.executeCommand('iremote.remote.toggleShowSize.on');
    await vscode.commands.executeCommand('iremote.remote.toggleShowDate.on');
    await vscode.commands.executeCommand('iremote.remote.toggleShowPermissions.on');
    assert.equal(await columns('two-kb.txt'), undefined);
  });

  it('Change Permissions… opens the permissions dialog and changes nothing when it is closed', async () => {
    const node = await entry('two-kb.txt');
    const done = vscode.commands.executeCommand('iremote.remote.chmod', node);
    const isDialog = (t: vscode.Tab) =>
      (t.input instanceof vscode.TabInputCustom && t.input.viewType === 'iremote.permissions') ||
      (t.input instanceof vscode.TabInputWebview && t.input.viewType.includes('iremote.permissions'));
    // The tab can show a placeholder label for a moment before the panel's title is applied.
    const tab = await eventually(
      () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find(isDialog),
      (t) => t?.label === "File 'two-kb.txt' Permissions",
    );
    await vscode.window.tabGroups.close(tab!);
    await done;
    if (posixPerms) assert.equal(statSync(`${serverRoot}/two-kb.txt`).mode & 0o777, 0o640);
  });

  describe('paste from the Explorer', () => {
    const workspaceRoot = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
    const server = async () => (await api.remoteHost.getChildren())[0];

    /**
     * Selects a path in the Explorer and focuses it, as a click there would. A file created just before may not be in
     * the Explorer yet (its file watcher is asynchronous): retry until "Copy Path" reports that path as selected.
     */
    const selectInExplorer = async (path: string) => {
      await eventually(async () => {
        await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(path));
        await vscode.commands.executeCommand('workbench.files.action.focusFilesExplorer');
        await vscode.commands.executeCommand('copyFilePath');
        return vscode.env.clipboard.readText();
      }, (text) => (process.platform === 'win32' ? text.toLowerCase() === path.toLowerCase() : text === path));
    };

    it('⌘C on an Explorer folder, ⌘V on the server uploads it with its contents', async () => {
      const folder = join(workspaceRoot(), 'explorer-copy');
      mkdirSync(join(folder, 'sub'), { recursive: true });
      writeFileSync(join(folder, 'sub', 'a.txt'), 'from the explorer');

      await selectInExplorer(folder);
      await vscode.commands.executeCommand('iremote.explorer.copy');
      await vscode.commands.executeCommand('iremote.remote.paste', await server());

      const uploaded = join(serverRoot, 'explorer-copy', 'sub', 'a.txt');
      await eventually(() => existsSync(uploaded), Boolean);
      assert.equal(readFileSync(uploaded, 'utf8'), 'from the explorer');
    });

    it('an Explorer copy is forgotten once something else is copied', async () => {
      const file = join(workspaceRoot(), 'stale.txt');
      writeFileSync(file, 'stale');
      await selectInExplorer(file);
      await vscode.commands.executeCommand('iremote.explorer.copy');
      await vscode.env.clipboard.writeText('some other text');
      await vscode.commands.executeCommand('iremote.remote.paste', await server());
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(existsSync(join(serverRoot, 'stale.txt')), false);
    });

    it('local paths on the clipboard are uploaded into the folder pasted on', async () => {
      const file = join(workspaceRoot(), 'by-path.txt');
      writeFileSync(file, 'by path');
      await vscode.env.clipboard.writeText(file);
      await vscode.commands.executeCommand('iremote.remote.paste', await entry('dir'));

      const uploaded = join(serverRoot, 'dir', 'by-path.txt');
      await eventually(() => existsSync(uploaded), Boolean);
      assert.equal(readFileSync(uploaded, 'utf8'), 'by path');
    });
  });
});

describe('Upload tasks (local server)', () => {
  const workspaceRoot = () => vscode.workspace.workspaceFolders![0].uri.fsPath;

  /** Runs a task and resolves with its exit code. */
  const runTask = (task: vscode.Task): Promise<number | undefined> =>
    new Promise((resolve, reject) => {
      const sub = vscode.tasks.onDidEndTaskProcess((e) => {
        if (e.execution.task.name !== task.name) return;
        sub.dispose();
        resolve(e.exitCode);
      });
      vscode.tasks.executeTask(task).then(undefined, reject);
    });

  it('"Upload project to <server>" uploads the mapped files and exits 0', async () => {
    const config = join(workspaceRoot(), '.vscode', 'iremote.json');
    const before = readFileSync(config, 'utf8');
    const cfg = JSON.parse(before);
    cfg.servers[0].mappings = [{ local: 'task-src', remote: '/task-dst', web: '/' }];
    mkdirSync(join(workspaceRoot(), 'task-src', 'sub'), { recursive: true });
    writeFileSync(join(workspaceRoot(), 'task-src', 'sub', 'a.txt'), 'from a task');
    writeFileSync(config, JSON.stringify(cfg));
    try {
      const tasks = await vscode.tasks.fetchTasks({ type: 'iremote' });
      const names = tasks.map((t) => t.name);
      assert.ok(names.includes('Upload changed files (git) to E2E Local'), names.join(', '));
      const upload = tasks.find((t) => t.name === 'Upload project to E2E Local');
      assert.ok(upload, names.join(', '));
      const uploaded = join(serverRoot, 'task-dst', 'sub', 'a.txt');
      // The extension reloads the changed configuration asynchronously: run again until the mapping applies.
      await eventually(async () => (await runTask(upload)) === 0 && existsSync(uploaded), Boolean, 15_000);
      assert.equal(readFileSync(uploaded, 'utf8'), 'from a task');
    } finally {
      writeFileSync(config, before);
    }
  });
});
