import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, chmodSync, statSync, symlinkSync, lstatSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalClient } from '../../src/protocol/LocalClient';
import { RemoteError } from '../../src/protocol/types';
import { tempNameFor, writeReplacing } from '../../src/core/safeWrite';
import { ConnectionPool } from '../../src/core/ConnectionPool';
import { TransferQueue } from '../../src/core/TransferQueue';
import { StateCache } from '../../src/core/StateCache';
import { SyncEngine } from '../../src/core/SyncEngine';
import { Deployer, type DeploymentTarget } from '../../src/core/Deployer';
import { PathMapper } from '../../src/core/PathMapper';
import { defaultOptions, type ServerConfig } from '../../src/config/schema';

const slash = (p: string) => p.replace(/\\/g, '/');

/** A project and a `local` server folder, wired to a Deployer. */
const setup = async (server: Partial<ServerConfig> = {}, excludeNames: string[] = []) => {
  const base = mkdtempSync(join(tmpdir(), 'iremote-deployer-'));
  const project = join(base, 'project');
  const remote = join(base, 'remote');
  mkdirSync(project);
  mkdirSync(remote);
  const config: ServerConfig = {
    id: 'local-test',
    name: 'Local',
    type: 'local',
    host: '',
    rootPath: slash(remote),
    mappings: [{ local: '', remote: '/', web: '/' }],
    excludedLocal: [],
    excludedRemote: [],
    ...server,
  };
  const options = { ...defaultOptions(), excludeNames };
  const target: DeploymentTarget = { server: config, projectRoot: project, options, mapper: new PathMapper(project, config, excludeNames) };
  const pool = new ConnectionPool(() => new LocalClient(), { maxConnections: 2, idleCloseMs: 60_000 });
  const queue = new TransferQueue(() => pool, () => 2);
  const cache = new StateCache(join(base, 'state.json'));
  await cache.load();
  const logs: string[] = [];
  const deployer = new Deployer(queue, cache, { onConflict: async () => 'overwrite', log: (m) => logs.push(m) }, () => pool);
  const write = (root: string, rel: string, data = 'x') => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), data);
  };
  return { base, project, remote, target, deployer, queue, logs, write, rp: (rel: string) => slash(join(remote, rel)) };
};

test('a mirrored local folder delete keeps excluded remote paths and their parents', async () => {
  const { remote, target, deployer, write, rp } = await setup({ excludedRemote: [] }, ['*.log']);
  target.server.excludedRemote = [rp('wp-content/uploads')];
  target.mapper = new PathMapper(target.projectRoot, target.server, ['*.log']);
  write(remote, 'wp-content/themes/a.php');
  write(remote, 'wp-content/uploads/2026/photo.jpg');
  write(remote, 'wp-content/plugins/debug.log');
  write(remote, 'wp-content/plugins/p.php');

  const kept = await deployer.deleteRemote(target, rp('wp-content'), true, { mirrorLocal: true });

  assert.deepEqual(kept.sort(), [rp('wp-content/plugins/debug.log'), rp('wp-content/uploads')]);
  assert.ok(existsSync(join(remote, 'wp-content/uploads/2026/photo.jpg')));
  assert.ok(existsSync(join(remote, 'wp-content/plugins/debug.log')));
  assert.ok(!existsSync(join(remote, 'wp-content/themes')));
  assert.ok(!existsSync(join(remote, 'wp-content/plugins/p.php')));
});

test('a mirrored delete keeps entries whose local copy still exists and removes an emptied folder', async () => {
  const { project, remote, target, deployer, write, rp } = await setup();
  write(remote, 'src/a.php');
  write(remote, 'src/b.php');
  write(project, 'src/b.php'); // e.g. restored by git before the delete event arrived
  assert.deepEqual(await deployer.deleteRemote(target, rp('src'), true, { mirrorLocal: true }), [rp('src/b.php')]);
  assert.ok(existsSync(join(remote, 'src/b.php')));
  assert.ok(!existsSync(join(remote, 'src/a.php')));

  write(remote, 'gone/x/y.php');
  assert.deepEqual(await deployer.deleteRemote(target, rp('gone'), true, { mirrorLocal: true }), []);
  assert.ok(!existsSync(join(remote, 'gone')));
});

test('an explicit remote folder delete removes everything', async () => {
  const { remote, target, deployer, write, rp } = await setup({}, ['*.log']);
  write(remote, 'dir/a.log');
  write(remote, 'dir/b.php');
  assert.deepEqual(await deployer.deleteRemote(target, rp('dir'), true), []);
  assert.ok(!existsSync(join(remote, 'dir')));
});


test('renameRemote refuses to replace an existing target unless overwrite is set', async () => {
  const { remote, target, deployer, write, rp } = await setup();
  write(remote, 'a/index.php', 'moved');
  write(remote, 'b/index.php', 'live');
  await assert.rejects(deployer.renameRemote(target, rp('a/index.php'), rp('b/index.php'), { overwrite: false }), /already exists/);
  assert.equal(readFileSync(join(remote, 'b/index.php'), 'utf8'), 'live');
  await deployer.renameRemote(target, rp('a/index.php'), rp('b/index.php'), { overwrite: true });
  assert.equal(readFileSync(join(remote, 'b/index.php'), 'utf8'), 'moved');
  // A case-only rename is not a clash with itself, even on a case-insensitive disk.
  await deployer.renameRemote(target, rp('b/index.php'), rp('b/Index.php'), { overwrite: false });
  assert.ok(readdirSync(join(remote, 'b')).includes('Index.php'));
});

test('uploads replace the live file through a temporary file, keeping its permissions', async () => {
  const { project, remote, target, deployer, write } = await setup();
  write(project, 'index.php', 'new version');
  write(remote, 'index.php', 'old version');
  if (process.platform !== 'win32') chmodSync(join(remote, 'index.php'), 0o750);
  const result = await deployer.upload(target, [join(project, 'index.php')], false);
  assert.equal(result.transferred, 1);
  assert.equal(readFileSync(join(remote, 'index.php'), 'utf8'), 'new version');
  if (process.platform !== 'win32') assert.equal(statSync(join(remote, 'index.php')).mode & 0o777, 0o750);
  assert.deepEqual(readdirSync(remote), ['index.php']);
});

test('an interrupted upload leaves the live file intact and removes the temporary file', async () => {
  const { remote, write, rp } = await setup();
  write(remote, 'index.php', 'live');
  const local = join(remote, '..', 'project', 'big.php');
  writeFileSync(local, 'x'.repeat(1000));
  const inner = new LocalClient();
  await inner.connect();
  // Writes half of the data, then the connection "drops".
  const flaky = Object.assign(Object.create(inner) as LocalClient, {
    upload: async (_from: string, to: string) => {
      writeFileSync(to, 'x'.repeat(500));
      throw new RemoteError('Connection', 'Connection lost');
    },
  });
  await assert.rejects(writeReplacing(flaky, rp('index.php'), (p) => flaky.upload(local, p), () => undefined), /Connection lost/);
  assert.equal(readFileSync(join(remote, 'index.php'), 'utf8'), 'live');
  assert.deepEqual(readdirSync(remote), ['index.php']);
});

test('symlinked targets and servers without atomic rename are written in place', { skip: process.platform === 'win32' && 'symlinks need privileges' }, async () => {
  const { remote, write, rp } = await setup();
  write(remote, 'shared/config.php', 'old');
  symlinkSync(join(remote, 'shared/config.php'), join(remote, 'config.php'));
  const client = new LocalClient();
  await client.connect();
  await writeReplacing(client, rp('config.php'), (p) => client.writeFile(p, Buffer.from('new')), () => undefined);
  assert.ok(lstatSync(join(remote, 'config.php')).isSymbolicLink());
  assert.equal(readFileSync(join(remote, 'shared/config.php'), 'utf8'), 'new');

  const written: string[] = [];
  const plain = Object.assign(Object.create(client) as LocalClient, { capabilities: { ...client.capabilities, atomicRename: false } });
  await writeReplacing(plain, rp('x.php'), async (p) => void written.push(p), () => undefined);
  assert.deepEqual(written, [rp('x.php')]);
});

test('temporary upload names stay next to the target for POSIX and Windows paths', () => {
  assert.match(tempNameFor('/var/www/index.php'), /^\/var\/www\/\.index\.php\.[0-9a-f]{16}\.iremote-tmp$/);
  assert.match(tempNameFor('C:\\site\\index.php'), /^C:\\site\\\.index\.php\.[0-9a-f]{16}\.iremote-tmp$/);
  assert.match(tempNameFor('/C:/site/index.php'), /^\/C:\/site\/\.index\.php\./);
  assert.match(tempNameFor('index.php'), /^\.index\.php\./);
});

test('folder upload and download skip files that are already up to date unless overwriteUpToDate is on', async () => {
  const { project, remote, target, deployer, write } = await setup();
  write(project, 'src/a.php', 'a');
  write(project, 'src/b.php', 'b');
  let r = await deployer.upload(target, [join(project, 'src')], false);
  assert.deepEqual([r.transferred, r.upToDate], [2, 0]);

  r = await deployer.upload(target, [join(project, 'src')], false);
  assert.deepEqual([r.transferred, r.upToDate], [0, 2]);

  write(project, 'src/b.php', 'b changed');
  r = await deployer.upload(target, [join(project, 'src')], false);
  assert.deepEqual([r.transferred, r.upToDate], [1, 1]);
  assert.equal(readFileSync(join(remote, 'src/b.php'), 'utf8'), 'b changed');

  r = await deployer.download(target, [slash(join(remote, 'src'))]);
  assert.deepEqual([r.transferred, r.upToDate], [0, 2]);
  write(remote, 'src/a.php', 'a changed on the server');
  r = await deployer.download(target, [slash(join(remote, 'src'))]);
  assert.deepEqual([r.transferred, r.upToDate], [1, 1]);
  assert.equal(readFileSync(join(project, 'src/a.php'), 'utf8'), 'a changed on the server');

  target.options = { ...target.options, overwriteUpToDate: true };
  r = await deployer.upload(target, [join(project, 'src')], false);
  assert.deepEqual([r.transferred, r.upToDate], [2, 0]);
});

test('sync proposes deleting on the other side when a synchronized file was deleted on one side', async () => {
  const { project, remote, target, deployer, write, rp } = await setup();
  const cache = (deployer as unknown as { cache: StateCache }).cache;
  const sync = new SyncEngine(deployer, cache);
  write(project, 'gone-local.php', '1');
  write(project, 'gone-remote.php', '2');
  write(project, 'changed-after.php', '3');
  write(remote, 'never-synced.php', '4');
  await deployer.upload(target, [join(project, 'gone-local.php'), join(project, 'gone-remote.php'), join(project, 'changed-after.php')], false);
  rmSync(join(project, 'gone-local.php'));
  rmSync(join(remote, 'gone-remote.php'));
  rmSync(join(project, 'changed-after.php'));
  write(remote, 'changed-after.php', 'edited on the server after the local delete');

  const pool = new ConnectionPool(() => new LocalClient(), { maxConnections: 1, idleCloseMs: 60_000 });
  const items = await pool.use((c) => sync.compare(c, target, [project], { compareContents: false, maxDownloadCompareBytes: 0 }));
  const action = (name: string) => items.find((i) => i.remotePath === rp(name))?.action;
  assert.equal(action('gone-local.php'), 'deleteRemote');
  assert.equal(action('gone-remote.php'), 'deleteLocal');
  assert.equal(action('changed-after.php'), 'download');
  assert.equal(action('never-synced.php'), 'download');
  await pool.dispose();
});
