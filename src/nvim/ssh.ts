/**
 * SSH for Neovim: the command line for an interactive session in a :terminal (system `ssh`, so ~/.ssh/config, the
 * agent and password prompts behave as usual) and "Install Public Key on SSH Host" over the normal login flow.
 */
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ServerConfig } from '../config/schema';
import { authorizedKeysCommand, parsePublicKey, shellQuote } from '../ssh/hosts';
import { expandHome } from '../config/sshConfig';
import { resolveTarget, type Context } from './context';
import type { Rpc } from './rpc';

/** Keys installed per server id, so later sessions log in with them (`-i`). */
const keysFile = (ctx: Context) => join(ctx.stateDir, 'installed_keys.json');
const readKeys = async (ctx: Context): Promise<Record<string, string>> =>
  JSON.parse(await fs.readFile(keysFile(ctx), 'utf8').catch(() => '{}')) as Record<string, string>;

/** argv for `ssh` to the server, optionally starting a login shell in `dir`. */
export const sshArgv = (server: ServerConfig, installedKey?: string, dir?: string): string[] => {
  const argv = ['ssh'];
  if (server.auth === 'openssh' && server.sshConfigHost) {
    argv.push(server.sshConfigHost);
  } else {
    if (server.port && server.port !== 22) argv.push('-p', String(server.port));
    const key = server.auth === 'key' ? server.privateKeyPath : installedKey;
    if (key) argv.push('-i', expandHome(key));
    if (server.jumpHost) argv.push('-J', server.jumpHost);
    argv.push(server.username ? `${server.username}@${server.host}` : server.host);
  }
  if (dir) argv.push('-t', `cd ${shellQuote(dir)} && exec "$SHELL" -l`);
  return argv;
};

export const registerSsh = (rpc: Rpc, getCtx: () => Context): void => {
  rpc.on('sshCommand', async ({ path, serverId, dir }: { path: string; serverId?: string; dir?: string }) => {
    const ctx = getCtx();
    const { server } = await resolveTarget(ctx, path, serverId);
    if (server.type !== 'sftp') throw new Error(`${server.name} is not an SFTP/SSH server.`);
    return { argv: sshArgv(server, (await readKeys(ctx))[server.id], dir), title: `SSH: ${server.name}` };
  });

  /** Public keys in ~/.ssh offered for installation. */
  rpc.on('sshPublicKeys', async () => {
    const dir = join(homedir(), '.ssh');
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    return names.filter((n) => n.endsWith('.pub')).map((n) => join(dir, n));
  });

  /** Appends the key to ~/.ssh/authorized_keys on the server, then proves that it logs in. */
  rpc.on('installPublicKey', async ({ path, serverId, keyPath }: { path: string; serverId?: string; keyPath: string }) => {
    const ctx = getCtx();
    const { server } = await resolveTarget(ctx, path, serverId);
    if (server.type !== 'sftp') throw new Error(`${server.name} is not an SFTP/SSH server.`);
    const key = parsePublicKey(await fs.readFile(expandHome(keyPath), 'utf8'));
    if (!key) throw new Error(`${keyPath} is not an OpenSSH public key.`);
    const session = await ctx.servers.connectShell(server);
    try {
      const res = await session.client.exec(authorizedKeysCommand(key));
      if (res.code !== 0) throw new Error(`the server rejected the command (exit ${res.code}): ${(res.stderr || res.stdout).trim() || 'no output'}`);
    } finally {
      await session.client.close();
      session.cleanup?.();
    }
    const privatePath = expandHome(keyPath).replace(/\.pub$/, '');
    const check = await ctx.servers.connectShell({ ...server, auth: 'key', privateKeyPath: privatePath }).catch((e: Error) => {
      throw new Error(`the key was added, but logging in with it failed: ${e.message}`);
    });
    await check.client.close();
    check.cleanup?.();
    await fs.mkdir(ctx.stateDir, { recursive: true });
    await fs.writeFile(keysFile(ctx), JSON.stringify({ ...(await readKeys(ctx)), [server.id]: privatePath }, null, 2));
    return { server: server.name, privatePath };
  });
};
