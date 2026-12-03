import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { tempPathFor, type Context } from '../../src/nvim/context';
import { sshArgv } from '../../src/nvim/ssh';

test('tempPathFor keeps hostile remote names inside the temp folder', () => {
  const ctx = { tmpRoot: join(tmpdir(), 'iremote-nvim-test') } as Context;
  const inside = (p: string) => p.startsWith(join(ctx.tmpRoot, 'srv') + sep);
  assert.equal(tempPathFor(ctx, 'srv', '/var/www/index.php'), join(ctx.tmpRoot, 'srv', 'var', 'www', 'index.php'));
  // A file named `..\..\..\Users\me\.zshrc` is a legal name on a Linux server.
  const evil = tempPathFor(ctx, 'srv', '/srv/..\\..\\..\\..\\..\\..\\Users\\me\\.zshrc');
  assert.ok(inside(evil), evil);
  assert.ok(evil.endsWith(join('Users', 'me', '.zshrc')));
  assert.ok(inside(tempPathFor(ctx, 'srv', '/../../etc/passwd')));
  assert.ok(tempPathFor(ctx, '..', '/x').startsWith(ctx.tmpRoot + sep));
  // Windows paths of `local` servers still map to a readable tree.
  assert.equal(tempPathFor(ctx, 'srv', 'C:\\site\\a.php'), join(ctx.tmpRoot, 'srv', 'C_', 'site', 'a.php'));
});

test('sshArgv builds the ssh command line for the server', () => {
  const base = { id: 's', name: 'S', type: 'sftp' as const, host: 'example.com', rootPath: '/', mappings: [], excludedLocal: [], excludedRemote: [] };
  assert.deepEqual(sshArgv({ ...base, username: 'me' }), ['ssh', 'me@example.com']);
  assert.deepEqual(sshArgv({ ...base, username: 'me', port: 2222, auth: 'key', privateKeyPath: '/k/id', jumpHost: 'j@bastion:22' }), [
    'ssh', '-p', '2222', '-i', '/k/id', '-J', 'j@bastion:22', 'me@example.com',
  ]);
  assert.deepEqual(sshArgv({ ...base, auth: 'password' }, '/k/installed'), ['ssh', '-i', '/k/installed', 'example.com']);
  assert.deepEqual(sshArgv({ ...base, auth: 'openssh', sshConfigHost: 'prod' }, undefined, "/var/www/it's"), ['ssh', 'prod', '-t', `cd '/var/www/it'\\''s' && exec "$SHELL" -l`]);
});
