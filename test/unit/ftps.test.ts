import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type TLSSocket } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { FtpClient } from '../../src/protocol/FtpClient';
import { ServerManager, type ServerSource } from '../../src/core/ServerManager';
import type { CredentialProvider } from '../../src/config/CredentialProvider';
import type { ServerConfig } from '../../src/config/schema';
import { Emitter } from '../../src/util/emitter';
import { isRemoteError } from '../../src/protocol/types';

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const selfSigned = (dir: string, name: string) => {
  const key = join(dir, `${name}.key`);
  const cert = join(dir, `${name}.crt`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', `/CN=${name}`], {
    stdio: 'ignore',
  });
  return { key: readFileSync(key), cert: readFileSync(cert) };
};

/** Minimal implicit-FTPS server: enough of the protocol for login and one passive LIST. */
const fakeFtps = async (control: { key: Buffer; cert: Buffer }, data: { key: Buffer; cert: Buffer }) => {
  let pendingData: TLSSocket | undefined;
  const sockets = new Set<TLSSocket>();
  const dataServer = createServer(data, (s) => {
    sockets.add(s);
    pendingData = s;
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => dataServer.listen(0, '127.0.0.1', r));
  const dataPort = (dataServer.address() as AddressInfo).port;
  const server = createServer(control, (s) => {
    sockets.add(s);
    s.on('error', () => undefined);
    const reply = (line: string) => s.write(`${line}\r\n`);
    reply('220 fake');
    let buf = '';
    s.on('data', (chunk) => {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const cmd = line.split(' ')[0].toUpperCase();
        if (cmd === 'USER') reply('331 password');
        else if (cmd === 'PASS') reply('230 ok');
        else if (cmd === 'PWD') reply('257 "/"');
        else if (cmd === 'EPSV') reply(`229 Entering Extended Passive Mode (|||${dataPort}|)`);
        else if (cmd === 'LIST') {
          reply('150 listing');
          const send = () => {
            if (s.destroyed) return;
            if (!pendingData) return void setTimeout(send, 10);
            pendingData.end('-rw-r--r-- 1 u g 5 Jan 01 2026 a.txt\r\n', () => reply('226 done'));
            pendingData = undefined;
          };
          send();
        } else if (['TYPE', 'STRU', 'OPTS', 'PBSZ', 'PROT'].includes(cmd)) reply('200 ok');
        else reply('502 not implemented');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      sockets.forEach((s) => s.destroy());
      server.close();
      dataServer.close();
    },
  };
};

test('FTPS refuses a data connection whose certificate differs from the accepted control certificate', { skip: !hasOpenssl && 'openssl not found' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iremote-ftps-'));
  const real = selfSigned(dir, 'real');
  const intruder = selfSigned(dir, 'intruder');
  const connect = async (port: number) => {
    const client = new FtpClient(
      { host: '127.0.0.1', port, username: 'u', tls: 'implicit', allowUntrustedCertificate: true },
      { timeoutMs: 5000, password: 'p', verifyCertificate: async () => true },
    );
    await client.connect();
    return client;
  };

  const good = await fakeFtps(real, real);
  try {
    const client = await connect(good.port);
    assert.deepEqual((await client.list('/')).map((e) => e.name), ['a.txt']);
    await client.close();
  } finally {
    good.close();
  }

  const mitm = await fakeFtps(real, intruder);
  try {
    const client = await connect(mitm.port);
    await assert.rejects(client.list('/'), (e) => isRemoteError(e, 'Certificate'));
    await client.close();
  } finally {
    mitm.close();
  }
});

test('"Accept and Remember" pins the certificate without cancelling the operation that asked', { skip: !hasOpenssl && 'openssl not found' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iremote-ftps-'));
  const cert = selfSigned(dir, 'real');
  const ftps = await fakeFtps(cert, cert);
  const changed = new Emitter<void>();
  let server: ServerConfig = {
    id: 'ftps',
    name: 'FTPS',
    type: 'ftps-implicit',
    host: '127.0.0.1',
    port: ftps.port,
    username: 'u',
    rootPath: '/',
    allowUntrustedCertificate: true,
    mappings: [],
    excludedLocal: [],
    excludedRemote: [],
  };
  const source: ServerSource = {
    uniqueServers: () => [server],
    findServer: (id) => (id === server.id ? server : undefined),
    onDidChange: changed.event,
    pinCertificate: async (_id, fingerprint) => {
      server = { ...server, trustedCertificateFingerprint: fingerprint };
      changed.fire();
    },
  };
  let asked = 0;
  const credentials = {
    getStored: async () => 'p',
    obtain: async () => 'p',
    forgetSession: () => undefined,
    offerToSave: async () => undefined,
    verifyCertificate: async () => (asked++, 'remember' as const),
  } as unknown as CredentialProvider;
  const manager = new ServerManager(source, credentials, () => ({ timeoutMs: 5000, idleCloseMs: 60_000 }));
  try {
    const names = await manager.pool(server).use(async (c) => (await c.list('/')).map((e) => e.name));
    assert.deepEqual(names, ['a.txt']);
    assert.equal(asked, 1);
    assert.ok(server.trustedCertificateFingerprint);
    // A later connection uses the saved pin without asking again.
    await manager.disconnect();
    await manager.pool(server).use((c) => c.list('/'));
    assert.equal(asked, 1);
  } finally {
    await manager.disconnect();
    ftps.close();
  }
});
