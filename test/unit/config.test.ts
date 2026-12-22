import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { normalizeProjectConfig, toJson } from '../../src/config/normalize';
import { mergeGlobalServers } from '../../src/config/globalServers';
import { editExcluded, localExcludeEntry, resolveLocalExclude } from '../../src/config/excludes';
import type { GlobalServer } from '../../src/config/schema';
import { HostKeyTrust, type HostKeyQuestion, type TrustedKeys } from '../../src/config/HostKeyTrust';
import { hostKeyAlgorithms } from '../../src/protocol/SftpClient';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkHostKey, fingerprintSha256, hostMatches, isRevoked, parseKnownHosts } from '../../src/config/KnownHosts';

test('normalizeProjectConfig fills defaults, drops invalid servers and reports problems', () => {
  const errors: string[] = [];
  const cfg = normalizeProjectConfig(
    {
      version: 1,
      defaultServer: 'a',
      options: { autoUpload: 'always', filePermissions: '999', concurrency: 100 },
      servers: [
        { id: 'a', name: 'A', type: 'sftp', host: 'h', rootPath: '/www', password: 'oops', mappings: [{ local: '', remote: '/' }] },
        { name: 'no id' },
        { id: 'bad id!', name: 'B', type: 'ftp', host: 'h', rootPath: '/' },
        { id: 'a', name: 'dup', type: 'ftp', host: 'h', rootPath: '/' },
      ],
    },
    errors,
  );
  assert.equal(cfg.servers.length, 1);
  assert.equal(cfg.servers[0].port, 22);
  assert.equal(cfg.servers[0].mappings[0].web, '/');
  assert.equal(cfg.options.autoUpload, 'always');
  assert.equal(cfg.options.filePermissions, '');
  assert.equal(cfg.options.concurrency, 16);
  assert.ok(errors.some((e) => e.includes('passwords')));
  assert.ok(errors.some((e) => e.includes('no id')));
  assert.ok(errors.some((e) => e.includes('bad id!')));
  assert.ok(errors.some((e) => e.includes('Duplicate')));
  assert.ok(!('password' in cfg.servers[0]));
});

test('toJson omits empty and undefined values', () => {
  assert.equal(toJson({ a: 1, b: undefined, c: '', d: 'x' }), '{\n  "a": 1,\n  "d": "x"\n}\n');
});

test('known_hosts: plain, port, hashed, negated, revoked and mismatch', () => {
  const key = randomBytes(51);
  const other = randomBytes(51);
  const salt = randomBytes(20);
  const hashed = `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update('[secret.host]:2222').digest('base64')}`;
  const text = [
    '# comment',
    `example.com,10.0.0.1 ssh-ed25519 ${key.toString('base64')}`,
    `[ported.host]:2222 ssh-ed25519 ${key.toString('base64')}`,
    `${hashed} ssh-ed25519 ${key.toString('base64')}`,
    `*.corp,!evil.corp ssh-rsa ${other.toString('base64')}`,
    `@revoked * ssh-ed25519 ${other.toString('base64')}`,
  ].join('\n');
  const entries = parseKnownHosts(text);
  assert.equal(checkHostKey(entries, 'example.com', 22, 'ssh-ed25519', key), 'trusted');
  assert.equal(checkHostKey(entries, 'ported.host', 2222, 'ssh-ed25519', key), 'trusted');
  assert.equal(checkHostKey(entries, 'ported.host', 22, 'ssh-ed25519', key), 'unknown');
  assert.equal(checkHostKey(entries, 'secret.host', 2222, 'ssh-ed25519', key), 'trusted');
  assert.equal(checkHostKey(entries, 'example.com', 22, 'ssh-ed25519', randomBytes(51)), 'mismatch');
  assert.equal(checkHostKey(entries, 'example.com', 22, 'ssh-rsa', randomBytes(51)), 'otherType');
  assert.ok(hostMatches(['*.corp', '!evil.corp'], 'a.corp', 22));
  assert.ok(!hostMatches(['*.corp', '!evil.corp'], 'evil.corp', 22));
  assert.ok(isRevoked(entries, other));
  assert.match(fingerprintSha256(key), /^SHA256:[A-Za-z0-9+/]+$/);
});

test('mergeGlobalServers applies only the dialog\'s own changes to the servers on disk', () => {
  const srv = (id: string, host = 'h'): GlobalServer => ({ id, name: id.toUpperCase(), type: 'sftp', host, rootPath: '/' });
  // The dialog opened with a and b; meanwhile another window added c and changed b's host.
  const onDisk = [srv('a'), srv('b', 'other-window'), srv('c')];
  const opened = [srv('a'), srv('b')];
  // In the dialog: a edited, b untouched, d added.
  const merged = mergeGlobalServers(onDisk, opened, [srv('a', 'edited'), srv('b'), srv('d')]);
  assert.deepEqual(merged, [srv('a', 'edited'), srv('b', 'other-window'), srv('c'), srv('d')]);
  // b removed (or made project-only) in the dialog.
  assert.deepEqual(mergeGlobalServers(onDisk, opened, [srv('a')]).map((s) => s.id), ['a', 'c']);
  // A dialog without projects showed no servers: saving it must not erase anything.
  assert.deepEqual(mergeGlobalServers(onDisk, [], []), onDisk);
  // Key order does not count as a change.
  const reordered = { rootPath: '/', host: 'h', type: 'sftp', name: 'B', id: 'b' } as GlobalServer;
  assert.deepEqual(mergeGlobalServers(onDisk, opened, [srv('a'), reordered]), onDisk);
});

test('a host presenting a key of another type than the known ones gets the "changed" warning', async () => {
  const host = 'iremote-keytype.invalid';
  const known = join(mkdtempSync(join(tmpdir(), 'iremote-kh-')), 'known_hosts');
  const ed = randomBytes(51);
  writeFileSync(known, `${host} ssh-ed25519 ${ed.toString('base64')}\n`);
  let store: TrustedKeys = {};
  const asked: HostKeyQuestion['kind'][] = [];
  const trust = new HostKeyTrust({
    extraKnownHostsFiles: () => [known],
    load: () => store,
    save: async (k) => void (store = k),
    ask: async (q) => (asked.push(q.kind), 'once'),
  });
  assert.deepEqual(await trust.knownTypes(host, 22), ['ssh-ed25519']);
  assert.equal(await trust.verify(host, 22, 'ssh-ed25519', ed), true);
  // "Trust Once" is not offered for it: the answer 'once' is refused.
  assert.equal(await trust.verify(host, 22, 'ssh-rsa', randomBytes(51)), false);
  assert.deepEqual(asked, ['changed']);

  // The same applies to keys accepted in iRemote's own store.
  store = { [`[other.invalid]:2222`]: [{ type: 'ssh-ed25519', key: ed.toString('base64') }] };
  assert.equal(await trust.verify('other.invalid', 2222, 'ecdsa-sha2-nistp256', randomBytes(51)), false);
  assert.deepEqual(asked, ['changed', 'changed']);
  // A really new host still gets the ordinary prompt.
  assert.equal(await trust.verify('new.invalid', 22, 'ssh-ed25519', randomBytes(51)), true);
  assert.deepEqual(asked, ['changed', 'changed', 'unknown']);
});

test('hostKeyAlgorithms negotiates already-known key types first', () => {
  assert.equal(hostKeyAlgorithms([]), undefined);
  assert.deepEqual(hostKeyAlgorithms(['ssh-rsa'])?.slice(0, 3), ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']);
  assert.equal(hostKeyAlgorithms(['ssh-rsa'])?.[3], 'ssh-ed25519');
  assert.deepEqual(hostKeyAlgorithms(['ecdsa-sha2-nistp256', 'sk-unknown'])?.[0], 'ecdsa-sha2-nistp256');
});

test('editExcluded adds and removes excluded paths for project and global servers', () => {
  const base = normalizeProjectConfig({
    version: 1,
    servers: [{ id: 'p', name: 'P', type: 'local', rootPath: '/', excludedLocal: ['logs'], mappings: [{ local: '', remote: '/' }] }],
    globalServerData: {},
  });
  const added = editExcluded(base, { id: 'p', global: false }, 'excludedLocal', 'cache', false);
  assert.deepEqual(added.servers[0].excludedLocal, ['logs', 'cache']);
  assert.deepEqual(editExcluded(added, { id: 'p', global: false }, 'excludedLocal', 'logs', true).servers[0].excludedLocal, ['cache']);
  const g = editExcluded(base, { id: 'shared', global: true }, 'excludedRemote', '/var/www/uploads', false);
  assert.deepEqual(g.globalServerData?.shared.excludedRemote, ['/var/www/uploads']);
  assert.equal(localExcludeEntry('/proj', '/proj/a/b', 'linux'), 'a/b');
  assert.equal(localExcludeEntry('C:\\proj', 'C:\\proj\\a\\b', 'win32'), 'a/b');
  assert.equal(localExcludeEntry('/proj', '/elsewhere/x', 'linux'), '/elsewhere/x');
  assert.equal(resolveLocalExclude('/proj', 'a/b', 'linux'), '/proj/a/b');
});

test('server groups: ids are checked, duplicate members dropped, names default to the id', () => {
  const errors: string[] = [];
  const cfg = normalizeProjectConfig(
    {
      version: 1,
      defaultServer: 'prod',
      servers: [{ id: 'web1', name: 'Web 1', type: 'local', rootPath: '/a' }],
      groups: [
        { id: 'prod', name: 'Production', servers: ['web1', 'web2', 'web1'] },
        { id: 'web1', name: 'Clashes with a server id', servers: [] },
        { id: 'bad id', name: 'Bad', servers: [] },
        { id: 'stage', servers: ['web1'] },
      ],
    },
    errors,
  );
  assert.deepEqual(cfg.groups, [
    { id: 'prod', name: 'Production', servers: ['web1', 'web2'] },
    { id: 'stage', name: 'stage', servers: ['web1'] },
  ]);
  assert.equal(cfg.defaultServer, 'prod');
  assert.equal(errors.length, 2);
  assert.equal(normalizeProjectConfig({ version: 1, servers: [] }).groups, undefined, 'no empty groups key');
});
