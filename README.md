# Deployment & Remote Host for VS Code (iRemote)

PhpStorm-style deployment for VS Code. Configure SFTP, FTP, FTPS, WebDAV or local/mounted servers with path mappings,
upload on save, browse and edit files directly on the server, compare, and synchronize — with the same concepts and
dialogs as PhpStorm's **Deployment** settings and **Remote Host** tool window.

![Deployment settings: SFTP connection](docs/images/settings-connection.png)

| Path mappings | Sync with Deployed |
|---|---|
| ![Mappings tab: local folders mapped to deployment and web paths](docs/images/settings-mappings.png) | ![Sync dialog: per-file status and direction](docs/images/sync.png) |

## Features

| PhpStorm | iRemote |
|---|---|
| Deployment settings (Connection / Mappings / Excluded Paths) | **Deployment Settings…** dialog with the same tabs, opened as a popup over the window (`iremote.settings.openIn`) |
| Server types SFTP, FTP, FTPS, WebDAV, Local or mounted folder | ✓ (FTPS explicit and implicit; *Disable TLS 1.3*) |
| Use sudo to run SFTP server | ✓ `sudo -n sftp-server` (passwordless sudo) |
| In place server (project under the web server's document root) | ✓ nothing is transferred; web paths for Open in Browser |
| FTP: show and process hidden files, LIST instead of MLSD, compatible listing, keep-alive messages / command | ✓ |
| Preserve original file permissions, use a temporary file during upload, operations logging | ✓ |
| Default server, "Visible only for this project" | ✓ (unchecked = shared across projects, mappings stay per project) |
| Upload changed files automatically: Always / On explicit save / Never | ✓ per project; **Automatic Upload** switches it on/off in one click (Remote Host … menu, Command Palette, status bar menu), checking the default server first like PhpStorm |
| Skip external changes, delete remote files when local are deleted | ✓ |
| Warn when uploading over newer file (timestamp & size / content) | ✓ with **Merge and Upload / Overwrite / Compare / Skip** |
| Merge and upload (three-way, base revision per file) | ✓ VS Code's merge editor with your file, the server's copy and the base (option *Keep base copies for merging*); **Save and Upload** uploads the result |
| Confirm uploading files | ✓ |
| Override file / folder permissions, preserve timestamps, create empty dirs | ✓ |
| Overwrite up-to-date files | ✓ off: Upload / Download skip files unchanged on both sides since the last transfer |
| Delete target items when source ones do not exist; prompt when overwriting or deleting local items | ✓ (local items go to the trash) |
| Exclude items by name | ✓ (`.git;.idea;*.log` …) |
| Deployment › Exclude Path / Include Path | ✓ Explorer / editor menus (default server) and Remote Host |
| Upload to… / Download from… / Compare with Deployed Version (on…) | ✓ (Explorer, editor and tab context menus → **Deployment**); **Upload to…** is Ctrl+Alt+Shift+X (⌥⇧⌘X), as in PhpStorm |
| Use Rsync for upload / download | ✓ folder transfers to SFTP servers with key / agent / `~/.ssh/config` login |
| Server groups | ✓ a group can be the default server: uploads (manual, automatic, after commit, tasks) go to every member; also **Upload to Several Servers…** (multi-select) |
| Upload All Open Files (to default server / To…) | ✓ also in the editor tab menu |
| Deployment quick list | ✓ **Deployment…** (⌘⌥⇧D / Ctrl+Alt+Shift+D): numbered actions for the active file, type a number to run one |
| Deployment in the commit dialog / Changes view | ✓ **Deployment** submenu on Source Control changes and groups; option to upload committed files (Never / Ask / Always) |
| Upload files before run | ✓ `iremote` tasks (*Upload project* / *Upload changed files (git)*) for `preLaunchTask` |
| Open in Browser (web path) | ✓ **Open in Browser**, and **Open in Browser** / **Copy Web URL** in Remote Host |
| Sync with Deployed to… | ✓ folder-grouped comparison with filter chips, per-file action menu and bulk actions (→ ← S Del); files deleted on one side are shown as deleted and the delete is proposed; **Sync with Local…** from a Remote Host folder |
| Remote Host tool window | ✓ PhpStorm / IntelliJ layout: server switcher, path bar, Size / Modified / Permissions columns, mapped / unmapped / excluded rows, speed search (just type), IntelliJ-ordered context menu, inline rename and New ▸ File / Directory, **Select Opened File**, **Highlight Symlinks** (italic, with the link target) and **Highlight Mappings** (mapping roots tinted, with their local folder), **Copy Paths** (absolute, from server root, file name, local, web URL); browse, edit, create, rename (F2 / ⇧F6), delete, chmod, copy / cut / paste / duplicate (⌘C ⌘X ⌘V; between servers too), drag & drop inside the view (asks before replacing); from the Explorer: ⌘C → ⌘V, or drag with **Shift** held (dragging rows out of the view is not supported: VS Code does not pass drag data out of webviews — double-click to open, **Download from Here** to download); **Add Server as Workspace Folder** |
| Edit remote file | ✓ native editor via the `iremote://` file system; saving writes to the server; **Upload / Refresh Current Remote File** (⇧⌥Q uploads) and **Compare with / Revert to Last Uploaded Version** in the editor title |
| Notify about remote changes | ✓ open remote files are re-checked when VS Code regains focus; open local files changed on the default server get a Compare / Download notice |
| File Transfer tool window | ✓ panel with overall progress and speed, All / Active / Failed / Done filters, per-operation direction, progress, duration and errors; **Cancel Pending Transfers** (per server too), **Clear Finished**, **Disconnect All Servers**, **Forget Saved Credentials…** |
| Tools \| Start SSH Session… | ✓ **Start SSH Session…** lists your iRemote SFTP servers (project and global) and `~/.ssh/config` hosts; also **SSH Session…** in the terminal's new-terminal dropdown and **Open SSH Session Here** in Remote Host |

### Security

- Passwords and key passphrases are stored in the OS keychain (VS Code SecretStorage), never in project files.
- SSH host keys are verified against `~/.ssh/known_hosts` (hashed entries, wildcards, `@revoked`) and keys you accepted;
  a changed host key (or a key of an unexpected type) shows a man-in-the-middle warning.
- TLS certificates (FTPS, WebDAV over HTTPS) are validated before any credentials are sent. Self-signed certificates
  are only accepted when *Allow untrusted certificates* is enabled and you confirm the fingerprint (it can be pinned).
  FTPS data connections must use the same server certificate or TLS session.
- Over SFTP and local folders, uploads and remote saves are written to a temporary file and renamed into place, so an
  interrupted transfer never leaves a half-written file on the server.
- SSH sessions use the same login as file transfers (keychain, agent, jump host, host-key checks). **Install Public
  Key on SSH Host…** adds your `~/.ssh/*.pub` key to the server's `authorized_keys`, verifies it, and switches the
  session to key login so no password is needed any more.
- SSH: password, private key (OpenSSH/PuTTY, with passphrase), SSH agent, `~/.ssh/config` (HostName, User, Port,
  IdentityFile, ProxyJump), jump hosts and keyboard-interactive / 2FA prompts.

## Getting started

1. Open a folder, run **iRemote: Deployment Settings…** (or click the gear in the *Remote Host* view).
2. Click **Add server**, pick the type, fill in the Connection tab and press **Test connection**. New servers are shared
   with all your projects; turn on *Visible only for this project* to keep one in this project only.
3. On the **Mappings** tab map a local folder to a deployment path (relative to the root path).
4. Mark the server as default (★) and choose an automatic upload mode in **Options**.

## Configuration file

Settings are stored in `.vscode/iremote.json` (validated by a JSON schema). Example:

```json
{
  "version": 1,
  "defaultServer": "prod",
  "options": {
    "autoUpload": "onExplicitSave",
    "warnOnNewerRemote": "timestampAndSize",
    "excludeNames": [".git", ".idea", ".vscode", "node_modules", "*.log"]
  },
  "servers": [
    {
      "id": "prod",
      "name": "Production",
      "type": "sftp",
      "host": "example.com",
      "username": "deploy",
      "auth": "key",
      "privateKeyPath": "~/.ssh/id_ed25519",
      "rootPath": "/var/www",
      "webUrl": "https://example.com",
      "mappings": [{ "local": "", "remote": "/html", "web": "/" }],
      "excludedLocal": ["storage/logs"],
      "excludedRemote": ["/var/www/html/uploads"]
    }
  ]
}
```

## Settings

| Setting | Default | Description |
|---|---|---|
| `iremote.settings.openIn` | `popup` | Open Deployment Settings as a popup over the window (`popup`, VS Code's modal editor; falls back to `window` when `workbench.editor.useModal` is `off`), in its own floating window (`window`) or as an editor tab (`editor`). |
| `iremote.remoteHost.openBehavior` | `remote` | Open files from Remote Host directly on the server, or the local mapped copy when it exists. |
| `iremote.remoteHost.showHiddenFiles` | `true` | Show dot-files in Remote Host. |
| `iremote.remoteHost.fileIcons` | `theme` | Remote Host icons from the active file icon theme (like the Explorer; arrows from the product icon theme), or `builtin` for iRemote's own. |
| `iremote.ssh.knownHostsFiles` | `[]` | Extra known_hosts files (like OpenSSH `UserKnownHostsFile`); `~/.ssh/known_hosts` is always used. |
| `iremote.connection.timeoutSeconds` | `20` | Connection / command timeout. |
| `iremote.connection.idleCloseSeconds` | `300` | Close idle connections after this time. |
| `iremote.statusBar.enabled` | `true` | Default server and transfer status in the status bar (the server item only in projects that deploy: a default server, or a server with mappings for the project; click it for Automatic Upload and the default server). |
| `iremote.log.level` | `brief` | `errors`, `brief` or `details` (protocol trace) in the *iRemote* output channel. |
| `iremote.git.offerToIgnoreConfig` | `true` | When `.vscode/iremote.json` is first created in a git repository, offer to add it to `.gitignore`. |

## Documentation

- [Configuration reference](https://github.com/mahbubur001/iremote/blob/main/docs/configuration.md) — every option in `.vscode/iremote.json`
- [Architecture](https://github.com/mahbubur001/iremote/blob/main/docs/architecture.md) — how the extension is put together
- [Development](https://github.com/mahbubur001/iremote/blob/main/docs/development.md) — building, test servers, CI
- [Neovim](https://github.com/mahbubur001/iremote/blob/main/docs/neovim.md) — the same deployment engine as a Neovim plugin (deployment, Remote Host, sync, auto-upload)

## Development

```bash
npm install
npm run build            # bundle extension + webviews into dist/
npm run watch            # rebuild on change (F5 launches the Extension Development Host)
npm test                 # typecheck + unit tests
npm run lint

npm run test:servers:up  # Docker: SFTP, SFTP with sudo (OpenSSH), FTP/FTPS (ProFTPD), FTP (vsftpd), WebDAV
npm run test:integration # protocol contract + deployer/sync tests against the containers
npm run test:e2e         # end-to-end inside VS Code (needs the containers)
npm run test:e2e:local   # end-to-end inside VS Code against a local-folder server (no Docker)
npm run test:servers:down

npm run package          # produce iremote-<version>.vsix
```

### Setting up on a new machine

```bash
git clone git@github.com:mahbubur001/iremote.git && cd iremote
npm install
npm run build
npm run test:servers:up      # needs Docker Desktop running
code examples/demo           # demo project wired to the local test servers (user tester / password pass)
```

Press F5 in the `iremote` folder to run the extension from source, or `npm run package` and
`code --install-extension iremote-<version>.vsix` to install it.

### Architecture

```
src/
  protocol/   SFTP (ssh2), FTP/FTPS (basic-ftp), WebDAV (webdav), Local — one RemoteClient contract, no vscode imports
  core/       ConnectionPool, TransferQueue, PathMapper, StateCache, Deployer, SyncEngine, ServerManager
  config/     schema, normalization, ConfigStore, Credentials (keychain, known_hosts)
  fs/         iremote:// FileSystemProvider (direct remote editing)
  features/   AutoUploader, RemoteChangeMonitor
  views/      Remote Host (webview view), File Transfer view, status bar, decorations
  commands/   Deployment menu and Remote Host actions
  webviews/   Settings and Sync panels (extension side)
  nvim/       Neovim server: stdio JSON-RPC, config discovery, system keychain (no vscode imports)
webview/      Settings and Sync UIs (browser side, plain TypeScript + VS Code theme variables)
lua/, plugin/ Neovim plugin (Lua) that drives dist/nvim/iremote.js
```

## Known limitations

- Desktop VS Code only (raw TCP sockets are not available in vscode.dev).
- WebDAV cannot set permissions or modification times.
- FTPS: the data channel is always encrypted and reuses the control connection's TLS session (PhpStorm's
  *Data channel protection: Clear* and turning off *Reuse SSL session* are not available).
- The commit button's dropdown in Source Control cannot be extended by extensions: upload after commit is an option
  (Never / Ask / Always) instead of a *Commit and Upload* entry.
