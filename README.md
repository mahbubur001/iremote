# iRemote — Deployment & Remote Host for VS Code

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
| Server types SFTP, FTP, FTPS, WebDAV, Local or mounted folder | ✓ (FTPS explicit and implicit) |
| Default server, "Visible only for this project" | ✓ (unchecked = shared across projects, mappings stay per project) |
| Upload changed files automatically: Always / On explicit save / Never | ✓ |
| Skip external changes, delete remote files when local are deleted | ✓ |
| Warn when uploading over newer file (timestamp & size / content) | ✓ with **Overwrite / Compare / Skip** |
| Override file / folder permissions, preserve timestamps, create empty dirs | ✓ |
| Overwrite up-to-date files | ✓ off: Upload / Download skip files unchanged on both sides since the last transfer |
| Delete target items when source ones do not exist; prompt when overwriting or deleting local items | ✓ (local items go to the trash) |
| Exclude items by name | ✓ (`.git;.idea;*.log` …) |
| Deployment › Exclude Path / Include Path | ✓ Explorer / editor menus (default server) and Remote Host |
| Upload to… / Download from… / Compare with Deployed Version (on…) | ✓ (Explorer, editor and tab context menus → **Deployment**); **Upload to…** is Ctrl+Alt+Shift+X (⌥⇧⌘X), as in PhpStorm |
| Use Rsync for upload / download | ✓ folder transfers to SFTP servers with key / agent / `~/.ssh/config` login |
| Upload to a group of servers | ✓ **Upload to Several Servers…** (multi-select, remembered per project) |
| Open in Browser (web path) | ✓ **Open in Browser**, and **Open in Browser** / **Copy Web URL** in Remote Host |
| Sync with Deployed to… | ✓ folder-grouped comparison with filter chips, per-file action menu and bulk actions (→ ← S Del); files deleted on one side are shown as deleted and the delete is proposed; **Sync with Local…** from a Remote Host folder |
| Remote Host tool window | ✓ PhpStorm / IntelliJ layout: server switcher, path bar, Size / Modified / Permissions columns, mapped / unmapped / excluded rows, speed search (just type), IntelliJ-ordered context menu, inline rename and New ▸ File / Directory, **Select Opened File**; browse, edit, create, rename (F2 / ⇧F6), delete, chmod, copy / cut / paste / duplicate (⌘C ⌘X ⌘V; between servers too), drag & drop inside the view (asks before replacing); from the Explorer: ⌘C → ⌘V, or drag with **Shift** held (dragging rows out of the view is not supported: VS Code does not pass drag data out of webviews — double-click to open, **Download from Here** to download); **Add Server as Workspace Folder** |
| Edit remote file | ✓ native editor via the `iremote://` file system; saving writes to the server |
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
| `iremote.ssh.knownHostsFiles` | `[]` | Extra known_hosts files (like OpenSSH `UserKnownHostsFile`); `~/.ssh/known_hosts` is always used. |
| `iremote.connection.timeoutSeconds` | `20` | Connection / command timeout. |
| `iremote.connection.idleCloseSeconds` | `300` | Close idle connections after this time. |
| `iremote.statusBar.enabled` | `true` | Default server and transfer status in the status bar. |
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

npm run test:servers:up  # Docker: SFTP, FTP/FTPS (ProFTPD), FTP (vsftpd), WebDAV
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
