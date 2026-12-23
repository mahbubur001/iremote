# Configuration reference

Deployment settings live in `.vscode/iremote.json` in each workspace folder and are validated by
[`schemas/iremote.schema.json`](../schemas/iremote.schema.json). The **Deployment Settings…** dialog edits the same file.

Passwords and key passphrases are never stored here. They are kept in the OS keychain (VS Code SecretStorage);
`password` / `passphrase` keys are rejected by the schema.

## File layout

```json
{
  "version": 1,
  "defaultServer": "prod",
  "options": { },
  "servers": [ ],
  "globalServerData": { }
}
```

| Key | Description |
|---|---|
| `version` | Always `1`. |
| `defaultServer` | Id of the default server — the target of automatic upload and the *…Default Server* commands — or of a server group. |
| `options` | Project-wide deployment options (below). |
| `servers` | Servers *visible only for this project*. |
| `groups` | Server groups (below). |
| `globalServerData` | Mappings and excluded paths for **shared** servers, keyed by server id. |

### Project vs. shared servers

Servers added in the settings dialog are shared: their definition goes to VS Code's global storage (`servers.json`),
so every project can use it, while mappings and excluded paths always stay per project, in `globalServerData`.
Turning *Visible only for this project* on moves the definition into `.vscode/iremote.json` (for example to commit it
for the team); turning it off moves it back. Neovim's settings buffer (`a`) creates shared servers too; `V` toggles it.

## Options

| Option | Default | PhpStorm equivalent |
|---|---|---|
| `autoUpload` | `never` | Upload changed files automatically to the default server: `always` (every save, auto-save included), `onExplicitSave` (⌘S / Ctrl+S only), `never`. Per project. **Automatic Upload** (Remote Host … menu, Command Palette, status bar menu) switches between Never and the last mode used (Always at first); it refuses a default server that is In place or has no mappings, and without a default server offers the servers that can take uploads. **Automatic Upload Mode…** picks the mode |
| `uploadAfterCommit` | `never` | Upload the files of each git commit made in VS Code to the default server: `never`, `ask` (a notification after each commit), `defaultServer` (always). Deleted files are left alone |
| `skipExternalChanges` | `true` | Skip external changes (git checkout, build tools) |
| `deleteRemoteOnLocalDelete` | `false` | Delete remote files when local are deleted (excluded remote paths inside a deleted folder are kept) |
| `createEmptyDirectories` | `false` | Create empty directories |
| `preserveTimestamps` | `true` | Preserve files timestamps |
| `preserveLocalPermissions` | `false` | Preserve original file permissions: uploads give the server file the local file's mode, downloads the reverse (overridden permissions take precedence) |
| `useTempFile` | `true` | Use a temporary file during upload (SFTP, local folders): write to a temporary name and rename it into place, so an interrupted upload never leaves a half-written file. Off: write in place |
| `warnOnNewerRemote` | `timestampAndSize` | Warn when uploading over newer file: `none`, `timestampAndSize`, `content`. The warning offers **Merge and Upload…**, Overwrite, Compare and Skip |
| `keepMergeBase` | `false` | Keep base copies for merging: the content of each transferred file (up to 2 MB) is kept in the extension's storage, so **Merge and Upload** is a three-way merge. Without a base the server's differences show as changes to take or leave. Turning it off deletes the copies |
| `filePermissions` | `""` | Override default permissions on files (octal, e.g. `"644"`; empty = server default) |
| `folderPermissions` | `""` | Override default permissions on folders |
| `excludeNames` | `.svn .cvs .idea .DS_Store .git .hg .vscode node_modules` | Exclude items by name (globs matched against every path segment) |
| `confirmRemoteDelete` | `true` | Confirm deleting remote files |
| `confirmUpload` | `false` | Confirm uploading files: manual uploads (not automatic upload) ask first |
| `overwriteUpToDate` | `false` | Overwrite up-to-date files. Off: Upload / Download skip files that are unchanged on both sides since iRemote last transferred them |
| `confirmLocalOverwrite` | `true` | Prompt when overwriting or deleting local items: a download asks (Overwrite / Compare / Skip) before replacing a local file changed since the last transfer, and before deleting local files |
| `deleteMissingTargets` | `false` | Delete target items when source ones do not exist: folder Upload deletes server files missing locally, folder Download moves local files missing on the server to the trash (excluded paths are kept) |
| `useRsync` | `false` | Use Rsync for download / upload: folder Upload and Download to SFTP servers that log in with a key, the agent or `~/.ssh/config` run the system `rsync` over `ssh` (BatchMode, so the host key must be in `~/.ssh/known_hosts`). Other servers, password logins and paths with spaces or shell characters transfer normally. rsync transfers don't show iRemote's overwrite warnings |
| `rsyncPath` | `"rsync"` | rsync executable |
| `rsyncOptions` | `"-az"` | rsync options |
| `notifyRemoteChanges` | `true` | Notify about remote changes: when the window regains focus, open remote files are re-checked, and open local files whose copy on the default server changed since the last transfer get a Compare / Download notice (only for servers that connect without a prompt) |
| `concurrency` | `4` | Parallel transfers per server |

*Upload on explicit save* uploads only on a manual save (not auto-save). External changes are only uploaded in
`always` mode with `skipExternalChanges` off.

## Servers

| Key | Applies to | Description |
|---|---|---|
| `id`, `name` | all | Unique id and display name. |
| `type` | all | `sftp`, `ftp`, `ftps` (explicit), `ftps-implicit`, `webdav`, `local`, `inplace` (In place: the project already lies under the web server's document root — nothing is transferred; mappings give web paths for Open in Browser, and the Remote Host shows the project folder) |
| `host` | all but `local` | Host name; for WebDAV the full endpoint URL. |
| `port` | | Defaults: SFTP 22, FTP/FTPS 21, implicit FTPS 990. |
| `username` | | |
| `auth` | SFTP | `password`, `key`, `agent`, `openssh` (use `~/.ssh/config`). |
| `privateKeyPath` | SFTP | OpenSSH or PuTTY key; `~` is expanded. |
| `sshConfigHost` | SFTP | Host alias in `~/.ssh/config` when `auth` is `openssh`. |
| `jumpHost` | SFTP | Bastion as `user@host:port`. |
| `rootPath` | all | Root on the server; deployment paths are relative to it. For `local`, a local directory. |
| `webUrl` | all | Web server URL, used for *Open in Browser*. |
| `passive` | FTP | Passive mode (default `true`). `false` = active mode (PORT / EPRT): the server connects back to this computer, so it needs an address the server can reach (no NAT in between). Only connections from the server's address are accepted. |
| `allowUntrustedCertificate` | FTPS, WebDAV | Allow self-signed certificates after you confirm the fingerprint. |
| `trustedCertificateFingerprint` | FTPS, WebDAV | Pinned SHA-256 fingerprint (written when you choose to pin). |
| `webdavAuth` | WebDAV | `basic`, `digest`, `none` |
| `encoding` | FTP | File name encoding: `utf8`, `latin1`, `ascii`, `utf16le`. |
| `maxConnections` | all | Connection pool size. Default: SFTP 2, others 4. |
| `keepAliveSeconds` | SFTP, FTP | SFTP: SSH keep-alive interval, `0` disables (default 30). FTP: send the keep-alive command on idle connections every N seconds (default off). |
| `keepAliveCommand` | FTP | Keep-alive command, default `NOOP`. |
| `hiddenFiles` | FTP | Show and process hidden files (default `true`). Off: dot files are not listed, downloaded or synchronized. |
| `alwaysUseList` | FTP | Use `LIST` instead of `MLSD` (for servers with broken MLSD listings). |
| `listInFolder` | FTP | Compatible with old servers: change into each folder and `LIST` it without a path. |
| `allowShellCommands` | SFTP | Allow `sha1sum` over SSH for fast content comparison during sync. Default `false`. |
| `sudo` | SFTP | Use sudo to run the SFTP server: the session runs `sudo -n <sftp-server>` over SSH, for files owned by root or the web server user. The login user needs passwordless sudo for that program. |
| `sftpServerPath` | SFTP | With `sudo`: path of `sftp-server` on the server. Empty: the first of `/usr/lib/openssh/sftp-server`, `/usr/libexec/openssh/sftp-server`, `/usr/lib/ssh/sftp-server`, `/usr/libexec/sftp-server`, `/usr/lib/sftp-server` that exists. |
| `disableTls13` | FTPS | Negotiate at most TLS 1.2, for servers that fail transfers over TLS 1.3. |
| `mappings` | all | Array of `{ local, remote, web }` (below). |
| `excludedLocal` | all | Local paths (relative to the project root) never deployed. |
| `excludedRemote` | all | Remote paths never touched. |

### Mappings

| Field | Meaning |
|---|---|
| `local` | Local path relative to the project root (`""` = the root) or absolute. |
| `remote` | Deployment path, relative to `rootPath`. |
| `web` | Web path, relative to `webUrl`. |

When several mappings match a file, the longest local path wins. Example: with `rootPath` `/var/www` and mappings
`{ "local": "", "remote": "/html" }` and `{ "local": "public/assets", "remote": "/cdn" }`, `public/assets/app.js`
deploys to `/var/www/cdn/app.js` and `public/index.php` to `/var/www/html/public/index.php`.

## Server groups

A group deploys to several servers at once (e.g. the nodes behind a load balancer):

```json
"groups": [{ "id": "prod", "name": "Production", "servers": ["web1", "web2"] }],
"defaultServer": "prod"
```

Uploads to a group go to every member in parallel: *Upload to Default Server* when the group is the default,
**Upload To…** (groups are listed after the servers), automatic upload, upload after commit and `iremote` tasks. The
Remote Host, Download, Compare and Sync work with one server; with a default group they use its first member. Create
groups in the settings dialog (**Server groups ▸ +**), check their servers and star one as the default. Neovim uses a
default group's first server.

## Tasks

iRemote contributes `iremote` tasks (**Terminal ▸ Run Task… ▸ iremote**), the equivalent of PhpStorm's *Upload files
before run* step: *Upload project to <server or group>* (the local folders of its mappings) and *Upload changed files
(git) to <server or group>* (modified and untracked files). Use one before debugging:

```jsonc
// .vscode/launch.json
{ "name": "Listen for Xdebug", "type": "php", "request": "launch", "preLaunchTask": "iremote: Upload changed files (git) to Production" }
```

Or define your own in `tasks.json`: `{ "type": "iremote", "action": "upload", "server": "web1", "paths": ["src"] }`
(`action`: `upload` or `uploadChanged`; `server`: a server or group id, default the project's default; `paths`:
relative to the workspace folder). A task fails (exit code 1) when a file fails to upload.

## Version control

`.vscode/iremote.json` holds mappings, excluded paths, the default server and project-only servers (host, user, paths)
— never passwords. Shared servers live outside the project, in VS Code's global storage.

- **Commit it** to give a team the same deployment setup.
- **Ignore it** for personal setups or public repositories (host names and user names are visible in the file).

When iRemote creates the file inside a git repository that neither tracks nor ignores it, it asks once whether to add
it to `.gitignore` (an entry anchored to the repository root, e.g. `/.vscode/iremote.json`). Turn this off with
`iremote.git.offerToIgnoreConfig`. To ignore it in every repository, add `.vscode/iremote.json` to your global
gitignore (`git config --global core.excludesFile`).

The file is never uploaded: `.vscode` is in the default *Exclude items by name* list.

## VS Code settings

User/workspace settings (not in `iremote.json`) are listed in the [README](../README.md#settings).

## SSH sessions

**iRemote: Start SSH Session…** (also **SSH Session…** in the terminal panel's new-terminal dropdown, the remote icon in
the terminal panel title, and **Open SSH Session Here** on a Remote Host folder) opens an interactive shell in a VS Code
terminal. The host list merges, first source winning on the same `user@host:port`:

1. SFTP servers configured in iRemote, labelled *project* or *global* (shared across projects). They log in with the
   password saved in the keychain, so a saved server opens without a prompt.
2. Concrete `Host` aliases in `~/.ssh/config` (connected through `~/.ssh/config`, agent and identity files).
3. Hosts typed as `user@host:port` (kept as recent; remove one with the × button).

Passwords are asked once and can be saved to the keychain, exactly like for file transfers. The key button on a host
(or **iRemote: Install Public Key on SSH Host…**) appends a `~/.ssh/*.pub` key to the server's
`~/.ssh/authorized_keys` (creating it with mode 600 and `~/.ssh` with 700), verifies a key login, and from then on the
session list uses that key for the host. For servers in your iRemote config this applies to SSH sessions only;
deployment keeps the authentication chosen in Deployment Settings.
