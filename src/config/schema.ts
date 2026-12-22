/**
 * Deployment configuration model. Mirrors PhpStorm's Deployment settings:
 * servers (Connection tab), mappings (Mappings tab), excluded paths (Excluded Paths tab)
 * and project-wide options (Deployment → Options).
 *
 * Secrets are never part of this model; they live in VS Code SecretStorage.
 */

/** 'inplace': PhpStorm's In place — the project is already in the web server's document root (see config/inPlace). */
export type ServerType = 'sftp' | 'ftp' | 'ftps' | 'ftps-implicit' | 'webdav' | 'local' | 'inplace';

export type SftpAuth = 'password' | 'key' | 'agent' | 'openssh';

export interface Mapping {
  /** Local path, relative to the project (workspace folder) root. "" or "." means the root. */
  local: string;
  /** Deployment path, relative to the server root path. */
  remote: string;
  /** Web path, relative to the server web URL. */
  web: string;
}

export interface ServerConfig {
  id: string;
  name: string;
  type: ServerType;
  host: string;
  port?: number;
  username?: string;
  /** SFTP authentication method. */
  auth?: SftpAuth;
  privateKeyPath?: string;
  /** Host alias from ~/.ssh/config used when auth = "openssh". */
  sshConfigHost?: string;
  /** Jump host in user@host:port form (SFTP). */
  jumpHost?: string;
  /** Root path on the server; all deployment paths are relative to it. For "local" this is a local directory. */
  rootPath: string;
  /** Web server URL (e.g. https://example.com). */
  webUrl?: string;
  /** FTP passive mode (default). false = active mode: PORT / EPRT, the server connects back (FtpActiveMode.ts). */
  passive?: boolean;
  /** Accept self-signed / untrusted TLS certificates (FTPS/WebDAV over https). */
  allowUntrustedCertificate?: boolean;
  /** Pinned SHA-256 fingerprint of an untrusted certificate that the user accepted. */
  trustedCertificateFingerprint?: string;
  /** WebDAV authentication scheme. */
  webdavAuth?: 'basic' | 'digest' | 'none';
  /** Remote file name encoding for FTP. */
  encoding?: string;
  /** Maximum concurrent connections to this server. */
  maxConnections?: number;
  /** Keep-alive interval in seconds (0 = disabled). SFTP: SSH keep-alives (default 30); FTP: a command on idle connections (default off). */
  keepAliveSeconds?: number;
  /** FTP keep-alive command (default NOOP). */
  keepAliveCommand?: string;
  /** FTP: PhpStorm "Show and process hidden files" (default true). */
  hiddenFiles?: boolean;
  /** FTP: PhpStorm "Use LIST command instead of MLSD". */
  alwaysUseList?: boolean;
  /** FTP: PhpStorm "Compatible with old version of listing children" (LIST inside the folder, without a path). */
  listInFolder?: boolean;
  /** Shell commands may be used over SSH for content hashing (sha1sum). */
  allowShellCommands?: boolean;
  /** FTPS: PhpStorm "Disable TLS 1.3" (negotiate at most TLS 1.2, for servers that mishandle 1.3 session tickets). */
  disableTls13?: boolean;
  /** SFTP: PhpStorm "Use sudo to run SFTP server" — the SFTP server runs as `sudo -n <sftp-server>` (passwordless sudo). */
  sudo?: boolean;
  /** SFTP with sudo: path of the sftp-server program on the server (detected among the usual places when empty). */
  sftpServerPath?: string;
  mappings: Mapping[];
  /** Local excluded paths relative to the project root. */
  excludedLocal: string[];
  /** Remote excluded paths, absolute on the server. */
  excludedRemote: string[];
}

export type AutoUploadMode = 'always' | 'onExplicitSave' | 'never';
export type UploadAfterCommit = 'never' | 'ask' | 'defaultServer';
export type OverwriteCheck = 'none' | 'timestampAndSize' | 'content';

export interface DeploymentOptions {
  /** PhpStorm: "Upload changed files automatically to the default server". */
  autoUpload: AutoUploadMode;
  /** PhpStorm commit dialog "Upload files to": upload the files of each git commit to the default server. */
  uploadAfterCommit: UploadAfterCommit;
  /** PhpStorm: "Skip external changes" — ignore changes not made in the editor (git checkout, build tools). */
  skipExternalChanges: boolean;
  /** PhpStorm: "Delete remote files when local are deleted". */
  deleteRemoteOnLocalDelete: boolean;
  /** PhpStorm: "Create empty directories". */
  createEmptyDirectories: boolean;
  /** PhpStorm: "Preserve files timestamps". */
  preserveTimestamps: boolean;
  /** PhpStorm: "Preserve original file permissions" — uploads copy the local file's mode, downloads the server's. */
  preserveLocalPermissions: boolean;
  /** PhpStorm: "Use a temporary file during upload" — write to a temporary name, then rename over the file (SFTP, local). */
  useTempFile: boolean;
  /** PhpStorm: "Warn when uploading over newer file". */
  warnOnNewerRemote: OverwriteCheck;
  /** Keep the content of each transferred file as the base revision for "Merge and Upload" (three-way merge). */
  keepMergeBase: boolean;
  /** PhpStorm: "Override default permissions on files" (octal string, empty = server default). */
  filePermissions: string;
  /** PhpStorm: "Override default permissions on folders". */
  folderPermissions: string;
  /** PhpStorm: "Exclude items by name" — glob patterns matched against each path segment. */
  excludeNames: string[];
  /** PhpStorm: "Confirm deleting remote files". */
  confirmRemoteDelete: boolean;
  /** PhpStorm: "Confirm uploading files" — ask before manual uploads (not automatic upload). */
  confirmUpload: boolean;
  /** PhpStorm: "Overwrite up-to-date files" — off: Upload / Download skip files unchanged since the last transfer. */
  overwriteUpToDate: boolean;
  /** PhpStorm: "Prompt when overwriting or deleting local items" — ask before a download replaces local changes. */
  confirmLocalOverwrite: boolean;
  /** PhpStorm: "Delete target items when source ones do not exist" — folder Upload / Download mirror deletions. */
  deleteMissingTargets: boolean;
  /** PhpStorm: "Use Rsync for download/upload/synchronization" — folder transfers to SFTP servers run system rsync. */
  useRsync: boolean;
  /** rsync executable. */
  rsyncPath: string;
  /** rsync options (PhpStorm "Rsync options"). */
  rsyncOptions: string;
  /** PhpStorm: "Notify about remote changes" — check opened remote-backed files when focusing the editor. */
  notifyRemoteChanges: boolean;
  /** Parallel transfers per server. */
  concurrency: number;
}

/**
 * PhpStorm server group: deployment to the group goes to every member. A group can be the project's default server;
 * then uploads (manual, automatic, after commit) reach all members and single-server actions use the first one.
 */
export interface ServerGroup {
  id: string;
  name: string;
  /** Member server ids (project or global servers). */
  servers: string[];
}

/** Per-project mapping data for a globally defined server (PhpStorm: server not "visible only for this project"). */
export interface ProjectServerData {
  mappings: Mapping[];
  excludedLocal: string[];
  excludedRemote: string[];
}

export interface ProjectConfigFile {
  $schema?: string;
  version: 1;
  /** Id of the default server, or of a server group. */
  defaultServer?: string;
  options: DeploymentOptions;
  /** Server groups of this project. */
  groups?: ServerGroup[];
  /** Servers visible only in this project. */
  servers: ServerConfig[];
  /** Mappings for global (IDE-level) servers, keyed by server id. */
  globalServerData?: Record<string, ProjectServerData>;
}

export interface GlobalConfigFile {
  version: 1;
  servers: Omit<ServerConfig, 'mappings' | 'excludedLocal' | 'excludedRemote'>[];
}

export type GlobalServer = GlobalConfigFile['servers'][number];

export const DEFAULT_EXCLUDE_NAMES = ['.svn', '.cvs', '.idea', '.DS_Store', '.git', '.hg', '.vscode', 'node_modules'];

export const defaultOptions = (): DeploymentOptions => ({
  autoUpload: 'never',
  uploadAfterCommit: 'never',
  skipExternalChanges: true,
  deleteRemoteOnLocalDelete: false,
  createEmptyDirectories: false,
  preserveTimestamps: true,
  preserveLocalPermissions: false,
  useTempFile: true,
  warnOnNewerRemote: 'timestampAndSize',
  keepMergeBase: false,
  filePermissions: '',
  folderPermissions: '',
  excludeNames: [...DEFAULT_EXCLUDE_NAMES],
  confirmRemoteDelete: true,
  confirmUpload: false,
  overwriteUpToDate: false,
  confirmLocalOverwrite: true,
  deleteMissingTargets: false,
  useRsync: false,
  rsyncPath: 'rsync',
  rsyncOptions: '-az',
  notifyRemoteChanges: true,
  concurrency: 4,
});

export const defaultPort = (type: ServerType): number | undefined => {
  switch (type) {
    case 'sftp':
      return 22;
    case 'ftp':
    case 'ftps':
      return 21;
    case 'ftps-implicit':
      return 990;
    case 'webdav':
    case 'local':
    case 'inplace':
      return undefined;
  }
};

export const SERVER_TYPE_LABELS: Record<ServerType, string> = {
  sftp: 'SFTP',
  ftp: 'FTP',
  ftps: 'FTPS (explicit)',
  'ftps-implicit': 'FTPS (implicit)',
  webdav: 'WebDAV',
  local: 'Local or mounted folder',
  inplace: 'In place',
};

export const newServer = (id: string, name: string, type: ServerType = 'sftp'): ServerConfig => ({
  id,
  name,
  type,
  host: '',
  port: defaultPort(type),
  username: '',
  auth: type === 'sftp' ? 'password' : undefined,
  rootPath: '/',
  webUrl: '',
  passive: true,
  mappings: [{ local: '', remote: '/', web: '/' }],
  excludedLocal: [],
  excludedRemote: [],
});
