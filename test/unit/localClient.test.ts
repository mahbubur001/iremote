import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalClient } from '../../src/protocol/LocalClient';

test('local folder: symlinks report their type and target', { skip: process.platform === 'win32' && 'symlinks need privileges' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'iremote-links-'));
  mkdirSync(join(root, 'shared'));
  writeFileSync(join(root, 'shared', 'config.php'), '<?php');
  symlinkSync('shared', join(root, 'current'));
  symlinkSync('shared/config.php', join(root, 'config.php'));
  symlinkSync('missing', join(root, 'broken'));
  const client = new LocalClient();
  const posixRoot = root.replace(/\\/g, '/');
  const byName = new Map((await client.list(posixRoot)).map((e) => [e.name, e]));
  assert.deepEqual(
    ['current', 'config.php', 'broken'].map((n) => [n, byName.get(n)?.type, byName.get(n)?.targetType, byName.get(n)?.linkTarget]),
    [
      ['current', 'symlink', 'dir', 'shared'],
      ['config.php', 'symlink', 'file', 'shared/config.php'],
      ['broken', 'symlink', undefined, 'missing'],
    ],
  );
  assert.equal(byName.get('shared')?.linkTarget, undefined);
  assert.equal((await client.stat(`${posixRoot}/current`))?.linkTarget, 'shared');
});
