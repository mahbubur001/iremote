/**
 * Messages exchanged between the extension host and the webviews. This file is compiled into both sides,
 * so it must stay free of runtime imports.
 */

export type ServerType = 'sftp' | 'ftp' | 'ftps' | 'ftps-implicit' | 'webdav' | 'local' | 'inplace';

export interface UiMapping {
  local: string;
  remote: string;
  web: string;
}

export interface UiServer {
  id: string;
  name: string;
  type: ServerType;
  scope: 'project' | 'global';
  host: string;
  port?: number;
  username?: string;
  auth?: 'password' | 'key' | 'agent' | 'openssh';
  privateKeyPath?: string;
  sshConfigHost?: string;
  jumpHost?: string;
  rootPath: string;
  webUrl?: string;
  passive?: boolean;
  allowUntrustedCertificate?: boolean;
  trustedCertificateFingerprint?: string;
  webdavAuth?: 'basic' | 'digest' | 'none';
  encoding?: string;
  maxConnections?: number;
  keepAliveSeconds?: number;
  allowShellCommands?: boolean;
  disableTls13?: boolean;
  keepAliveCommand?: string;
  hiddenFiles?: boolean;
  alwaysUseList?: boolean;
  listInFolder?: boolean;
  sudo?: boolean;
  sftpServerPath?: string;
  mappings: UiMapping[];
  excludedLocal: string[];
  excludedRemote: string[];
}

export interface UiOptions {
  autoUpload: 'always' | 'onExplicitSave' | 'never';
  uploadAfterCommit: 'never' | 'ask' | 'defaultServer';
  skipExternalChanges: boolean;
  deleteRemoteOnLocalDelete: boolean;
  createEmptyDirectories: boolean;
  preserveTimestamps: boolean;
  warnOnNewerRemote: 'none' | 'timestampAndSize' | 'content';
  filePermissions: string;
  folderPermissions: string;
  excludeNames: string[];
  confirmRemoteDelete: boolean;
  confirmUpload: boolean;
  keepMergeBase: boolean;
  preserveLocalPermissions: boolean;
  useTempFile: boolean;
  overwriteUpToDate: boolean;
  confirmLocalOverwrite: boolean;
  deleteMissingTargets: boolean;
  useRsync: boolean;
  rsyncPath: string;
  rsyncOptions: string;
  notifyRemoteChanges: boolean;
  concurrency: number;
}

/** A server group: deployment to it goes to every member server. */
export interface UiGroup {
  id: string;
  name: string;
  servers: string[];
}

export interface UiProject {
  key: string;
  name: string;
  root: string;
  /** A server id or a group id. */
  defaultServer?: string;
  options: UiOptions;
  servers: UiServer[];
  groups: UiGroup[];
}

export interface SecretState {
  hasPassword: boolean;
  hasPassphrase: boolean;
}

export interface SecretChange {
  /** New value typed by the user; undefined = unchanged. */
  password?: string;
  passphrase?: string;
  savePassword: boolean;
  savePassphrase: boolean;
}

export interface SettingsInit {
  type: 'init';
  projects: UiProject[];
  activeProject: string;
  selectedServer?: string;
  secrets: Record<string, SecretState>;
  problems: string[];
  pathSeparator: string;
  /** PhpStorm "Operations logging": the iremote.log.level setting. */
  logLevel: 'errors' | 'brief' | 'details';
}

export type SettingsToHost =
  | { type: 'ready' }
  | { type: 'save'; projects: UiProject[]; secrets: Record<string, SecretChange>; close: boolean; logLevel: 'errors' | 'brief' | 'details' }
  | { type: 'cancel' }
  | { type: 'test'; requestId: number; projectKey: string; server: UiServer; secret?: SecretChange }
  | { type: 'detectRoot'; requestId: number; projectKey: string; server: UiServer; secret?: SecretChange }
  | { type: 'browseLocal'; requestId: number; projectKey: string; current: string; folders: boolean; relative: boolean }
  /**
   * Folder contents for the path suggestions and the server folder tree. `local`: a project-relative or absolute
   * path. `remote`: a server path; without `connect` it only uses the dialog's open connection (no login prompts
   * while typing) and answers `code: 'notConnected'` when there is none.
   */
  | { type: 'listDir'; requestId: number; projectKey: string; side: 'local' | 'remote'; path: string; server?: UiServer; secret?: SecretChange; connect?: boolean };

export type SettingsToWebview =
  | SettingsInit
  | { type: 'saved'; ok: boolean; message?: string; problems?: string[] }
  | {
      type: 'result';
      requestId: number;
      ok: boolean;
      message?: string;
      code?: 'notConnected';
      path?: string;
      entries?: { name: string; isDir: boolean }[];
    };

// ---- Sync ------------------------------------------------------------------------------------

export type SyncState = 'same' | 'localOnly' | 'remoteOnly' | 'localNewer' | 'remoteNewer' | 'conflict';
export type SyncAction = 'upload' | 'download' | 'deleteRemote' | 'deleteLocal' | 'skip';

export interface UiSyncItem {
  id: number;
  rel: string;
  remotePath: string;
  localPath: string;
  localSize?: number;
  localMtime?: number;
  remoteSize?: number;
  remoteMtime?: number;
  state: SyncState;
  action: SyncAction;
  wasSynced: boolean;
  status?: 'running' | 'done' | 'failed';
  error?: string;
}

export type SyncToWebview =
  | { type: 'init'; serverName: string; scope: string; canCompareContents: boolean }
  | { type: 'loading'; message: string }
  | { type: 'items'; items: UiSyncItem[] }
  | { type: 'error'; message: string }
  | { type: 'itemStatus'; id: number; status: 'running' | 'done' | 'failed'; error?: string }
  | { type: 'finished'; transferred: number; failed: number };

export type SyncToHost =
  | { type: 'ready' }
  | { type: 'refresh'; compareContents: boolean }
  | { type: 'diff'; id: number }
  | { type: 'open'; id: number; side: 'local' | 'remote' }
  | { type: 'run'; items: { id: number; action: SyncAction }[] };

// ---- Change Permissions dialog ----

export interface PermissionsInit {
  /** Dialog heading, e.g. "File '.bash_history' Permissions". */
  title: string;
  /** Current Unix mode (permission bits) of the first selected item, when the server reports it. */
  mode?: number;
  /** Some selected item is a folder: offer applying the mode to everything inside. */
  hasDirs: boolean;
}

export type PermissionsToWebview = { type: 'init' } & PermissionsInit;

export type PermissionsToHost = { type: 'ready' } | { type: 'cancel' } | { type: 'ok'; mode: number; recursive: boolean };

// ---- Remote Host ---------------------------------------------------------------------------------

/** A server in the Remote Host switcher. */
export interface RhServer {
  id: string;
  name: string;
  type: ServerType;
  /** "user@host:port", the URL of a WebDAV server or the folder of a local one. */
  address: string;
  rootPath: string;
  scope: 'project' | 'global';
  isDefault: boolean;
  connected: boolean;
}

/** A file icon of the active icon theme: an image (data URI), or a glyph of the theme's font. */
export interface RhIcon {
  src?: string;
  /** The font's data URI is sent once per font id. */
  font?: { id: string; src?: string };
  char?: string;
  color?: string;
  size?: string;
}

/** One entry of a listed folder, with everything the row, its tooltip and its menu need. */
export interface RhRow {
  name: string;
  path: string;
  isDir: boolean;
  isLink: boolean;
  /** Symlinks: the target path stored in the link, when the server reports it. */
  linkTarget?: string;
  size: string;
  date: string;
  /** "drwxr-xr-x" style, empty when the server reports no mode. */
  permissions: string;
  /** 'mapped' (deployed with the project), 'unmapped' (outside every mapping) or 'excluded'. */
  state: 'mapped' | 'unmapped' | 'excluded';
  /** Listed in the excluded paths itself (offers "Remove Path from Excluded"). */
  excludedListed: boolean;
  /** Project folder this path is a mapping root of. */
  mappingRoot?: string;
  /** That folder relative to the workspace (with the workspace folder name in a multi-root workspace). */
  mappingLocal?: string;
  localPath?: string;
  web: boolean;
  chmod: boolean;
  ssh: boolean;
  /** The server copy changed since the last upload or download (it differs from the recorded state). */
  changed: boolean;
  mtime: number;
  bytes: number;
  mode?: string;
  /** Icon theme ids (folders: closed and open); absent with the built-in icons. */
  icon?: string;
  iconOpen?: string;
}

export interface RhState {
  type: 'state';
  servers: RhServer[];
  current?: string;
  details: { size: boolean; date: boolean; permissions: boolean; tooltips: boolean; symlinks: boolean; mappings: boolean };
  /** Root of the current server: its own menu flags (Sync with Local, SSH, web). */
  root?: { path: string; mapped: boolean; web: boolean; ssh: boolean };
  /** The file icon theme in use (absent: built-in icons); a new epoch drops the icons received so far. */
  fileIcons?: { epoch: number; hidesArrows: boolean };
  /** The product icon theme's tree arrow (a down chevron, rotated when closed); absent: the codicon. */
  twistie?: RhIcon;
  /** The project the view works for, and whether it has a default server (or group). */
  project?: { name: string; hasDefault: boolean };
  /** Server groups: the switcher lists their servers under them. */
  groups: { id: string; name: string; isDefault: boolean; servers: string[] }[];
  clipboard: boolean;
  isMac: boolean;
}

export type RemoteHostToWebview =
  | RhState
  | { type: 'children'; serverId: string; path: string; rows?: RhRow[]; error?: string; icons?: Record<string, RhIcon> }
  /** Folders whose listing changed: `path` and everything below it (all when absent) is listed again. */
  | { type: 'invalidate'; serverId?: string; path?: string }
  | { type: 'reveal'; serverId: string; path: string; expand: boolean }
  | { type: 'collapseAll' }
  | { type: 'busy'; paths: string[]; summary?: string }
  /** Inline name editor for Rename / New File / New Folder; answered with `nameDone`. */
  | { type: 'editName'; id: number; mode: 'rename' | 'newFile' | 'newFolder'; path: string; value: string }
  | { type: 'clipboard'; filled: boolean };

export type RemoteHostToHost =
  | { type: 'ready' }
  | { type: 'list'; serverId: string; path: string }
  | { type: 'select'; serverId: string; paths: string[] }
  | { type: 'open'; serverId: string; path: string }
  | { type: 'command'; command: string; serverId: string; paths: string[] }
  /** '' clears the choice (the view falls back to the project's default server, or nothing). */
  | { type: 'switchServer'; id: string }
  /** Makes a server the current project's default. */
  | { type: 'setDefault'; id: string }
  | { type: 'run'; command: string; args?: unknown[] }
  | { type: 'move'; serverId: string; paths: string[]; targetDir: string }
  | { type: 'dropFiles'; serverId: string; targetDir: string; uris: string[] }
  | { type: 'nameDone'; id: number; value?: string }
  /** The tree itself has keyboard focus (not an input in it): the view's keybindings apply. */
  | { type: 'treeFocus'; focused: boolean };

// ---- File Transfer ---------------------------------------------------------------------------------

export interface UiTransfer {
  id: number;
  kind: 'upload' | 'download' | 'delete' | 'mkdir' | 'rename' | 'chmod' | 'copy';
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  serverId: string;
  serverName: string;
  source: string;
  target: string;
  bytes: number;
  total: number;
  error?: string;
  queuedAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** A local file to open on click (the uploaded source, the downloaded target). */
  openable: boolean;
}

export type TransfersToWebview = { type: 'tasks'; tasks: UiTransfer[]; isMac: boolean };

export type TransfersToHost =
  | { type: 'ready' }
  | { type: 'open'; id: number }
  | { type: 'cancel'; serverId?: string }
  | { type: 'clear' }
  | { type: 'copy'; text: string };
