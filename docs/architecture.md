# Architecture

iRemote is a desktop-only VS Code extension (`extensionKind: ["ui"]`), so it runs on the local machine even inside
Remote-SSH or WSL windows. Everything is wired in `src/extension.ts`, which builds the `Services` object
(`src/services.ts`) shared by commands, views and webviews.

```
          commands/  views/  webviews/  features/  fs/          ← VS Code integration
                              │
    config/ (ConfigStore, Credentials, PathMapper per server)
                              │
   core/  Deployer ─ SyncEngine ─ StateCache
             │
          TransferQueue ──► ServerManager ──► ConnectionPool (one per server)
                                                   │
   protocol/  SftpClient · FtpClient · WebDavClient · LocalClient   (no vscode imports)
```

## Protocol layer — `src/protocol/`

Every server type implements the `RemoteClient` contract in `types.ts`: list, stat, read/write, upload/download,
mkdirp, delete, rename, chmod, setMtime, exec. Rules:

- No `vscode` imports, so the same code runs in plain Node integration tests.
- Errors are mapped to `RemoteError` with a code (`NotFound`, `Auth`, `HostKey`, `Certificate`, `Cancelled`, …);
  callers branch on the code, never on library-specific messages.
- `capabilities` describe what a server can do (`chmod`, `setMtime`, `exec`, `reliableMtime`, `atomicRename`). FTP
  detects `MFMT` at login; WebDAV cannot chmod or set times; SFTP (OpenSSH `posix-rename`) and local folders rename
  over an existing file atomically.
- FTPS checks every data connection: it must resume the control connection's TLS session or present a CA-valid or the
  already accepted certificate.
- Remote paths are POSIX strings. Files are transferred as bytes, never re-encoded.

## Connections — `src/core/ServerManager.ts`, `ConnectionPool.ts`

`ServerManager` owns one `ConnectionPool` per server id and rebuilds it when connection-relevant settings change.
The pool creates `DeferredClient`s: the credentials are resolved only when a connection is actually opened
(keychain, password / passphrase prompts with retry, `~/.ssh/config`, SSH agent, jump host, known_hosts and TLS
certificate checks). The pool opens the first connection alone (so a bad password is asked once, not per parallel
request), then grows up to `maxConnections`, closes idle connections and retries once when a reused connection turns
out to be dead. A pinned certificate is not part of the pool's identity: "Accept and Remember" saves it without
rebuilding the pool (which would cancel the operation that asked), and new connections read the current pin. SSH
negotiates host key types already known for the host first; a host that presents only an unknown type although other
types are known gets the "host key changed" warning, not the first-connection prompt.

## Transfers — `TransferQueue`, `Deployer`, `StateCache`

- **`TransferQueue`** runs every transfer and feeds the File Transfer view and status bar. Tasks with the same key run
  in order (per-key FIFOs plus per-server ready lists, so large folder uploads never rescan the queue); a queued upload
  of the same file is merged only into the last task of that key; cancel drops in-flight connections.
- **`Deployer`** maps local paths to remote ones, creates missing folders, applies permissions and timestamps, and
  records the result in `StateCache`. Before an upload it can check whether the remote file changed since the last
  transfer (*warn when uploading over newer file*). It also remembers its own local writes from downloads so
  auto-upload doesn't send them straight back (nor treats the download's temp-file rename as a delete).
- **`safeWrite`** — uploads and remote saves go to a hidden temporary sibling that is renamed over the file (keeping
  its permissions) where the server renames atomically, so a cancel or dropped connection never leaves a truncated
  live file. Symlinked targets, other servers and folders that refuse new files are written in place.
- Deletes that mirror a local delete (`deleteRemoteOnLocalDelete`) empty a remote folder entry by entry and keep
  excluded entries (and entries whose local copy still exists) with their parent folders. Renames/moves in the Remote
  Host refuse to replace an existing target unless the user confirmed it (`overwrite`).
- **`StateCache`** stores remote mtime/size, local mtime/size and SHA-1 per server and remote path after each transfer.
  It is the baseline for conflict checks, sync classification and "up to date": with `overwriteUpToDate` off, folder
  Upload / Download skip files whose both sides still match the record (no record → always transferred).
- **`SyncEngine`** walks both sides and classifies each file (local-only, remote-only, changed locally / remotely /
  both, same) for the Sync dialog; `core/compare.ts` holds the pure rules. A file with a record that now exists on one
  side only was deleted on the other: if the remaining copy is unchanged, the proposed action propagates the delete.
  With `allowShellCommands` on SFTP it hashes remote files with `sha1sum`.

## Configuration — `src/config/`

- **`ConfigStore`** loads `.vscode/iremote.json` for every workspace folder plus shared servers from global storage,
  reloads on file changes (including `servers.json`, which other windows and Neovim also write) and writes atomically.
  Global servers are edited as they are on disk at save time; the Deployment dialog applies only the servers it added,
  changed or removed (`globalServers.ts`). A server resolved for a project combines the definition with that
  project's mappings. It caches one `PathMapper` per project and server.
- **`normalize.ts`** sanitizes all input, from disk or from the settings UI. `schema.ts` holds the types and defaults;
  `schemas/iremote.schema.json` must be kept in sync with it.
- **`Credentials`** wraps SecretStorage, `~/.ssh/config` and `KnownHosts` (hashed entries, wildcards, `@revoked`).
- **`PathMapper`** translates local ↔ remote ↔ web paths and applies excluded paths and exclude-by-name patterns.
  See [configuration.md](configuration.md#mappings).

## Editor integration

- **`fs/RemoteFileSystemProvider`** registers the `iremote://<serverId>/<path>` scheme. Remote files open in the normal
  editor, and saving writes to the server. It remembers the mtime/size it read and asks before overwriting a file that
  changed on the server in the meantime.
- **`features/AutoUploader`** listens to saves, file creation/rename/delete and (in `always` mode) a file watcher, and
  implements *upload on save*, *skip external changes* and *delete remote files when local are deleted*.
- **`features/RemoteChangeMonitor`** re-checks open files when the window regains focus or an editor becomes active:
  remote editors reload (or warn when dirty); mapped local files whose default-server copy changed since the last
  transfer get a Compare / Download notice. It only connects to servers that need no prompt
  (`ServerManager.canConnectQuietly`).
- **`ssh/`** — SSH sessions: `hosts.ts` (pure host list: iRemote servers, `~/.ssh/config`, recent hosts; authorized_keys command) and `SshTerminal` (a `Pseudoterminal` over an ssh2 shell
  channel, connected with `ServerManager.connectShell`, which runs the normal login flow without the SFTP subsystem
  or the pool). Commands and the terminal profile provider are in `commands/ssh.ts`.
- **`views/`** — Remote Host, File Transfer view, status bar, Explorer decorations. The Remote Host is a webview view
  (`RemoteHostTree` + `webview/remote/`): the host lists folders lazily and sends rows with their deployment state and
  menu flags; menu actions run the same `iremote.remote.*` commands with the same `RemoteNode`s the former tree view
  passed. VS Code forwards keys from webviews to its keybindings but not as `focusedView`, so the view reports tree
  focus as the `iremote.remoteHost.focus` context key. Drops from the Explorer reach a webview only while Shift is
  held, and VS Code passes no drag data out of a webview (rows cannot be dragged onto the editor or Explorer).
  `FileIconTheme` reads the active file icon theme's JSON (and the product icon theme's tree arrow) and sends icons as
  data URIs / font glyphs, since a webview cannot use the workbench's icon classes. The chosen server is stored per
  project; without one and without a default server the view shows a picker instead of auto-selecting.
- **`webviews/`** — Deployment Settings, Sync and Change Permissions panels (the File Transfer panel is a webview view in `views/TransferView.ts`, UI in `webview/transfers/`). The browser side is in `webview/` (plain TypeScript with VS Code
  theme variables). Messages between the two sides are typed in `webview/shared/protocol.ts`. The settings panel keeps
  one connection to the server being edited (opened by Test connection, Browse or Autodetect, closed after 3 idle
  minutes); path suggestions only reuse it (`listDir` without `connect`), so typing never triggers a login prompt.

## Main flows

**Save → upload.** `onDidSaveTextDocument` → `AutoUploader` checks the mode and the mapping → `Deployer.uploadFile`
→ `TransferQueue` → pooled client → `StateCache` updated.

**Edit on the server.** Remote Host → open `iremote://…` → provider `readFile` remembers the remote version → save
→ provider `writeFile` checks that version, writes, stores the new one.

**Sync with Deployed.** `SyncEngine` builds the file list → Sync panel shows it with per-file actions → the chosen
actions run through `Deployer`.
