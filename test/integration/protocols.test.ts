import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { SftpClient, sudoSftpCommand } from '../../src/protocol/SftpClient';
import { FtpClient } from '../../src/protocol/FtpClient';
import { WebDavClient } from '../../src/protocol/WebDavClient';
import { LocalClient } from '../../src/protocol/LocalClient';
import { RemoteError, type ConnectContext, type RemoteClient } from '../../src/protocol/types';
import { waitForServer } from './servers';

/**
 * Requires `npm run test:servers:up`. Every protocol implementation must satisfy the same contract.
 */

const ctx = (extra: Partial<ConnectContext> = {}): ConnectContext => ({
  timeoutMs: 20_000,
  password: 'pass',
  verifyHostKey: async () => true,
  verifyCertificate: async () => true,
  ...extra,
});

const tmp = mkdtempSync(join(tmpdir(), 'iremote-it-'));
const localDir = mkdtempSync(join(tmpdir(), 'iremote-local-target-'));

const sudoServer = { host: '127.0.0.1', port: 2223, username: 'tester', keepAliveSeconds: 0, useAgent: false, tryKeyboard: false };

interface Case {
  name: string;
  port?: number;
  base: string;
  make: () => RemoteClient;
  chmod: boolean;
}

const cases: Case[] = [
  {
    name: 'SFTP (password)',
    port: 2222,
    base: '/upload',
    chmod: true,
    make: () => new SftpClient({ host: '127.0.0.1', port: 2222, username: 'tester', keepAliveSeconds: 0, useAgent: false, tryKeyboard: false }, ctx()),
  },
  {
    name: 'SFTP (private key)',
    port: 2222,
    base: '/upload',
    chmod: true,
    make: () =>
      new SftpClient(
        { host: '127.0.0.1', port: 2222, username: 'tester', keepAliveSeconds: 0, useAgent: false, tryKeyboard: false },
        ctx({ password: undefined, privateKey: readFileSync('test/fixtures/id_ed25519') }),
      ),
  },
  {
    // "Use sudo to run SFTP server": the SFTP protocol over `sudo -n <detected sftp-server>` on an exec channel.
    name: 'SFTP through sudo',
    port: 2223,
    base: '/root',
    chmod: true,
    make: () => new SftpClient({ ...sudoServer, sftpCommand: sudoSftpCommand() }, ctx({ password: undefined, privateKey: readFileSync('test/fixtures/id_ed25519') })),
  },
  {
    name: 'FTP (ProFTPD, MLSD)',
    port: 2121,
    base: '/',
    chmod: true,
    make: () => new FtpClient({ host: '127.0.0.1', port: 2121, username: 'tester', tls: false, allowUntrustedCertificate: false }, ctx()),
  },
  {
    name: 'FTP (ProFTPD, LIST instead of MLSD, listing inside folders)',
    port: 2121,
    base: '/',
    chmod: true,
    make: () => new FtpClient({ host: '127.0.0.1', port: 2121, username: 'tester', tls: false, allowUntrustedCertificate: false, alwaysUseList: true, listInFolder: true }, ctx()),
  },
  {
    name: 'FTPS explicit (self-signed, accepted)',
    port: 2121,
    base: '/',
    chmod: true,
    make: () => new FtpClient({ host: '127.0.0.1', port: 2121, username: 'tester', tls: 'explicit', allowUntrustedCertificate: true }, ctx()),
  },
  {
    name: 'FTPS explicit, TLS 1.3 disabled',
    port: 2121,
    base: '/',
    chmod: true,
    make: () => new FtpClient({ host: '127.0.0.1', port: 2121, username: 'tester', tls: 'explicit', allowUntrustedCertificate: true, disableTls13: true }, ctx()),
  },
  {
    name: 'FTP (vsftpd, LIST only)',
    port: 2122,
    base: '/home/tester',
    chmod: false,
    make: () => new FtpClient({ host: '127.0.0.1', port: 2122, username: 'tester', tls: false, allowUntrustedCertificate: false }, ctx()),
  },
  {
    name: 'WebDAV',
    port: 8080,
    base: '/',
    chmod: false,
    make: () => new WebDavClient({ url: 'http://127.0.0.1:8080', username: 'tester', auth: 'basic', allowUntrustedCertificate: false }, ctx()),
  },
  {
    name: 'Local folder',
    base: localDir,
    chmod: process.platform !== 'win32',
    make: () => new LocalClient(),
  },
];

for (const c of cases) {
  describe(c.name, () => {
    let client: RemoteClient;
    const dir = `${c.base.replace(/\/$/, '')}/it-${randomBytes(4).toString('hex')}`;

    before(async () => {
      if (c.port) await waitForServer(c.port);
      client = c.make();
      await client.connect();
    });

    after(async () => {
      await client.deleteDir(dir, true).catch(() => undefined);
      await client.close();
    });

    test('home directory and missing paths', async () => {
      assert.ok((await client.homeDir()).length > 0);
      assert.equal(await client.stat(`${dir}/nope`), undefined);
      await assert.rejects(client.readFile(`${dir}/nope.txt`), (e: unknown) => e instanceof RemoteError && e.code === 'NotFound');
    });

    test('mkdirp creates nested folders idempotently', async () => {
      await client.mkdirp(`${dir}/a/b/c`);
      await client.mkdirp(`${dir}/a/b/c`);
      assert.equal((await client.stat(`${dir}/a/b`))?.type, 'dir');
    });

    test('a folder deleted through another connection can be created again', async () => {
      const other = c.make();
      await other.connect();
      try {
        await client.mkdirp(`${dir}/gone`);
        await other.deleteDir(`${dir}/gone`, true);
        const src = join(tmp, 'recreate.txt');
        writeFileSync(src, 'x');
        await assert.rejects(client.upload(src, `${dir}/gone/f.txt`));
        if (!client.connected) {
          // FTPS servers drop the connection when a data transfer is refused; the pool retries on a fresh one.
          client = c.make();
          await client.connect();
        }
        await client.mkdirp(`${dir}/gone`);
        await client.upload(src, `${dir}/gone/f.txt`);
        assert.equal((await client.stat(`${dir}/gone/f.txt`))?.size, 1);
        await client.deleteDir(`${dir}/gone`, true);
      } finally {
        await other.close();
      }
    });

    test('write, read, stat and list files (incl. spaces and unicode)', async () => {
      const name = 'hello wörld.txt';
      await client.writeFile(`${dir}/${name}`, Buffer.from('hi there'));
      assert.equal((await client.readFile(`${dir}/${name}`)).toString(), 'hi there');
      const st = await client.stat(`${dir}/${name}`);
      assert.equal(st?.type, 'file');
      assert.equal(st?.size, 8);
      const names = (await client.list(dir)).map((e) => e.name).sort();
      assert.deepEqual(names, ['a', name].sort());
    });

    test('empty files round-trip', async () => {
      await client.writeFile(`${dir}/empty.txt`, Buffer.alloc(0));
      assert.equal((await client.stat(`${dir}/empty.txt`))?.size, 0);
      const local = join(tmp, `empty-${Date.now()}`);
      writeFileSync(local, '');
      await client.upload(local, `${dir}/empty2.txt`);
      assert.equal((await client.stat(`${dir}/empty2.txt`))?.size, 0);
    });

    test('upload and download binary files with progress', async () => {
      const data = randomBytes(300_000);
      const src = join(tmp, `src-${Date.now()}`);
      const dst = join(tmp, `dst-${Date.now()}`);
      writeFileSync(src, data);
      let progressed = 0;
      await client.upload(src, `${dir}/blob.bin`, (b) => (progressed = b));
      assert.equal((await client.stat(`${dir}/blob.bin`))?.size, data.length);
      assert.ok(progressed > 0);
      await client.download(`${dir}/blob.bin`, dst);
      assert.ok(readFileSync(dst).equals(data));
      rmSync(src);
      rmSync(dst);
    });

    test('rename overwrites the target', async () => {
      await client.writeFile(`${dir}/r1.txt`, Buffer.from('one'));
      await client.writeFile(`${dir}/r2.txt`, Buffer.from('two'));
      try {
        await client.rename(`${dir}/r1.txt`, `${dir}/r2.txt`);
      } catch (e) {
        // Plain SFTP rename (no posix-rename extension) and some FTP servers refuse to overwrite.
        assert.ok(e instanceof RemoteError);
        await client.deleteFile(`${dir}/r2.txt`);
        await client.rename(`${dir}/r1.txt`, `${dir}/r2.txt`);
      }
      assert.equal((await client.readFile(`${dir}/r2.txt`)).toString(), 'one');
      assert.equal(await client.stat(`${dir}/r1.txt`), undefined);
    });

    test('chmod and mtime where supported', async () => {
      await client.writeFile(`${dir}/perm.txt`, Buffer.from('x'));
      if (c.chmod) {
        await client.chmod(`${dir}/perm.txt`, 0o600);
        const st = await client.stat(`${dir}/perm.txt`);
        if (st?.mode !== undefined) assert.equal(st.mode & 0o777, 0o600);
      }
      if (client.capabilities.setMtime) {
        const t = Date.UTC(2020, 0, 1, 12, 0, 0);
        await client.setMtime(`${dir}/perm.txt`, t);
        const st = await client.stat(`${dir}/perm.txt`);
        assert.ok(Math.abs((st?.mtime ?? 0) - t) < 2000, `mtime ${st?.mtime}`);
      }
    });

    test('mtime is reported for change detection', async () => {
      const st = await client.stat(`${dir}/perm.txt`);
      if (client.capabilities.reliableMtime) assert.ok((st?.mtime ?? 0) > 0);
    });

    test('delete file and recursive directory', async () => {
      await client.deleteFile(`${dir}/perm.txt`);
      assert.equal(await client.stat(`${dir}/perm.txt`), undefined);
      await client.writeFile(`${dir}/a/b/c/deep.txt`, Buffer.from('deep'));
      await client.deleteDir(`${dir}/a`, true);
      assert.equal(await client.stat(`${dir}/a`), undefined);
    });
  });
}

describe('FTP options', () => {
  test('"Show and process hidden files" off hides dot files; a recursive delete still removes them', async () => {
    await waitForServer(2121);
    const make = (hiddenFiles: boolean) =>
      new FtpClient({ host: '127.0.0.1', port: 2121, username: 'tester', tls: false, allowUntrustedCertificate: false, hiddenFiles }, ctx());
    const all = make(true);
    const visible = make(false);
    await Promise.all([all.connect(), visible.connect()]);
    const dir = `/hidden-${randomBytes(4).toString('hex')}`;
    try {
      await all.mkdirp(`${dir}/.cache`);
      await all.writeFile(`${dir}/.env`, Buffer.from('x'));
      await all.writeFile(`${dir}/index.php`, Buffer.from('x'));
      assert.deepEqual((await all.list(dir)).map((e) => e.name).sort(), ['.cache', '.env', 'index.php']);
      assert.deepEqual((await visible.list(dir)).map((e) => e.name), ['index.php']);
      assert.equal((await visible.stat(`${dir}/.env`))?.type, 'file', 'stat still sees hidden files');
      await visible.deleteDir(dir, true);
      assert.equal(await all.stat(dir), undefined);
    } finally {
      await all.deleteDir(dir, true).catch(() => undefined);
      await Promise.all([all.close(), visible.close()]);
    }
  });

  test('keep-alive sends the configured command', async () => {
    const client = new FtpClient({ host: '127.0.0.1', port: 2121, username: 'tester', tls: false, allowUntrustedCertificate: false, keepAliveCommand: 'PWD' }, ctx());
    await client.connect();
    try {
      await client.keepAlive();
      assert.ok(client.connected);
    } finally {
      await client.close();
    }
  });
});

describe('SFTP sudo', () => {
  const key = () => ctx({ password: undefined, privateKey: readFileSync('test/fixtures/id_ed25519') });

  test('without sudo /root is off limits; with it the session runs as root', async () => {
    await waitForServer(2223);
    const plain = new SftpClient(sudoServer, key());
    await plain.connect();
    try {
      await assert.rejects(plain.list('/root'), (e: unknown) => e instanceof RemoteError && e.code === 'Permission');
    } finally {
      await plain.close();
    }
    const sudo = new SftpClient({ ...sudoServer, sftpCommand: sudoSftpCommand() }, key());
    await sudo.connect();
    try {
      assert.ok(Array.isArray(await sudo.list('/root')));
    } finally {
      await sudo.close();
    }
  });

  test('a wrong sftp-server path fails with an explanation', async () => {
    const client = new SftpClient({ ...sudoServer, sftpCommand: sudoSftpCommand('/nope/sftp-server') }, key());
    await assert.rejects(client.connect(), (e: unknown) => e instanceof RemoteError && /passwordless sudo/.test(e.message));
  });
});

describe('security', () => {
  test('SFTP refuses connection when the host key is rejected', async () => {
    await waitForServer(2222);
    const client = new SftpClient(
      { host: '127.0.0.1', port: 2222, username: 'tester', keepAliveSeconds: 0, useAgent: false, tryKeyboard: false },
      ctx({ verifyHostKey: async () => false }),
    );
    await assert.rejects(client.connect(), (e: unknown) => e instanceof RemoteError && e.code === 'HostKey');
  });

  test('SFTP wrong password is an Auth error', async () => {
    const client = new SftpClient(
      { host: '127.0.0.1', port: 2222, username: 'tester', keepAliveSeconds: 0, useAgent: false, tryKeyboard: false },
      ctx({ password: 'wrong' }),
    );
    await assert.rejects(client.connect(), (e: unknown) => e instanceof RemoteError && e.code === 'Auth');
  });

  test('FTPS rejects a self-signed certificate unless explicitly allowed', async () => {
    await waitForServer(2121);
    let asked = false;
    const client = new FtpClient(
      { host: '127.0.0.1', port: 2121, username: 'tester', tls: 'explicit', allowUntrustedCertificate: false },
      ctx({ verifyCertificate: async () => ((asked = true), true) }),
    );
    await assert.rejects(client.connect(), (e: unknown) => e instanceof RemoteError && e.code === 'Certificate');
    assert.equal(asked, false, 'must not even ask when untrusted certificates are not allowed');
  });

  test('FTPS: user declining the certificate aborts before login', async () => {
    const client = new FtpClient(
      { host: '127.0.0.1', port: 2121, username: 'tester', tls: 'explicit', allowUntrustedCertificate: true },
      ctx({ verifyCertificate: async () => false }),
    );
    await assert.rejects(client.connect(), (e: unknown) => e instanceof RemoteError && e.code === 'Certificate');
  });

  test('FTP wrong password is an Auth error', async () => {
    const client = new FtpClient({ host: '127.0.0.1', port: 2121, username: 'tester', tls: false, allowUntrustedCertificate: false }, ctx({ password: 'wrong' }));
    await assert.rejects(client.connect(), (e: unknown) => e instanceof RemoteError && e.code === 'Auth');
  });

  test('WebDAV wrong password is an Auth error', async () => {
    await waitForServer(8080);
    const client = new WebDavClient({ url: 'http://127.0.0.1:8080', username: 'tester', auth: 'basic', allowUntrustedCertificate: false }, ctx({ password: 'wrong' }));
    await assert.rejects(client.connect(), (e: unknown) => e instanceof RemoteError && e.code === 'Auth');
  });
});
