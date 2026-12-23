# Changelog

## 1.7.3

- **Remote Host file icons follow your file icon theme** (Material Icon Theme, Seti, …) the way the Explorer resolves
  them: file name, extension, language, then folder names (open / closed). The tree arrows come from the product icon
  theme when it has them, else VS Code's chevron; themes that hide Explorer arrows hide them here too.
  `iremote.remoteHost.fileIcons: "builtin"` keeps iRemote's own icons.
- **No auto-selected server**: without a default server, the Remote Host starts empty and lists the project's servers
  to pick from; the choice is remembered per project, and a hint offers **Use as default**. With a default server it
  opens on that one, as before.
- Remote Host rows show the hand cursor.
- **Compact Connection tab** in Deployment settings: one aligned form with labels on the left and hairlines between
  Server / Login / Paths, the server type as one row of icon tabs, FTP security as a menu next to *host : port*,
  the SFTP method next to the username, the saved password as an inline *In keychain · Change · Forget*, Browse and
  Autodetect inside the Root path field, and Advanced folded with a one-line summary. Narrow panes stack the labels.

## 1.7.2

- **Automatic Upload** works like PhpStorm's Tools ▸ Deployment ▸ Automatic Upload: one click switches it on or off
  for the current project (Remote Host … menu, Command Palette, and the status bar item, which now opens a small
  menu). The title shows the mode — *Automatic Upload (Always)* / *(On Explicit Save)* — with a ✓ while it is on.
  Turning it on checks the default server first: an *In place* server or one without mappings is refused with
  PhpStorm's warning; without a default server, only servers (and groups) that can take uploads are offered. Off
  remembers the mode, on restores it (Always at first). The three-way choice is **Automatic Upload Mode…**; the
  switch is no longer in the Explorer / editor right-click menus.
- Neovim: `:IRemote autoupload` refuses the same default servers.
- The status bar item shows only in projects that deploy (a default server, or a server with mappings for the project): servers shared with all projects no longer put "No default server" into every window.

## 1.7.1

- 1.7.0 was not published (a release check failed on a timing-dependent test); 1.7.1 contains everything listed
  under 1.7.0.

## 1.7.0

The extension is now listed as **Deployment & Remote Host** (still iRemote, id `itemcoder.iremote`). This release adds
the remaining PhpStorm Deployment features:

- **Server groups**: a group deploys to several servers at once and can be the default server — Upload to Default
  Server, Upload To…, automatic upload, upload after commit and tasks reach every member. Manage them in the settings
  dialog (Server groups ▸ +); the Remote Host server switcher lists servers under their group.
- **Merge and Upload**: when the server has a newer copy, the warning offers a three-way merge in VS Code's merge
  editor (your file, the server's copy, and the version both had — *Keep base copies for merging*). **Save and
  Upload** uploads the result; Skip restores your file.
- Remote editors (*Edit Remote File*): **Upload Current Remote File** (⇧⌥Q), **Refresh Current Remote File**,
  **Compare with / Revert to Last Uploaded Version**, and a *Not uploaded* status bar item while there are unsaved
  changes.
- Remote Host: **Highlight Symlinks** (italic, with the link target) and **Highlight Mappings** (tinted mapping roots
  with their local folder) in the … menu; **Copy Paths** ▸ Absolute Path, Path from Server Root, File Name, Local
  Path, Web URL. Submenus open where they don't cover their item in a narrow view; hints shrink instead of hiding.
- **Upload All Open Files** (to the default server / To…) and the numbered **Deployment…** quick list (⌘⌥⇧D /
  Ctrl+Alt+Shift+D).
- Source Control: a **Deployment** submenu on changed files and groups (Upload, Compare, Sync), and the option
  **Upload committed files to the default server** (Never / Ask / Always).
- `iremote` **tasks**: *Upload project* / *Upload changed files (git)* to a server or group, for `preLaunchTask`
  (PhpStorm's *Upload files before run*).
- **Use sudo to run SFTP server** (`sudo -n sftp-server`), **Disable TLS 1.3** for FTPS, **Confirm uploading files**.
- **In place** server type: the project already lies under the web server's document root, so nothing is copied;
  its mappings give the web paths for Open in Browser, and the Remote Host shows the project folder.
- FTP: **Show and process hidden files**, **Use LIST instead of MLSD**, **Compatible listing** (LIST inside each
  folder) and **keep-alive messages** with a configurable command (sent only on idle connections).
- Options: **Preserve original file permissions**, **Use a temporary file during upload** (on by default, as before)
  and **Operations logging** (the `iremote.log.level` setting) in the settings dialog.
- Fixed: uploading an empty file over FTPS with TLS 1.2 failed (the server reported a TLS decode error).
- Neovim: the new options are in the settings buffer; a default server group uses its first server.

## 1.6.1

- Remote Host: the details card on hover is off by default. Turn it on with **Show Details on Hover** in the view's
  … menu (next to Show Size / Date / Permissions).

## 1.6.0

- **Redesigned Sync with Deployed**: files grouped by folder, colored filter chips with counts, a path filter, the
  action picked from a small menu (or →, ←, S, Del for the selection), bulk actions for selected files, newer sides
  highlighted, an open button per side (clicking a row only selects it), a footer that sums up the uploads /
  downloads / deletes and shows progress while synchronizing. Narrow editors keep the file names readable.
- **Redesigned File Transfer panel**: a summary with overall progress and transfer speed, Cancel (per server when
  several are busy) and Clear finished, All / Active / Failed / Done filters, and one row per operation with its
  direction, folder, server, a live progress bar or the error (with a copy button).
- Remote Host: dragging rows out of the view (onto the editor or the Explorer) is documented as not supported — VS Code
  does not pass drag data out of webviews; double-click opens, **Download from Here** downloads.
- Neovim: servers added in the settings buffer (`a`) are shared with all projects, like in VS Code; `V` makes one
  project-only.
- **Redesigned Change Permissions**: Read / Write / Execute toggles per owner, group and others, a live `rw-r--r--`
  preview, common modes (644, 664, 600, 755, 775, 700) and a switch for applying to everything inside folders.

## 1.5.1

- Remote Host view options (Show Size / Date / Permissions) are kept in memory and saved in the background, so a
  column turned on shows at once on every VS Code version.
- 1.5.0 was not published (a release check failed); 1.5.1 contains everything listed under 1.5.0.

## 1.5.0

- **Redesigned Deployment settings.** Servers are grouped into *This project* / *All projects* with protocol icons,
  `user@host`, a Default badge, unsaved-change dots and a search field; **Add server** stays pinned at the bottom.
  Right-click a server (or use ⋯ in the header) for Test connection, Use as default, Rename, Duplicate, Share / make
  project-only and Delete — without changing the selected server. The Connection tab is split into cards (Server,
  Authentication, Paths, Advanced) with type cards, button groups for FTP security and the authentication method,
  and switches; Test connection shows its result in the header. Options use switches too, and the footer has
  **Apply** next to OK.
- **New servers are shared with all projects** ("Visible only for this project" starts off); turn it on to keep a
  server in `.vscode/iremote.json`.
- **Path suggestions while typing** in mappings, excluded paths and the root path (project folders, and server
  folders once Test connection or Browse has connected — no login prompts while typing). Excluded paths can be edited
  in place, each has its own Browse button, and adding a path that is already listed highlights it instead.
- **Redesigned Remote Host** (PhpStorm / IntelliJ layout): a server switcher with search and connection dots, a path
  bar, optional Size / Modified / Permissions columns, mapped / unmapped / excluded paths told apart, a blue dot on
  files changed on the server since your last transfer, speed search (start typing), the IntelliJ-ordered context
  menu with shortcuts, inline Rename (F2 / ⇧F6) and New ▸ File / Directory, transfer spinners, hover details,
  **Select Opened File**, and clear empty / error states with Retry. Dropping files from the Explorer now needs
  **Shift** held (a VS Code rule for webviews); ⌘C in the Explorer → ⌘V in the Remote Host works as before.
- **Server folder browser is a tree**: expand folders with ▸ or the arrow keys, or type a path. Browsing, Autodetect
  and suggestions share one connection instead of reconnecting for every folder.

## 1.4.4

- The sidebar view header reads **Remote Host** instead of "iRemote: Remote Host" (the activity bar container is
  now titled Remote Host, like PhpStorm's tool window).
- Fix: uploading a folder to a server where its subfolders don't exist yet could fail for some files with "no such
  file": when parallel uploads hit the same missing folder, only the one that created it retried.

## 1.4.3

- Remote Host: **paste files from the Explorer**. ⌘C / Ctrl+C on files or folders in the Explorer, then ⌘V / Ctrl+V
  on a Remote Host folder uploads them there (the Explorer's own copy / paste keeps working). Local paths on the
  clipboard (Explorer "Copy Path", a terminal) are uploaded the same way. Dragging from the Explorer still works too.

## 1.4.2

- The default server and transfer items moved to the right side of the status bar, before the editor's Ln / Col,
  so the left side stays for project, Git and run items (PhpStorm / IntelliJ order).

## 1.4.1

- Fix: **Show Size / Show Date / Show Permissions** failed with "Unable to write to User Settings because
  iremote.remoteHost.showSize is not a registered configuration" when VS Code had updated iRemote without reloading
  the window. The options are now Remote Host view state (synced with Settings Sync) instead of settings; values set
  in 1.4.0's `iremote.remoteHost.show*` settings are carried over.
- New `npm run test:e2e:local`: end-to-end tests in VS Code against a local-folder server (no Docker) for the view
  options and the Change Permissions dialog.

## 1.4.0

- **Show Size / Show Date / Show Permissions** in the Remote Host **…** menu, like PhpStorm: each adds a column after
  the names (`12.3 KB  2026-11-08 14:02  rw-r--r--`), off by default. The tooltip also shows permissions as `rw-r--r-- (644)`.
- **Change Permissions…** opens PhpStorm's dialog: an R / W / X × Owner / Group / Others grid (the row and column
  buttons toggle a whole line) kept in step with an **Octal** field, plus "Apply to everything inside folders" for
  folders. It opens like Deployment Settings (`iremote.settings.openIn`).
- The Remote Host context menu follows PhpStorm's order: **New ▸ File / Directory** (folders and the server root),
  Change Permissions…, Rename… / Delete…, Cut / Copy / Paste,
  Edit Remote File, Copy Absolute Path (renamed from Copy Remote Path), then the rest. New shortcuts in Remote Host:
  Shift+F6 Rename, Delete (⌘⌫ on macOS), Ctrl+Shift+C (⇧⌘C) Copy Absolute Path.

## 1.3.0

- **Overwrite up-to-date files** now works like PhpStorm: with it off (the default), Upload and Download skip files that
  are unchanged on both sides since iRemote last transferred them, and say so ("already up to date"). Files without a
  transfer record are always transferred.
- **Notify about remote changes** also covers local files: when an open file's copy on the default server changed since
  the last upload or download, a notice offers Compare / Download (VS Code and Neovim). Only servers that can connect
  without a prompt are checked.
- **Sync** no longer brings back files you deleted: a synchronized file deleted on one side and unchanged on the other
  is shown as "Deleted locally" / "Deleted remotely" and the delete is proposed for the other side.
- New Marketplace icon matching the Remote Host icon.
- **Prompt when overwriting or deleting local items** (new option, on): a download asks Overwrite / Compare / Skip
  before replacing a local file changed since the last transfer; local deletions ask first.
- **Delete target items when source ones do not exist** (new option, off): folder Upload deletes server files missing
  locally, folder Download moves local files missing on the server to the trash; excluded paths are kept.
- **Exclude Path / Include Path** in the Explorer / editor **Deployment** menu and in Remote Host (Neovim:
  `:IRemote exclude|include`, `E` / `I` in Remote Host).
- **Upload to…** has PhpStorm's shortcut: Ctrl+Alt+Shift+X (⌥⇧⌘X on macOS).
- Remote Host: **Copy / Cut / Paste / Duplicate** (⌘C ⌘X ⌘V), also between servers; `cp` on the server when shell
  commands are allowed. Dropping remote items on the editor opens them. Neovim: `y` / `x` / `p` / `C`.
- **FTP active mode**: turn off "Passive mode" on an FTP / FTPS server (PORT / EPRT; only the server may connect back;
  FTPS data connections are verified like in passive mode).
- **Upload to Several Servers…** (multi-select, remembered per project; Neovim: `:IRemote upload a,b`).
- **Use rsync** (new option): folder Upload / Download to SFTP servers with key / agent / `~/.ssh/config` login run the
  system rsync over ssh; other servers transfer normally.
- Neovim: SSH sessions (`:IRemote ssh`, `o` in Remote Host), Install Public Key (`:IRemote installkey`), server pickers
  (`:IRemote uploadto|downloadfrom|compareon`), `:IRemote forget` for any server; the settings dialog edits global
  servers, toggles "visible only for this project" (`V`), autodetects (`R`) and browses (`B`) the root path.

## 1.2.7

- Dependencies: `basic-ftp` 6.2.6, `ssh-config` 5.3.1; development tools (`@vscode/vsce`, `eslint`,
  `typescript-eslint`) updated.
- Tests: the Neovim SSH integration test runs with its own home folder, so a stale `~/.ssh/known_hosts` entry for a
  test container no longer fails it.

## 1.2.6

- Fixed (Windows): saving to a `local` server with backslash paths (`C:\site\index.php`) failed because the
  temporary upload file was named outside its folder.
- Security: updated `minimatch` (11.0.10) and `fast-xml-parser` (5.12.1, WebDAV responses) for denial-of-service
  advisories; development tools updated too (`npm audit`: 0 vulnerabilities).

## 1.2.5

- New Remote Host icon (Activity Bar, Remote Host view, File Transfer panel): an arrow rising from a host into a cloud.
- Fixed: with *Delete remote files when local are deleted*, deleting a local folder removed excluded paths inside the
  matching server folder (e.g. `wp-content/uploads`). Excluded entries, and entries whose local copy still exists, are
  now kept.
- Fixed: OK in Deployment Settings could erase all global servers (empty window, or a server added in another window).
  The dialog now applies only its own changes to `servers.json`, which is also watched for changes.
- Fixed: drag and drop in Remote Host silently replaced a file with the same name; it now asks (Replace / Skip
  Existing). Neovim's rename/move asks too. Moving a folder into itself is ignored.
- Security: FTPS data connections are now checked (same TLS session, CA-valid or the accepted certificate).
- Security (Neovim): a remote file name containing `..\` could write outside the temp folder.
- Security: an SSH host presenting a key of another type than the known ones gets the "host key changed" warning;
  known key types are negotiated first, as OpenSSH does.
- Fixed: "Accept and Remember" on a certificate cancelled the transfer that asked for it.
- Uploads and remote saves over SFTP and local folders go through a temporary file renamed into place, so a cancelled
  or dropped transfer no longer leaves a truncated file on the server (permissions are kept).
- Fixed: an upload queued after a delete of the same file could run before the delete.
- Fixed: FTP could not re-create a folder deleted through another connection until the connection closed.
- Fixed: downloads could be mirrored as remote deletes of their temporary file when the file watcher is on.
- Faster: queueing tens of thousands of files (30,000 tasks: 11 s → 0.2 s); status bar updates are throttled.

## 1.2.4

- Removed: PhpStorm import (deployment configuration, SSH configurations, Neovim `:IRemote import`).

## 1.2.3

- Deployment Settings looks like PhpStorm's dialog: server list with type icons, + / − / default toolbar and a
  right-click menu (Add, Delete, Duplicate, Rename, Use as Default); servers are renamed in the list (double-click,
  F2 or Shift+F6); pill tabs, labels on the left, hints as tooltips, "Password saved permanently · Reset",
  Test Connection under the credentials. Footer is Cancel / OK (⌘S / Ctrl+S still applies without closing);
  Import from PhpStorm moved into the + menu.
- Remote Host: a ▾ button on the server row (and **Choose Server…** in its context menu) switches the server, in place of
  PhpStorm's server dropdown.
- Type dropdown shows PhpStorm-style protocol icons (also in the server list and the + menu).
- Options page regrouped into Upload / Remote files / Permissions / Exclude sections.
- Escape closes an open menu instead of the whole Deployment popup; a click no longer closes a just-opened menu.
- Fix: the floating-window mode no longer moves another tab (e.g. a terminal) into the new window; Settings opens
  directly in its own window. "Always on top" for that window was dropped.
- Text fields and dropdowns: rounded, theme-aware borders with a focus ring; narrow dialogs stack labels above fields.

## 1.2.2

- Deployment Settings opens as a popup over the window, like PhpStorm's Deployment dialog (VS Code's modal editor).
  New default `iremote.settings.openIn: "popup"`; it falls back to the floating window when
  `workbench.editor.useModal` is `off`.

## 1.2.1

- Remote Host shows one server at a time, like PhpStorm: the last chosen one, else the default server, else the first.
  **Choose Server…** (server icon) switches it; the "All servers" list is gone.
- The floating Deployment Settings window opens in compact mode (no tab bar) and stays on top, closer to PhpStorm's
  dialog.

## 1.2.0

- **Neovim plugin**, using the same `.vscode/iremote.json` and the same engine as the extension
  ([docs/neovim.md](docs/neovim.md)):
  - upload / download, compare with the deployed version, default server and auto-upload mode, keychain passwords;
  - automatic upload on `:write`, of new files, delete / rename / move propagation from neo-tree, and external changes
    (git checkout, build tools) in *Always* mode;
  - **Remote Host** as a neo-tree tab: browse, open and edit remote files in place (with a changed-on-server check and
    reload on focus), new file / folder, rename / move, delete, permissions, download, upload here;
  - **Sync with Deployed** view with per-file upload / download / delete actions;
  - PhpStorm deployment import;
  - **Deployment settings dialog** (servers, connection, mappings, excluded paths, options, test connection) and a
    one-key action menu;
  - File Transfer view with live progress, `:checkhealth iremote`, statusline component.
- Internal: `ServerManager`, logging and host-key trust no longer depend on the VS Code API (shared with Neovim).

## 1.1.4

- SSH sessions open as a tab next to your other terminals: in the active group when started from a terminal tab, else
  in the group that holds terminal tabs, else at `terminal.integrated.defaultLocation` (they used to always open in the
  panel).

## 1.1.3

- Deployment Settings opens in its own floating window, like PhpStorm's Deployment dialog; OK / Cancel close it.
  Setting `iremote.settings.openIn` (`window` / `editor`) keeps the old editor tab if you prefer it.

## 1.1.2

- Start SSH Session lists only your iRemote SFTP servers (marked *project* or *global*), `~/.ssh/config` hosts and
  recent typed hosts; PhpStorm's SSH configurations are no longer listed. Saved servers log in with their keychain
  password without asking.
- New PhpStorm-style icon for the SSH session button.
- **Import PhpStorm SSH Configurations**: copies PhpStorm's SSH list into iRemote's global servers once (offered in the
  session list while it has no servers, and in the Remote Host `…` menu).

## 1.1.1

- The **Start SSH Session…** button also appears in the editor title bar when a terminal is open as an editor tab (terminals in the editor area have no terminal panel title bar).

## 1.1.0

- **Start SSH Session…** (PhpStorm's Tools | Start SSH Session): an SSH shell in a VS Code terminal for any SFTP server,
  PhpStorm SSH configuration (read live from the IDE settings) or `~/.ssh/config` host, or a typed `user@host:port`.
  Also available as **SSH Session…** in the terminal's new-terminal dropdown, from the terminal panel title and as
  **Open SSH Session Here** in Remote Host. Logins reuse the keychain, agent, jump host and host-key checks.
- **Install Public Key on SSH Host…**: adds your public key to the server's `authorized_keys`, verifies it and uses
  key login for that host's sessions from then on.
- Fix: IDE-level PhpStorm settings (`options/webServers.xml`, `options/sshConfigs.xml`) were not read, so the import
  fallback for shared servers and SSH configurations found nothing.

## 1.0.4

- When `.vscode/iremote.json` is first created in a git repository, iRemote offers to add it to `.gitignore` (setting `iremote.git.offerToIgnoreConfig`).

## 1.0.3

- Fix: the remote folder picker now highlights a folder on click and **Select** uses it (it used to return the folder you were in). Double-click or Enter opens a folder; arrow keys move the selection.

## 1.0.2

- Fix: the Sync with Deployed dialog showed an empty Path column (file names and status badges were collapsed).
- README: screenshots of the Deployment settings and Sync dialogs.

## 1.0.1

- New extension and Activity Bar icons; the extension icon now has transparent corners (no white box on dark themes).
- Security: WebDAV client now uses minimatch 11 (fixes GHSA-g3hv-75wg-m249, denial of service via glob patterns).

## 1.0.0

- Deployment servers: SFTP, FTP, FTPS (explicit/implicit), WebDAV, local or mounted folder.
- PhpStorm-style Deployment settings (Connection / Mappings / Excluded Paths / Options) and PhpStorm import.
- Automatic upload (Always / On explicit save / Never), skip external changes, delete and rename propagation.
- Remote Host view with direct remote editing (`iremote://`), drag and drop, permissions, compare and sync.
- Sync with Deployed dialog, Compare with Deployed Version, File Transfer view, status bar.
- Keychain-backed credentials, known_hosts verification, TLS certificate pinning, SSH agent, ~/.ssh/config, jump hosts.
