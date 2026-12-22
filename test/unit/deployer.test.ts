import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, chmodSync, statSync, symlinkSync, lstatSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { LocalClient } from '../../src/protocol/LocalClient';
import { RemoteError } from '../../src/protocol/types';
import { tempNameFor, writeReplacing } from '../../src/core/safeWrite';
import { ConnectionPool } from '../../src/core/ConnectionPool';
import { TransferQueue } from '../../src/core/TransferQueue';
import { StateCache } from '../../src/core/StateCache';
import { SyncEngine } from '../../src/core/SyncEngine';
import { Deployer, type ConflictInfo, type DeployHooks, type DeploymentTarget } from '../../src/core/Deployer';
import { PathMapper } from '../../src/core/PathMapper';
import { MergeBaseStore } from '../../src/core/MergeBaseStore';
import { resolveInPlace } from '../../src/config/inPlace';
import { defaultOptions, type ServerConfig } from '../../src/config/schema';

const slash = (p: string) => p.replace(/\\/g, '/');

/** A project and a `local` server folder, wired to a Deployer. */
const setup = async (
  server: Partial<ServerConfig> = {},
  excludeNames: string[] = [],
  onConflict: DeployHooks['onConflict'] = async () => 'overwrite',
  trashLocal?: DeployHooks['trashLocal'],
) => {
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
  const deployer = new Deployer(queue, cache, { onConflict, log: (m) => logs.push(m), trashLocal }, () => pool);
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

test('an upload whose folder a parallel upload created after it failed retries instead of failing', async () => {
  const { project, remote, target, deployer, write, rp } = await setup();
  write(project, 'new/a.php', 'a');
  write(project, 'new/b.php', 'b');
  const [a, inner] = [new LocalClient(), new LocalClient()];
  await a.connect();
  await inner.connect();
  let failed!: () => void;
  const bFailed = new Promise<void>((r) => (failed = r));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  // b's first upload fails for the missing folder, then waits while a creates the folder and uploads.
  const b = Object.assign(Object.create(inner) as LocalClient, {
    upload: async (from: string, to: string) => {
      const error = await inner.upload(from, to).then(() => undefined, (e: unknown) => e);
      if (!error) return;
      failed();
      await gate;
      throw error;
    },
  });
  const second = deployer.uploadWithClient(b, target, join(project, 'new/b.php'), rp('new/b.php'), { checkConflict: false });
  await bFailed;
  await deployer.uploadWithClient(a, target, join(project, 'new/a.php'), rp('new/a.php'), { checkConflict: false });
  release();
  assert.equal(await second, true);
  assert.deepEqual(readdirSync(join(remote, 'new')).sort(), ['a.php', 'b.php']);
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

test('a download asks before replacing a local file changed since the last transfer', async () => {
  const asked: ConflictInfo[] = [];
  let answer: 'overwrite' | 'skip' = 'skip';
  const { project, remote, target, deployer, write, rp } = await setup({}, [], async (info) => (asked.push(info), answer));
  write(project, 'a.php', 'v1');
  await deployer.upload(target, [join(project, 'a.php')], false);
  write(remote, 'a.php', 'server edit');
  // Local unchanged since the upload: no question.
  let r = await deployer.download(target, [rp('a.php')]);
  assert.deepEqual([r.transferred, asked.length], [1, 0]);

  write(remote, 'a.php', 'server edit 2');
  write(project, 'a.php', 'my local edit!');
  r = await deployer.download(target, [rp('a.php')]);
  assert.deepEqual([r.transferred, r.skipped, asked.length, asked[0].direction], [0, 1, 1, 'download']);
  assert.equal(readFileSync(join(project, 'a.php'), 'utf8'), 'my local edit!');

  answer = 'overwrite';
  r = await deployer.download(target, [rp('a.php')]);
  assert.equal(r.transferred, 1);
  assert.equal(readFileSync(join(project, 'a.php'), 'utf8'), 'server edit 2');

  // Already confirmed elsewhere (Sync, remote-change notice), or the option is off: no question.
  write(project, 'a.php', 'edit again');
  write(remote, 'a.php', 'server edit 3');
  await deployer.downloadFile(target, rp('a.php'), join(project, 'a.php'), undefined, { confirmed: true });
  assert.equal(asked.length, 2);
  target.options = { ...target.options, confirmLocalOverwrite: false };
  write(project, 'a.php', 'edit once more');
  write(remote, 'a.php', 'server edit 4');
  await deployer.download(target, [rp('a.php')]);
  assert.equal(asked.length, 2);
  assert.equal(readFileSync(join(project, 'a.php'), 'utf8'), 'server edit 4');
});

test('copyRemote copies files and folders, refuses to replace unless asked, and never into itself', async () => {
  const { remote, target, deployer, write, rp } = await setup();
  write(remote, 'a/index.php', 'A');
  write(remote, 'a/lib/x.php', 'X');
  write(remote, 'b/index.php', 'B');
  if (process.platform !== 'win32') chmodSync(join(remote, 'a/index.php'), 0o640);
  await deployer.copyRemote(target, rp('a'), target, rp('c'), { overwrite: false });
  assert.equal(readFileSync(join(remote, 'c/lib/x.php'), 'utf8'), 'X');
  if (process.platform !== 'win32') assert.equal(statSync(join(remote, 'c/index.php')).mode & 0o777, 0o640);
  await assert.rejects(deployer.copyRemote(target, rp('a/index.php'), target, rp('b/index.php'), { overwrite: false }), /already exists/);
  assert.equal(readFileSync(join(remote, 'b/index.php'), 'utf8'), 'B');
  await deployer.copyRemote(target, rp('a/index.php'), target, rp('b/index.php'), { overwrite: true });
  assert.equal(readFileSync(join(remote, 'b/index.php'), 'utf8'), 'A');
  // Replacing a folder replaces it (no merge with the old content).
  write(remote, 'b/old.txt', 'old');
  await deployer.copyRemote(target, rp('a'), target, rp('b'), { overwrite: true });
  assert.ok(!existsSync(join(remote, 'b/old.txt')));
  await assert.rejects(deployer.copyRemote(target, rp('a'), target, rp('a/lib/a'), { overwrite: false }), /into itself/);
});

test('folder upload and download delete target items whose source no longer exists (option on)', async () => {
  const trashed: string[] = [];
  let allow = true;
  const trash: DeployHooks['trashLocal'] = async (paths, confirm) => {
    assert.equal(confirm, true);
    if (!allow) return [];
    paths.forEach((p) => (rmSync(p, { recursive: true }), trashed.push(p)));
    return paths;
  };
  const { project, remote, target, deployer, write, rp } = await setup({}, ['*.log'], undefined, trash);
  write(project, 'site/a.php', 'a');
  write(remote, 'site/stale.php', 'stale');
  write(remote, 'site/old/dir.php', 'old');
  write(remote, 'site/server.log', 'excluded by name');
  // Option off: nothing is deleted.
  let r = await deployer.upload(target, [join(project, 'site')], false);
  assert.deepEqual([r.transferred, r.deleted], [1, 0]);
  assert.ok(existsSync(join(remote, 'site/stale.php')));

  target.options = { ...target.options, deleteMissingTargets: true };
  r = await deployer.upload(target, [join(project, 'site')], false);
  assert.equal(r.deleted, 2);
  assert.deepEqual(readdirSync(join(remote, 'site')).sort(), ['a.php', 'server.log']);

  // Download: local items missing on the server go to the trash, after confirmation.
  write(project, 'site/local-only.php', 'x');
  write(project, 'site/tmp/cache.php', 'x');
  write(project, 'site/debug.log', 'excluded');
  allow = false;
  r = await deployer.download(target, [rp('site')]);
  assert.equal(r.deleted, 0);
  assert.ok(existsSync(join(project, 'site/local-only.php')));
  allow = true;
  r = await deployer.download(target, [rp('site')]);
  assert.equal(r.deleted, 2);
  assert.deepEqual(trashed.map((p) => p.slice(project.length + 1).replace(/\\/g, '/')).sort(), ['site/local-only.php', 'site/tmp']);
  assert.ok(existsSync(join(project, 'site/debug.log')));
});

const hasRsync = (() => {
  try {
    execFileSync('rsync', ['--version'], { stdio: 'ignore' });
    return process.platform !== 'win32';
  } catch {
    return false;
  }
})();

test('"Use rsync" transfers folders with rsync, keeps excludes and records state', { skip: !hasRsync && 'rsync not available' }, async () => {
  const trashed: string[] = [];
  const { base, project, remote, target, deployer, write, rp } = await setup({ type: 'sftp', host: 'fake', auth: 'agent' }, ['*.log'], undefined, async (paths) => {
    paths.forEach((p) => (rmSync(p, { recursive: true }), trashed.push(p)));
    return paths;
  });
  // Stand-in for ssh: drops the options and the host, runs rsync's remote side locally.
  const fakeSsh = join(base, 'fake-ssh');
  writeFileSync(fakeSsh, '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -o|-p|-i|-J) shift 2;; -*) shift;; *) break;; esac; done\nshift\nexec sh -c "$*"\n', { mode: 0o755 });
  deployer.sshCommand = fakeSsh;
  target.options = { ...target.options, useRsync: true, rsyncOptions: '-rt' };
  target.server.excludedLocal = ['site/private'];
  target.mapper = new PathMapper(project, target.server, ['*.log']);
  write(project, 'site/a.php', 'a');
  write(project, 'site/lib/b.php', 'b');
  write(project, 'site/debug.log', 'excluded by name');
  write(project, 'site/private/secret.php', 'excluded path');

  let r = await deployer.upload(target, [join(project, 'site')], false);
  assert.deepEqual([r.transferred, r.failed.length], [2, 0], JSON.stringify(r.failed));
  assert.equal(readFileSync(join(remote, 'site/lib/b.php'), 'utf8'), 'b');
  assert.ok(!existsSync(join(remote, 'site/debug.log')));
  assert.ok(!existsSync(join(remote, 'site/private')));
  // Recorded: a second run reports everything up to date.
  r = await deployer.upload(target, [join(project, 'site')], false);
  assert.deepEqual([r.transferred, r.upToDate], [0, 2]);

  // Delete missing targets: rsync --delete on upload (excluded server files stay).
  write(remote, 'site/stale.php', 'stale');
  write(remote, 'site/server.log', 'kept: excluded');
  target.options = { ...target.options, deleteMissingTargets: true };
  await deployer.upload(target, [join(project, 'site')], false);
  assert.ok(!existsSync(join(remote, 'site/stale.php')));
  assert.ok(existsSync(join(remote, 'site/server.log')));

  // Download: rsync brings server changes; local-only files go to the trash hook, not rsync --delete.
  write(remote, 'site/a.php', 'changed on the server');
  write(project, 'site/local-only.php', 'x');
  r = await deployer.download(target, [rp('site')]);
  assert.equal(r.failed.length, 0, JSON.stringify(r.failed));
  assert.equal(readFileSync(join(project, 'site/a.php'), 'utf8'), 'changed on the server');
  assert.deepEqual(trashed.map((p) => p.slice(project.length + 1)), ['site/local-only.php']);
  assert.ok(deployer.isOwnLocalWrite(join(project, 'site/a.php')), 'auto-upload must not echo rsync downloads');
});

test('"Keep base copies for merging" stores the transferred content per server and path', async () => {
  const { base, project, remote, target, write, rp } = await setup();
  const bases = new MergeBaseStore(join(base, 'merge-base'));
  const pool = new ConnectionPool(() => new LocalClient(), { maxConnections: 2, idleCloseMs: 60_000 });
  const cache = new StateCache(join(base, 'state2.json'));
  const deployer = new Deployer(new TransferQueue(() => pool, () => 2), cache, {
    onConflict: async () => 'overwrite',
    log: () => undefined,
    keepMergeBase: (id, path, local) => bases.keep(id, path, local),
  }, () => pool);

  write(project, 'a.php', 'v1');
  await deployer.upload(target, [join(project, 'a.php')], false);
  assert.equal(await bases.get(target.server.id, rp('a.php')), undefined, 'off by default');

  target.options = { ...target.options, keepMergeBase: true };
  write(project, 'a.php', 'version 2'); // another size: same-size edits within a millisecond look up to date
  await deployer.upload(target, [join(project, 'a.php')], false);
  assert.equal(String(await bases.get(target.server.id, rp('a.php'))), 'version 2');

  write(remote, 'b.php', 'from the server');
  await deployer.download(target, [rp('b.php')]);
  assert.equal(String(await bases.get(target.server.id, rp('b.php'))), 'from the server');
  assert.equal(await bases.get('another-server', rp('b.php')), undefined);

  await bases.clear();
  assert.equal(await bases.get(target.server.id, rp('a.php')), undefined);
});

test('"In place" servers resolve to the project folder and transfers to them do nothing', async () => {
  const { project, target, deployer, write } = await setup();
  const inPlace = resolveInPlace({ ...target.server, type: 'inplace', rootPath: '/ignored', mappings: [{ local: 'public', remote: '/x', web: '/' }] }, project);
  assert.equal(inPlace.rootPath, slash(project));
  assert.deepEqual(inPlace.mappings, [{ local: 'public', remote: '/public', web: '/' }]);
  const t: DeploymentTarget = { ...target, server: inPlace, mapper: new PathMapper(project, inPlace, []) };
  write(project, 'public/index.php', '<?php');
  const before = statSync(join(project, 'public/index.php')).mtimeMs;
  const result = await deployer.upload(t, [join(project, 'public')], false);
  assert.deepEqual([result.transferred, result.upToDate, result.failed.length], [0, 1, 0]);
  assert.equal(statSync(join(project, 'public/index.php')).mtimeMs, before);
});

test('"Preserve original file permissions" copies the local mode; "Use a temporary file" off writes in place', { skip: process.platform === 'win32' && 'no POSIX modes' }, async () => {
  const { project, remote, target, deployer, write } = await setup();
  write(project, 'run.sh', '#!/bin/sh');
  chmodSync(join(project, 'run.sh'), 0o750);
  target.options = { ...target.options, preserveLocalPermissions: true, useTempFile: false };
  await deployer.upload(target, [join(project, 'run.sh')], false);
  assert.equal(statSync(join(remote, 'run.sh')).mode & 0o777, 0o750);
  target.options = { ...target.options, filePermissions: '644' };
  write(project, 'run.sh', '#!/bin/sh\n# v2');
  await deployer.upload(target, [join(project, 'run.sh')], false);
  assert.equal(statSync(join(remote, 'run.sh')).mode & 0o777, 0o644, 'overridden permissions win');
});
