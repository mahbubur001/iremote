import { spawn } from 'node:child_process';
import { posix } from 'node:path';
import type { ServerConfig } from '../config/schema';
import { expandHome } from '../config/sshConfig';
import { RemoteError } from '../protocol/types';

/** Characters rsync would hand to a shell (remote path) or split on (`-e` value): such paths use normal transfers. */
const UNSAFE = /[\s'"\\$`!*?&;|<>()[\]{}#~]/;

/**
 * Why rsync cannot be used for this server, or undefined when it can. It runs the system `ssh` non-interactively
 * (BatchMode), so it needs SFTP with key / agent / ~/.ssh/config login, and paths rsync passes through unchanged.
 */
export const rsyncUnsupported = (server: ServerConfig, remoteDir: string): string | undefined => {
  if (server.type !== 'sftp') return 'rsync works with SFTP servers only';
  if (server.auth !== 'key' && server.auth !== 'agent' && server.auth !== 'openssh') return 'rsync needs key, agent or ~/.ssh/config login (no password prompts)';
  if (server.auth === 'key' && (!server.privateKeyPath || UNSAFE.test(expandHome(server.privateKeyPath)))) return 'the key path is empty or contains special characters';
  if (server.auth === 'openssh' && !server.sshConfigHost) return 'no ~/.ssh/config host alias';
  if (UNSAFE.test(remoteDir)) return 'the remote path contains spaces or special characters';
  return undefined;
};

/** The `-e` remote shell: system ssh with the server's port, key and jump host, never prompting. */
export const sshTransport = (server: ServerConfig, ssh = 'ssh'): string => {
  const parts = [ssh, '-o', 'BatchMode=yes'];
  if (server.auth !== 'openssh') {
    if (server.port && server.port !== 22) parts.push('-p', String(server.port));
    if (server.auth === 'key' && server.privateKeyPath) parts.push('-i', expandHome(server.privateKeyPath));
    if (server.jumpHost) parts.push('-J', server.jumpHost);
  }
  return parts.join(' ');
};

const remoteSpec = (server: ServerConfig, dir: string): string => {
  const host = server.auth === 'openssh' ? server.sshConfigHost! : server.username ? `${server.username}@${server.host}` : server.host;
  return `${host}:${dir.replace(/\/?$/, '/')}`;
};

export interface RsyncJob {
  direction: 'upload' | 'download';
  server: ServerConfig;
  localDir: string;
  remoteDir: string;
  /** Extra options from the project (PhpStorm "Rsync options"), e.g. "-az". */
  options: string;
  /** Exclude-by-name patterns, and excluded paths relative to the transferred folder. */
  excludeNames: string[];
  excludedRelative: string[];
  /** Upload only: delete server files missing locally (rsync --delete; excluded files are kept). */
  deleteMissing: boolean;
  ssh?: string;
}

/** rsync arguments: folder contents to folder contents, excludes anchored at the transferred folder. */
export const rsyncArgs = (job: RsyncJob): string[] => {
  const args = job.options.split(/\s+/).filter(Boolean);
  args.push('-e', sshTransport(job.server, job.ssh));
  for (const p of job.excludeNames) args.push(`--exclude=${p}`);
  for (const r of job.excludedRelative) args.push(`--exclude=/${r.replace(/^\/+/, '')}`);
  if (job.deleteMissing && job.direction === 'upload') args.push('--delete');
  const local = job.localDir.replace(/[\\/]?$/, '/');
  const remote = remoteSpec(job.server, job.remoteDir);
  args.push(...(job.direction === 'upload' ? [local, remote] : [remote, local]));
  return args;
};

/** Paths of `excluded` inside `root` (POSIX, relative), for rsync's anchored excludes. */
export const relativeExcludes = (root: string, excluded: string[]): string[] => {
  const base = root.replace(/\\/g, '/').replace(/\/$/, '');
  return excluded
    .map((e) => e.replace(/\\/g, '/'))
    .filter((e) => e.startsWith(`${base}/`))
    .map((e) => posix.relative(base, e));
};

/** Runs rsync; `onCancel` receives a function that stops it (the transfer queue's cancel). */
export const runRsync = (rsyncPath: string, args: string[], onCancel: (stop: () => void) => void): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(rsyncPath || 'rsync', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let cancelled = false;
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
    onCancel(() => {
      cancelled = true;
      child.kill();
    });
    child.on('error', (e: NodeJS.ErrnoException) =>
      reject(new RemoteError('Unsupported', e.code === 'ENOENT' ? `rsync was not found ("${rsyncPath || 'rsync'}"). Install it or turn off "Use rsync".` : `rsync: ${e.message}`)),
    );
    child.on('close', (code) => {
      if (cancelled) return reject(new RemoteError('Cancelled', 'Transfer cancelled.'));
      if (code === 0) return resolve();
      reject(new RemoteError('Unknown', `rsync failed (exit ${code}): ${stderr.trim().split('\n').slice(-3).join(' ') || 'no output'}`));
    });
  });
