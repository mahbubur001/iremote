import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createServer as createNetServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { createSecureContext, createServer as createTlsServer, TLSSocket } from 'node:tls';
import { FtpClient } from '../../src/protocol/FtpClient';

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** Minimal FTP server that only does active mode (PORT / EPRT), optionally with implicit TLS. */
const activeOnlyServer = async (cert?: { key: Buffer; cert: Buffer }) => {
  const sockets = new Set<Socket>();
  const files = new Map<string, Buffer>([['hello.txt', Buffer.from('hi')]]);
  const commands: string[] = [];
  const onClient = (s: Socket) => {
    sockets.add(s);
    s.on('error', () => undefined);
    const reply = (line: string) => s.write(`${line}\r\n`);
    let target: { host: string; port: number } | undefined;
    const openData = async (): Promise<Socket> => {
      const raw = connect(target!.port, target!.host);
      sockets.add(raw);
      await new Promise((r) => raw.once('connect', r));
      if (!cert) return raw;
      const tls = new TLSSocket(raw, { isServer: true, secureContext: createSecureContext(cert) });
      sockets.add(tls);
      await new Promise((r) => tls.once('secure', r));
      return tls;
    };
    reply('220 active only');
    let buf = '';
    s.on('data', async (chunk) => {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [cmd, ...rest] = line.split(' ');
        const arg = rest.join(' ');
        commands.push(cmd.toUpperCase());
        switch (cmd.toUpperCase()) {
          case 'USER':
            reply('331 password');
            break;
          case 'PASS':
            reply('230 ok');
            break;
          case 'PWD':
            reply('257 "/"');
            break;
          case 'EPSV':
          case 'PASV':
            reply('502 passive mode disabled');
            break;
          case 'PORT': {
            const n = arg.split(',').map(Number);
            target = { host: n.slice(0, 4).join('.'), port: n[4] * 256 + n[5] };
            reply('200 PORT ok');
            break;
          }
          case 'EPRT': {
            const [, , host, port] = arg.split('|');
            target = { host, port: Number(port) };
            reply('200 EPRT ok');
            break;
          }
          case 'LIST': {
            const data = await openData();
            reply('150 here it comes');
            const listing = [...files].map(([name, b]) => `-rw-r--r-- 1 u g ${b.length} Jan 01 2026 ${name}`).join('\r\n');
            data.end(`${listing}\r\n`, () => reply('226 done'));
            break;
          }
          case 'STOR': {
            const data = await openData();
            reply('150 send it');
            const parts: Buffer[] = [];
            data.on('data', (d: Buffer) => parts.push(d));
            data.on('end', () => {
              files.set(arg.replace(/^\//, ''), Buffer.concat(parts));
              data.end();
              reply('226 stored');
            });
            break;
          }
          case 'TYPE':
          case 'STRU':
          case 'OPTS':
          case 'PBSZ':
          case 'PROT':
            reply('200 ok');
            break;
          default:
            reply('502 not implemented');
        }
      }
    });
  };
  const server: Server = cert ? createTlsServer(cert, onClient) : createNetServer(onClient);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    files,
    commands,
    close: () => {
      sockets.forEach((x) => x.destroy());
      server.close();
    },
  };
};

const exercise = async (tls: false | 'implicit', cert?: { key: Buffer; cert: Buffer }) => {
  const server = await activeOnlyServer(cert);
  const client = new FtpClient(
    { host: '127.0.0.1', port: server.port, username: 'u', tls, allowUntrustedCertificate: true, passive: false },
    { timeoutMs: 5000, password: 'p', verifyCertificate: async () => true },
  );
  try {
    await client.connect();
    assert.deepEqual((await client.list('/')).map((e) => e.name), ['hello.txt']);
    const local = join(mkdtempSync(join(tmpdir(), 'iremote-active-')), 'up.txt');
    writeFileSync(local, 'uploaded in active mode');
    await client.upload(local, '/up.txt');
    assert.equal(server.files.get('up.txt')?.toString(), 'uploaded in active mode');
    assert.ok(server.commands.includes('PORT') || server.commands.includes('EPRT'));
    assert.ok(!server.commands.includes('EPSV') && !server.commands.includes('PASV'));
  } finally {
    await client.close();
    server.close();
  }
};

test('FTP active mode lists and uploads through PORT', () => exercise(false));

test('FTPS active mode wraps the server-initiated data connection in TLS', { skip: !hasOpenssl && 'openssl not found' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iremote-active-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k'), '-out', join(dir, 'c'), '-days', '2', '-subj', '/CN=t'], { stdio: 'ignore' });
  await exercise('implicit', { key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')) });
});
