/**
 * UI tests: the webviews (Remote Host, Deployment settings, Change Permissions) driven through a real VS Code with
 * Playwright, against a local-folder server. Extension tests cannot reach a webview's DOM; these catch what they
 * miss: clicks and key presses that must survive re-renders, focus handling, and keybindings from inside webviews.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { _electron, type ElectronApplication, type Frame, type Page } from 'playwright-core';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';

const repo = resolve(__dirname, '..', '..');
const isMac = process.platform === 'darwin';
const mod = isMac ? 'Meta' : 'Control';

const base = mkdtempSync(join(tmpdir(), 'iremote-ui-'));
const workspace = join(base, 'project');
const serverRoot = join(base, 'server').split('\\').join('/');
const mirrorRoot = join(base, 'mirror').split('\\').join('/');
const userData = join(base, 'user-data');
/** A minimal file icon theme (SVG icons), loaded as a second development extension. */
const iconThemeExt = join(base, 'test-icon-theme');

const write = (path: string, data = 'x') => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, data);
};

/** Polls until `fn` returns a truthy value (webviews render asynchronously). */
const eventually = async <T>(fn: () => Promise<T> | T, what: string, timeoutMs = 15_000): Promise<T> => {
  const start = Date.now();
  let last: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out: ${what}${last ? ` (${String(last)})` : ''}`);
};

describe('webviews in VS Code', { timeout: 240_000 }, () => {
  let app: ElectronApplication;
  let win: Page;

  const frameWith = (selector: string): Promise<Frame> =>
    eventually(
      async () => {
        for (const f of win.frames()) if (await f.$(selector).catch(() => null)) return f;
        return undefined;
      },
      `a webview with ${selector}`,
      30_000,
    ) as Promise<Frame>;

  /**
   * Views and actions are opened through their real controls: command palette fuzzy matching can pick another
   * command first (on a fresh profile in CI it did).
   */
  const clickAction = (label: string) => win.locator(`a.action-label[aria-label^="${label}"]`).filter({ visible: true }).first().click();
  const openRemoteHost = async () => {
    // The activity bar toggles: clicking the icon of the open container would close the side bar.
    const item = win.locator('.activitybar .action-item:has(a.action-label[aria-label^="Remote Host"])').first();
    if (!String(await item.getAttribute('class')).includes('checked')) await item.locator('a').click();
    return frameWith('#app .toolbar');
  };
  /** An item of the Remote Host title bar's "…" menu. */
  const viewMenu = async (item: string) => {
    await win.locator('.part.sidebar a.action-label[aria-label$="More Actions..."]').filter({ visible: true }).first().click();
    await win.locator('.monaco-menu .action-label', { hasText: item }).filter({ visible: true }).first().click();
  };

  /** UI_SHOTS=<dir> saves screenshots of the new UI for review. */
  const shot = async (name: string) => {
    if (process.env.UI_SHOTS) await win.screenshot({ path: join(process.env.UI_SHOTS, `${name}.png`) });
  };
  /**
   * Like shot, with the window at desktop width. Tiling window managers hold the window at its tile size; simple
   * fullscreen (macOS) and maximize are left alone.
   */
  const wideShot = async (name: string) => {
    if (!process.env.UI_SHOTS) return;
    const wide = (on: boolean) =>
      app.evaluate(({ BrowserWindow }, on) => {
        const w = BrowserWindow.getAllWindows()[0];
        if (process.platform === 'darwin') w.setSimpleFullScreen(on);
        else if (on) w.maximize();
        else w.unmaximize();
      }, on);
    type Win = { innerWidth: number; innerHeight: number };
    const width = () => win.evaluate(() => (globalThis as unknown as Win).innerWidth);
    const before = await width();
    await wide(true);
    await eventually(async () => (await width()) >= 1200, 'the window is wide');
    await win.waitForTimeout(500);
    await shot(name);
    await wide(false);
    await eventually(async () => (await width()) <= before, 'the window is back').catch(async (e) => {
      const now = await win.evaluate(() => [(globalThis as unknown as Win).innerWidth, (globalThis as unknown as Win).innerHeight]);
      const bounds = await app.evaluate(({ BrowserWindow }) => [BrowserWindow.getAllWindows()[0].getBounds(), BrowserWindow.getAllWindows()[0].isSimpleFullScreen()]);
      throw new Error(`${e.message}: ${before} → ${JSON.stringify(now)} ${JSON.stringify(bounds)}`);
    });
    // Webviews lay out again after the window; clicks right away can land on the old positions.
    await win.waitForTimeout(800);
  };
  const clipboard = () => app.evaluate(({ clipboard: c }) => c.readText());
  /** Clicks an editor title action of the active editor (its icon, or the "…" overflow menu). */
  const editorAction = async (label: string) => {
    const inline = win.locator(`.editor-group-container.active .editor-actions a.action-label[aria-label^="${label}"]`).filter({ visible: true });
    if (await inline.count()) return inline.first().click();
    await win.locator('.editor-group-container.active .editor-actions a.action-label[aria-label="More Actions..."]').click();
    await win.locator('.monaco-menu .action-label', { hasText: label }).filter({ visible: true }).first().click();
  };
  const typeInEditor = async (text: string) => {
    await win.locator('.editor-group-container.active .monaco-editor .view-lines').first().click();
    await win.keyboard.press(`${mod}+End`);
    await win.keyboard.type(text);
  };

  /** Answers a VS Code dialog (rendered in the DOM: window.dialogStyle = custom) with the given button. */
  const answerDialog = async (button: string) => {
    const box = win.locator('.monaco-dialog-box');
    await box.waitFor({ timeout: 10_000 });
    await box.locator('.dialog-buttons a.monaco-button', { hasText: button }).first().click();
  };

  before(async () => {
    write(join(serverRoot, 'site', 'index.php'), '<?php');
    write(join(serverRoot, 'site', 'robots.txt'), 'User-agent: *');
    write(join(serverRoot, 'site', 'about.php'), '<?php // about');
    mkdirSync(join(serverRoot, 'site', 'assets'), { recursive: true });
    mkdirSync(mirrorRoot, { recursive: true });
    if (process.platform !== 'win32') symlinkSync('assets', join(serverRoot, 'site', 'current'));
    write(join(workspace, 'hello.php'), '<?php echo 1;');
    write(join(workspace, 'notes.txt'), 'notes');
    write(join(workspace, 'confirm.txt'), 'confirm me');
    write(join(workspace, 'merge.php'), 'line 1\nline 2\nline 3\n');
    write(join(workspace, 'auto.txt'), 'v1');
    write(join(workspace, '.vscode', 'iremote.json'), JSON.stringify({
      version: 1,
      defaultServer: 'local',
      options: { keepMergeBase: true },
      servers: [
        { id: 'local', name: 'UI Local', type: 'local', host: '', rootPath: serverRoot, mappings: [{ local: '', remote: '/site', web: '/' }] },
        { id: 'mirror', name: 'Mirror', type: 'local', host: '', rootPath: mirrorRoot, mappings: [{ local: '', remote: '/', web: '/' }] },
      ],
    }));
    const svg = (color: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="${color}"/></svg>`;
    write(join(iconThemeExt, 'icons', 'php.svg'), svg('#8892bf'));
    write(join(iconThemeExt, 'icons', 'file.svg'), svg('#999999'));
    write(join(iconThemeExt, 'icons', 'folder.svg'), svg('#e8a33d'));
    write(join(iconThemeExt, 'icons', 'folder-assets.svg'), svg('#3d8fe8'));
    write(join(iconThemeExt, 'theme.json'), JSON.stringify({
      iconDefinitions: { php: { iconPath: './icons/php.svg' }, file: { iconPath: './icons/file.svg' }, folder: { iconPath: './icons/folder.svg' }, assets: { iconPath: './icons/folder-assets.svg' } },
      file: 'file', folder: 'folder', folderExpanded: 'folder', fileExtensions: { php: 'php' }, folderNames: { assets: 'assets' },
    }));
    write(join(iconThemeExt, 'package.json'), JSON.stringify({
      name: 'ui-test-icons', publisher: 'iremote-test', version: '0.0.1', engines: { vscode: '^1.90.0' },
      contributes: { iconThemes: [{ id: 'iremote-ui-test-icons', label: 'UI Test Icons', path: './theme.json' }] },
    }));
    write(join(userData, 'User', 'settings.json'), JSON.stringify({
      'workbench.iconTheme': 'iremote-ui-test-icons',
      'window.dialogStyle': 'custom',
      'iremote.log.level': 'details',
      'iremote.settings.openIn': 'editor',
      'workbench.startupEditor': 'none',
      'security.workspace.trust.enabled': false,
      'git.enabled': true,
      'git.enableSmartCommit': true,
      'git.suggestSmartCommit': false,
      'git.autofetch': false,
      'git.openRepositoryInParentFolders': 'never',
      'chat.disableAIFeatures': true,
      'workbench.secondarySideBar.defaultVisibility': 'hidden',
      'workbench.view.alwaysShowHeaderActions': true,
      // Menus drawn by VS Code (not native macOS menus), so the tests can click them.
      'window.menuStyle': 'custom',
    }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.email', 'ui@example.com');
    git('config', 'user.name', 'UI Test');
    git('config', 'commit.gpgsign', 'false');
    git('add', '-A');
    git('commit', '-qm', 'initial');
    const executablePath = await downloadAndUnzipVSCode('stable');
    app = await _electron.launch({
      executablePath,
      args: [
        `--extensionDevelopmentPath=${repo}`,
        `--extensionDevelopmentPath=${iconThemeExt}`,
        `--user-data-dir=${userData}`,
        `--extensions-dir=${join(base, 'extensions')}`,
        '--skip-welcome',
        '--skip-release-notes',
        '--disable-workspace-trust',
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu-sandbox'] : []),
        workspace,
      ],
    });
    win = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1400, 900));
    await win.waitForSelector('.monaco-workbench', { timeout: 60_000 });
  });

  after(async () => {
    await app?.close();
  });

  describe('Remote Host', () => {
    let rh: Frame;
    const row = (name: string) => rh.locator(`.row[data-path="${serverRoot}/site/${name}"]`);

    before(async () => {
      rh = await openRemoteHost();
      const site = rh.locator(`.row[data-path="${serverRoot}/site"]`);
      await site.waitFor();
      if ((await site.getAttribute('aria-expanded')) !== 'true') await site.locator('.twist').click();
      await row('index.php').waitFor();
    });

    it('shows no details card on hover until "Show Details on Hover" is on', async () => {
      await row('about.php').hover();
      await win.waitForTimeout(1300);
      assert.equal(await rh.locator('.tip').count(), 0, 'no card by default');
      await viewMenu('Show Details on Hover');
      // The option reaches the view asynchronously: hover again until the card shows.
      await eventually(async () => {
        await row('about.php').hover();
        await row('index.php').hover();
        await win.waitForTimeout(1000);
        return (await rh.locator('.tip', { hasText: 'index.php' }).count()) > 0;
      }, 'the details card on hover');
      await viewMenu('✓ Show Details on Hover');
      await win.waitForTimeout(300);
    });

    it('rows use the active file icon theme (by extension and folder name), built-in icons otherwise', async () => {
      const src = (name: string) => row(name).locator('.ico img').getAttribute('src');
      await eventually(async () => (await src('index.php'))?.includes(Buffer.from('#8892bf').toString('base64').slice(0, 6)) || (await src('index.php'))?.startsWith('data:image/svg+xml'), 'theme icon for .php');
      assert.equal(Buffer.from(String(await src('index.php')).split(',')[1], 'base64').toString().includes('#8892bf'), true, 'the php icon');
      assert.equal(Buffer.from(String(await src('robots.txt')).split(',')[1], 'base64').toString().includes('#999999'), true, 'the default file icon');
      assert.equal(Buffer.from(String(await src('assets')).split(',')[1], 'base64').toString().includes('#3d8fe8'), true, 'the folder-name icon');
      // Arrows: VS Code's codicon without a product icon theme; rows show the hand cursor.
      assert.equal(await row('assets').locator('.twist .codicon-chevron-down').count(), 1, 'the codicon arrow');
      // Runs in the page (the test's own typings have no DOM).
      const cursor = await row('index.php').evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { cursor: string } }).getComputedStyle(el).cursor);
      assert.equal(cursor, 'pointer');
      await shot('theme-icons');
    });

    it('F2 renames inline and refuses a name that exists', async () => {
      await row('robots.txt').click();
      await win.keyboard.press('F2');
      const input = rh.locator('.inline-edit');
      await input.waitFor();
      await input.fill('index.php');
      await win.keyboard.press('Enter');
      await rh.locator('.edit-error', { hasText: 'already exists' }).waitFor();
      await rh.locator('.inline-edit').fill('robots-renamed.txt');
      await win.keyboard.press('Enter');
      await eventually(() => existsSync(join(serverRoot, 'site', 'robots-renamed.txt')), 'the file is renamed on disk');
      await row('robots-renamed.txt').waitFor();
    });

    it('New ▸ Directory from the context menu (keyboard) creates the folder inline', async () => {
      await rh.locator(`.row[data-path="${serverRoot}/site"]`).click({ button: 'right' });
      await rh.locator('.menu .mi', { hasText: 'New' }).first().waitFor();
      await win.keyboard.press('ArrowRight');
      await win.keyboard.press('ArrowDown');
      await win.keyboard.press('Enter');
      await rh.locator('.inline-edit').waitFor();
      await win.keyboard.type('created-dir');
      await win.keyboard.press('Enter');
      await eventually(() => existsSync(join(serverRoot, 'site', 'created-dir')), 'the folder exists on disk');
      await row('created-dir').waitFor();
    });

    it('Highlight Mappings tints mapping roots; Highlight Symlinks shows link targets', async () => {
      const site = rh.locator(`.row[data-path="${serverRoot}/site"]`);
      assert.match(String(await site.getAttribute('class')), /maproot/, 'on by default');
      await shot('highlights');
      assert.equal(await site.locator('.maptag').textContent(), 'project');
      if (process.platform !== 'win32') {
        assert.match(String(await row('current').getAttribute('class')), /symlink/);
        assert.equal(await row('current').locator('.linkto').textContent(), '→ assets');
        await viewMenu('✓ Highlight Symlinks');
        await eventually(async () => !/symlink/.test(String(await row('current').getAttribute('class'))), 'symlink highlight off');
        assert.equal(await row('current').locator('.linkto').count(), 0);
        await viewMenu('Highlight Symlinks');
        await row('current').locator('.linkto').waitFor();
      }
      await viewMenu('✓ Highlight Mappings');
      await eventually(async () => !/maproot/.test(String(await site.getAttribute('class'))), 'mapping highlight off');
      await viewMenu('Highlight Mappings');
      await site.locator('.maptag').waitFor();
    });

    it('Copy Paths ▸ Path from Server Root and Local Path', async () => {
      for (const [item, expected] of [
        ['Path from Server Root', 'site/index.php'],
        ['Local Path', join(workspace, 'index.php')],
      ]) {
        await row('index.php').click({ button: 'right' });
        await rh.locator('.menu .mi', { hasText: 'Copy Paths' }).hover();
        await shot('copy-paths');
        await rh.locator('.menu[data-level="1"] .mi', { hasText: item }).click();
        await eventually(async () => (await clipboard()) === expected, `${item} copied (${await clipboard()})`);
      }
    });

    it('double-click opens a file in the editor', async () => {
      await row('about.php').dblclick();
      await win.locator('.tab.active', { hasText: 'about.php' }).waitFor();
    });

    it('a remote editor: ⇧⌥Q uploads, Compare / Revert with Last Uploaded Version', async () => {
      const onDisk = () => readFileSync(join(serverRoot, 'site', 'about.php'), 'utf8');
      await typeInEditor(' edited');
      await win.locator('.statusbar-item', { hasText: 'Not uploaded to UI Local' }).waitFor();
      await shot('remote-editor');
      await win.keyboard.press('Shift+Alt+Q');
      await eventually(() => onDisk() === '<?php // about edited', `uploaded (${onDisk()})`);
      await win.locator('.statusbar-item', { hasText: 'Not uploaded' }).waitFor({ state: 'hidden' });

      await typeInEditor(' twice');
      await editorAction('Compare with Last Uploaded Version');
      await win.locator('.tab.active', { hasText: 'last uploaded' }).waitFor();
      await shot('compare-last-uploaded');
      await win.keyboard.press(`${mod}+W`);
      await win.locator('.tab.active', { hasText: 'about.php' }).waitFor();

      await editorAction('Revert to Last Uploaded Version');
      await answerDialog('Revert');
      await eventually(async () => (await win.locator('.editor-group-container.active .view-lines').first().textContent())?.includes('edited twice') === false, 'editor reverted');
      await editorAction('Upload Current Remote File');
      await eventually(() => onDisk() === '<?php // about edited', 'the reverted text is on the server');
    });

    it('dragging a file onto a folder moves it', async () => {
      await row('robots-renamed.txt').dragTo(row('assets'));
      await eventually(() => existsSync(join(serverRoot, 'site', 'assets', 'robots-renamed.txt')), 'the file is moved on disk');
    });

    it(`${mod}+C in the tree enables Paste in the menu`, async () => {
      await row('index.php').click();
      await win.waitForTimeout(200);
      await win.keyboard.press(`${mod}+C`);
      await win.waitForTimeout(400);
      await row('assets').click({ button: 'right' });
      const paste = rh.locator('.menu .mi', { hasText: 'Paste' });
      await paste.waitFor();
      assert.equal(await paste.getAttribute('aria-disabled'), null, 'Paste is enabled');
      await win.keyboard.press('Escape');
    });

    it('Delete asks for confirmation and removes the entry', async () => {
      await row('created-dir').click();
      await win.waitForTimeout(200);
      await win.keyboard.press(isMac ? 'Meta+Backspace' : 'Delete');
      await answerDialog('Delete');
      await eventually(() => !existsSync(join(serverRoot, 'site', 'created-dir')), 'the folder is deleted');
    });

    it('Change Permissions applies the mode', { skip: process.platform === 'win32' && 'no POSIX modes' }, async () => {
      chmodSync(join(serverRoot, 'site', 'index.php'), 0o644);
      await row('index.php').click({ button: 'right' });
      await rh.locator('.menu .mi', { hasText: 'Change Permissions' }).click();
      const dialog = await frameWith('#app .dialog .grid');
      await dialog.locator('.cell[aria-label="Group write"]').click();
      assert.match(String(await dialog.locator('.symbolic').textContent()), /rw-rw-r--/);
      await dialog.locator('.actions .button.primary').click();
      await eventually(() => (statSync(join(serverRoot, 'site', 'index.php')).mode & 0o777) === 0o664, 'mode 664 on disk');
    });
  });

  describe('Deployment actions', () => {
    const openFile = async (name: string) => {
      await win.keyboard.press(`${mod}+P`);
      await win.keyboard.type(name);
      await win.locator('.quick-input-list .monaco-list-row', { hasText: name }).first().waitFor();
      await win.keyboard.press('Enter');
      await win.locator('.tab.active', { hasText: name }).waitFor();
    };

    it('the Deployment quick list runs a numbered item: Upload All Open Files', async () => {
      await openFile('hello.php');
      await openFile('notes.txt');
      await typeInEditor(' unsaved');
      await win.keyboard.press(isMac ? 'Meta+Alt+Shift+D' : 'Control+Alt+Shift+D');
      const list = win.locator('.quick-input-widget');
      await list.locator('.monaco-list-row', { hasText: 'Upload All Open Files' }).waitFor();
      await shot('quick-list');
      const label = String(await list.locator('.monaco-list-row', { hasText: 'Upload All Open Files' }).textContent());
      await win.keyboard.type(label.trim()[0]);
      const remote = (name: string) => join(serverRoot, 'site', name);
      await eventually(() => existsSync(remote('hello.php')) && existsSync(remote('notes.txt')), 'both open files are uploaded');
      assert.equal(readFileSync(remote('notes.txt'), 'utf8'), 'notes unsaved', 'the unsaved editor was saved first');
    });

    it('Merge and Upload: a three-way merge with the newer server copy, then the result is uploaded', async () => {
      const quickUpload = async () => {
        await win.keyboard.press(isMac ? 'Meta+Alt+Shift+D' : 'Control+Alt+Shift+D');
        await win.locator('.quick-input-widget .monaco-list-row', { hasText: 'Upload to Default Server' }).waitFor();
        await win.keyboard.type('1');
      };
      const onServer = join(serverRoot, 'site', 'merge.php');
      // The base copy is written after the upload is recorded: changing the server copy before that would race it.
      const baseCopies = () => {
        const root = join(userData, 'User', 'workspaceStorage');
        return readdirSync(root).flatMap((d) => {
          const dir = join(root, d, 'itemcoder.iremote', 'merge-base');
          return existsSync(dir) ? readdirSync(dir).filter((f) => !f.endsWith('.tmp')) : [];
        }).length;
      };
      const before = baseCopies();
      await openFile('merge.php');
      await quickUpload();
      await eventually(() => existsSync(onServer) && baseCopies() > before, 'first upload (keeps the base copy)');
      writeFileSync(onServer, 'line 1 (server)\nline 2\nline 3\n');
      writeFileSync(join(workspace, 'merge.php'), 'line 1\nline 2\nline 3 (local)\n');
      await win.waitForTimeout(500);
      await quickUpload();
      await answerDialog('Merge and Upload…');
      await win.locator('.merge-editor').first().waitFor({ timeout: 20_000 });
      await win.waitForTimeout(1500);
      assert.match(String(await win.locator('.merge-editor').first().textContent()), /0 Conflicts Remaining/);
      await shot('merge-editor');
      await win.locator('.notification-toast .monaco-button', { hasText: 'Save and Upload' }).first().click();
      await eventually(() => readFileSync(onServer, 'utf8') === 'line 1 (server)\nline 2\nline 3 (local)\n', `merged result uploaded (${readFileSync(onServer, 'utf8')})`, 20_000);
      assert.equal(readFileSync(join(workspace, 'merge.php'), 'utf8'), 'line 1 (server)\nline 2\nline 3 (local)\n');
    });
  });

  describe('Automatic Upload', () => {
    const projectConfig = () => JSON.parse(readFileSync(join(workspace, '.vscode', 'iremote.json'), 'utf8'));

    it('one click in the Remote Host … menu turns it on (Always); saving then uploads; the ✓ entry turns it off', async () => {
      await openRemoteHost();
      await viewMenu('Automatic Upload');
      await eventually(() => projectConfig().options?.autoUpload === 'always', 'autoUpload: always');
      await win.locator('.statusbar-item .codicon-cloud-upload').first().waitFor();

      await win.keyboard.press(`${mod}+P`);
      await win.keyboard.type('auto.txt');
      await win.locator('.quick-input-list .monaco-list-row', { hasText: 'auto.txt' }).first().waitFor();
      await win.keyboard.press('Enter');
      await win.locator('.tab.active', { hasText: 'auto.txt' }).waitFor();
      await typeInEditor(' saved');
      await win.keyboard.press(`${mod}+S`);
      const remote = join(serverRoot, 'site', 'auto.txt');
      await eventually(() => existsSync(remote) && readFileSync(remote, 'utf8') === 'v1 saved', 'uploaded on save');

      await openRemoteHost();
      await win.locator('.part.sidebar a.action-label[aria-label$="More Actions..."]').filter({ visible: true }).first().click();
      const on = win.locator('.monaco-menu .action-label', { hasText: '✓ Automatic Upload (Always)' }).filter({ visible: true }).first();
      await on.waitFor();
      await shot('auto-upload-menu');
      await on.click();
      await eventually(() => projectConfig().options?.autoUpload === 'never', 'autoUpload: never');
    });

    it('the status bar item opens a menu with the switch', async () => {
      await win.locator('.statusbar-item', { hasText: 'UI Local' }).last().click();
      const pick = win.locator('.quick-input-widget');
      await pick.locator('.monaco-list-row', { hasText: 'Automatic Upload' }).first().waitFor();
      await pick.locator('.monaco-list-row', { hasText: 'Set Default Server' }).first().waitFor();
      await shot('auto-upload-status-menu');
      await win.keyboard.press('Escape');
    });
  });

  describe('Source Control', () => {
    const remote = (name: string) => readFileSync(join(serverRoot, 'site', name), 'utf8');

    before(async () => {
      // Set early: the extension picks the option up when it reloads the file (debounced).
      const file = join(workspace, '.vscode', 'iremote.json');
      const cfg = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...cfg, options: { ...cfg.options, uploadAfterCommit: 'defaultServer' } }));
      // Its activity bar icon is covered by badges (pending changes, progress): open it with its shortcut.
      await win.keyboard.press('Control+Shift+G');
      await win.locator('.scm-view').first().waitFor();
    });

    it('Deployment ▸ Upload to Default Server on a changed file', async () => {
      writeFileSync(join(workspace, 'hello.php'), '<?php echo 2;');
      const changed = win.locator('.scm-view .monaco-list-row', { hasText: 'hello.php' }).first();
      await changed.waitFor({ timeout: 30_000 });
      // On the name: the row's inline actions (shown on hover) have their own context menu.
      await changed.locator('.label-name').first().click({ button: 'right' });
      await win.locator('.monaco-menu .action-label', { hasText: 'Deployment' }).filter({ visible: true }).first().hover();
      await win.keyboard.press('ArrowRight'); // opens the submenu of the hovered item (hover alone has a delay)
      const item = win.locator('.monaco-menu .action-label', { hasText: 'Upload to Default Server' }).filter({ visible: true }).first();
      await item.waitFor();
      await shot('scm-menu');
      // The submenu opened from the keyboard has its first item focused: Enter runs it (clicks are flaky there).
      await win.keyboard.press('Enter');
      await eventually(() => remote('hello.php') === '<?php echo 2;', 'the changed file is uploaded');
    });

    it('upload after commit ("Always")', async () => {
      writeFileSync(join(workspace, 'notes.txt'), 'notes committed');
      await win.locator('.scm-view .monaco-list-row', { hasText: 'notes.txt' }).first().waitFor({ timeout: 30_000 });
      await eventually(async () => (await win.locator('.monaco-menu').filter({ visible: true }).count()) === 0, 'the context menu is closed');
      const input = win.locator('.scm-editor .monaco-editor').first();
      await input.click();
      await win.keyboard.type('ui commit');
      // ⌘Enter commits only from the message box: make sure the message landed there first.
      await eventually(async () => (await input.locator('.view-lines').textContent())?.replace(/\u00a0/g, ' ').includes('ui commit'), 'the commit message is typed');
      await win.keyboard.press(`${mod}+Enter`);
      const log = () => execFileSync('git', ['log', '--oneline', '-3', '--name-only'], { cwd: workspace }).toString();
      await eventually(() => remote('notes.txt') === 'notes committed', `the committed file is uploaded (${remote('notes.txt')}; ${log()})`, 30_000);
    });
  });

  describe('Deployment settings', () => {
    let st: Frame;

    before(async () => {
      await openRemoteHost();
      await clickAction('Deployment Settings');
      st = await frameWith('#app .dialog .server-list');
    });

    it('right-click opens the menu without changing the selected server', async () => {
      await st.locator('.add-server').click();
      await win.keyboard.type('Shared UI');
      await win.keyboard.press('Enter');
      const shared = st.locator('.server', { hasText: 'Shared UI' });
      await shared.waitFor();
      const local = st.locator('.server', { hasText: 'UI Local' });
      await local.click();
      await shared.click({ button: 'right' });
      await st.locator('.popup-menu').waitFor();
      assert.equal(await local.getAttribute('aria-selected'), 'true', 'UI Local stays selected');
      assert.match(String(await shared.getAttribute('class')), /menu-target/);
      await win.keyboard.press('Escape');
    });

    it('a new server is shared with all projects and saved with Apply', async () => {
      await st.locator('.server', { hasText: 'Shared UI' }).click();
      await st.locator('#host').fill('shared.example.com');
      await st.locator('.footer button', { hasText: 'Apply' }).click();
      const file = join(userData, 'User', 'globalStorage', 'itemcoder.iremote', 'servers.json');
      await eventually(() => existsSync(file) && readFileSync(file, 'utf8').includes('shared.example.com'), 'the shared server is saved');
      const project = readFileSync(join(workspace, '.vscode', 'iremote.json'), 'utf8');
      assert.ok(!project.includes('shared.example.com'), 'not stored in the project file');
    });

    it('the Connection tab is one compact form: methods, FTP security, anonymous, Advanced', async () => {
      await st.locator('.server', { hasText: 'Shared UI' }).click();
      await st.locator('.type-tab.on', { hasText: 'SFTP' }).waitFor();
      assert.equal(await st.locator('.frow', { has: st.locator('#port') }).locator('#host').count(), 1, 'host and port on one line');
      const method = (name: string) => {
        const b = st.locator('.seg[aria-label="Authentication method"] button', { hasText: name });
        return eventually(async () => (await b.click(), (await b.getAttribute('aria-checked')) === 'true'), `the ${name} method is chosen`);
      };
      await method('Key pair');
      await st.locator('#key').waitFor();
      await st.locator('#secret-passphrase').waitFor();
      await wideShot('connection-sftp-key');
      await method('Password');
      await st.locator('#secret-password').waitFor();

      await st.locator('.type-tab', { hasText: /^FTP$/ }).click();
      await st.locator('#ftp-security').selectOption('ftps');
      await st.locator('.type-tab.on', { hasText: /^FTP$/ }).waitFor();
      const hostLine = st.locator('.frow', { has: st.locator('#host') });
      await st.locator('#port').fill('abc');
      await st.locator('#host').fill('shared.example.com');
      assert.equal(await hostLine.locator('.field-error').textContent(), 'Port must be 1–65535', 'the port error stays while the host is edited');
      await st.locator('#port').fill('');
      assert.equal(await hostLine.locator('.field-error').textContent(), '');

      const anonymous = st.locator('.frow', { has: st.locator('#username') }).getByLabel('Anonymous');
      await anonymous.check();
      assert.ok(await st.locator('#username').isDisabled(), 'no username for anonymous login');
      assert.equal(await st.locator('#secret-password').count(), 0, 'no password for anonymous login');
      await st.locator('details.advanced > summary').click();
      await st.locator('#keepalive-cmd').waitFor();
      await st.locator('.checks', { hasText: 'Passive mode' }).waitFor();
      await wideShot('connection-ftp');

      await st.locator('.frow', { has: st.locator('#username') }).getByLabel('Anonymous').uncheck();
      await st.locator('details.advanced > summary').click();
      await st.locator('.type-tab', { hasText: 'SFTP' }).click();
      await st.locator('.type-tab.on', { hasText: 'SFTP' }).waitFor();
      assert.equal(await st.locator('#ftp-security').count(), 0, 'no FTP security for SFTP');
    });

    it('"Confirm uploading files" asks before a manual upload', async () => {
      await st.locator('.side-foot button', { hasText: 'Options' }).click();
      await st.locator('.switch-row', { hasText: 'Confirm uploading files' }).locator('.switch-title').click();
      await shot('options');
      await st.locator('.footer button', { hasText: 'Apply' }).click();
      const saved = () => readFileSync(join(workspace, '.vscode', 'iremote.json'), 'utf8');
      await eventually(() => /"confirmUpload":\s*true/.test(saved()), 'the option is saved', 5000).catch((e) => {
        throw new Error(`${e.message}: ${saved()}`);
      });
      await win.keyboard.press(`${mod}+P`);
      await win.keyboard.type('confirm.txt');
      await win.locator('.quick-input-list .monaco-list-row', { hasText: 'confirm.txt' }).first().waitFor();
      await win.keyboard.press('Enter');
      await win.locator('.tab.active', { hasText: 'confirm.txt' }).waitFor();
      await win.keyboard.press(isMac ? 'Meta+Alt+Shift+D' : 'Control+Alt+Shift+D');
      await win.locator('.quick-input-widget .monaco-list-row', { hasText: 'Upload to Default Server' }).waitFor();
      await win.keyboard.type('1');
      await win.locator('.monaco-dialog-box', { hasText: 'will be uploaded to remote host "UI Local"' }).waitFor();
      await shot('confirm-upload');
      await answerDialog('Upload');
      await eventually(() => existsSync(join(serverRoot, 'site', 'confirm.txt')), 'uploaded after confirming');
    });

    it('a server group as default server: uploads go to every member', async () => {
      await win.locator('.tab', { hasText: 'Deployment' }).first().click();
      await st.locator('.group-label button[title="New server group"]').click();
      const name = st.locator('.page-head .server-name');
      await name.fill('Cluster');
      await st.locator('.member', { hasText: 'Mirror' }).locator('input').check();
      if (!(await st.locator('.member', { hasText: 'UI Local' }).locator('input').isChecked())) await st.locator('.member', { hasText: 'UI Local' }).locator('input').check();
      await st.locator('.page-head button[title="Use as default"]').click();
      await shot('group-settings');
      await st.locator('.footer button', { hasText: 'Apply' }).click();
      const saved = () => JSON.parse(readFileSync(join(workspace, '.vscode', 'iremote.json'), 'utf8'));
      await eventually(() => saved().groups?.[0]?.name === 'Cluster', 'the group is saved');
      const group = saved().groups[0];
      assert.deepEqual(group.servers, ['local', 'mirror']);
      assert.equal(saved().defaultServer, group.id);
      await win.locator('.statusbar-item', { hasText: 'Cluster (2)' }).waitFor();

      writeFileSync(join(workspace, 'confirm.txt'), 'to the group');
      await win.locator('.tab', { hasText: 'confirm.txt' }).first().click();
      await win.keyboard.press(isMac ? 'Meta+Alt+Shift+D' : 'Control+Alt+Shift+D');
      await win.locator('.quick-input-widget .monaco-list-row', { hasText: 'Upload to Default Server' }).waitFor();
      await win.keyboard.type('1');
      await win.locator('.monaco-dialog-box', { hasText: 'remote hosts "UI Local", "Mirror"' }).waitFor();
      await answerDialog('Upload');
      await eventually(
        () => readFileSync(join(serverRoot, 'site', 'confirm.txt'), 'utf8') === 'to the group' && existsSync(join(mirrorRoot, 'confirm.txt')),
        'uploaded to both members',
      );

      const rh = await openRemoteHost();
      await rh.locator('.server-box').click();
      const popup = rh.locator('.server-popup');
      await popup.locator('.grp', { hasText: 'Cluster' }).waitFor();
      await shot('group-switcher');
      assert.deepEqual(await popup.locator('.srv .two > span:first-child').allTextContents().then((t) => t.map((x) => x.trim()).slice(0, 2)), ['UI Local', 'Mirror']);
      await win.keyboard.press('Escape');
    });

    it('"In place" servers need no host: only web paths', async () => {
      await win.locator('.tab', { hasText: 'Deployment' }).first().click();
      await st.locator('.add-server').click();
      await win.keyboard.type('Docroot');
      await win.keyboard.press('Enter');
      await st.locator('.type-tab', { hasText: 'In place' }).click();
      await st.locator('.form-sec', { hasText: 'already serves this project' }).waitFor();
      await wideShot('connection-inplace');
      assert.equal(await st.locator('#host').count(), 0, 'no host field');
      await st.locator('#web-url').fill('http://localhost:8080');
      await st.locator('.tabs button', { hasText: 'Mappings' }).click();
      assert.equal(await st.getByText('Deployment path', { exact: true }).count(), 0, 'no deployment path');
      await shot('inplace-mappings');
      await st.locator('.footer button', { hasText: 'Apply' }).click();
      const file = join(userData, 'User', 'globalStorage', 'itemcoder.iremote', 'servers.json');
      await eventually(() => existsSync(file) && /"type": "inplace"/.test(readFileSync(file, 'utf8')), 'the in-place server is saved');
    });

    it('Options: preserve permissions, temporary file, operations logging', async () => {
      await st.locator('.side-foot button', { hasText: 'Options' }).click();
      await st.locator('.switch-row', { hasText: 'Preserve original file permissions' }).locator('.switch-title').click();
      await st.locator('.seg[aria-label="Operations logging"] button', { hasText: 'Errors only' }).click();
      await shot('options-new');
      await st.locator('.footer button', { hasText: 'Apply' }).click();
      await eventually(() => /"preserveLocalPermissions": true/.test(readFileSync(join(workspace, '.vscode', 'iremote.json'), 'utf8')), 'the option is saved');
      await eventually(() => /"iremote.log.level":\s*"errors"/.test(readFileSync(join(userData, 'User', 'settings.json'), 'utf8')), 'the log level setting is written');
    });

    it('Automatic Upload refuses an "In place" default server', async () => {
      const servers = JSON.parse(readFileSync(join(userData, 'User', 'globalStorage', 'itemcoder.iremote', 'servers.json'), 'utf8')).servers as { id: string; type: string }[];
      const inPlace = servers.find((x) => x.type === 'inplace');
      assert.ok(inPlace, 'the in-place server exists');
      const file = join(workspace, '.vscode', 'iremote.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), defaultServer: inPlace.id }));
      const item = win.locator('.statusbar-item', { hasText: 'Docroot' }).first();
      await item.waitFor({ timeout: 15_000 });
      await item.click();
      await win.locator('.quick-input-widget .monaco-list-row', { hasText: 'Automatic Upload' }).first().click();
      await win.locator('.monaco-dialog-box', { hasText: 'does not need automatic upload' }).waitFor();
      await shot('auto-upload-inplace');
      await answerDialog('Cancel');
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).options?.autoUpload ?? 'never', 'never', 'stays off');
    });

    it('the status bar item is hidden in a project that does not deploy (only shared servers without mappings)', async () => {
      const file = join(workspace, '.vscode', 'iremote.json');
      const cfg = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ version: 1, options: cfg.options, servers: [], globalServerData: {} }));
      await eventually(async () => (await win.locator('.statusbar-item', { hasText: 'Docroot' }).count()) === 0, 'the default server item is gone');
      assert.equal(await win.locator('.statusbar-item', { hasText: 'No default server' }).count(), 0, 'no "No default server" either');
    });

    it('without a default server the Remote Host starts empty; picking one browses it; Use as default sets it', async () => {
      const rh = await openRemoteHost();
      const empty = rh.locator('.empty.pick');
      await empty.waitFor();
      assert.match(String(await empty.textContent()), /No server selected for project/);
      await shot('remote-host-empty');
      await empty.locator('.srv-pick', { hasText: 'Docroot' }).click();
      const hint = rh.locator('.hintbar');
      await hint.waitFor();
      await rh.locator('.row', { hasText: 'hello.php' }).first().waitFor();
      await hint.locator('.link', { hasText: 'Use as default' }).click();
      const file = join(workspace, '.vscode', 'iremote.json');
      const docroot = (JSON.parse(readFileSync(join(userData, 'User', 'globalStorage', 'itemcoder.iremote', 'servers.json'), 'utf8')).servers as { id: string; type: string }[]).find((x) => x.type === 'inplace')!;
      await eventually(() => JSON.parse(readFileSync(file, 'utf8')).defaultServer === docroot.id, 'Docroot is the default server');
      await hint.waitFor({ state: 'detached' });
    });
  });
});
