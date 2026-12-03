import { Duplex } from 'node:stream';
import { createServer, isIPv6, type AddressInfo, type Socket } from 'node:net';
import { connect as tlsConnect, TLSSocket } from 'node:tls';
import type { FTPContext as FtpContext, FTPResponse } from 'basic-ftp';

const plainAddress = (a: string | undefined): string => (a ?? '').replace(/^::ffff:/, '');

/**
 * Stands in for the data connection of an active-mode transfer. basic-ftp expects `ftp.dataSocket` to exist when the
 * transfer command is answered, but in active mode the server only connects after receiving that command. Writes are
 * held until the real connection arrives, then everything is forwarded; the socket-like members basic-ftp reads
 * (byte counters, addresses, timeouts, TLS state and events) are delegated.
 */
export class ActiveDataSocket extends Duplex {
  private real?: Socket | TLSSocket;
  private readonly held: { chunk: Buffer; encoding: BufferEncoding; callback: (e?: Error | null) => void }[] = [];
  private heldFinal?: (e?: Error | null) => void;
  private timeoutMs = 0;

  constructor(
    readonly secure: boolean,
    private readonly onDestroy: () => void,
  ) {
    super();
    // basic-ftp waits for 'secureConnect' only when the socket has getCipher (see its uploadFrom).
    if (secure) {
      Object.assign(this, {
        getCipher: () => (this.real as TLSSocket | undefined)?.getCipher(),
        getProtocol: () => (this.real as TLSSocket | undefined)?.getProtocol() ?? null,
      });
    }
  }

  get bytesRead(): number {
    return this.real?.bytesRead ?? 0;
  }

  get bytesWritten(): number {
    return this.real?.bytesWritten ?? 0;
  }

  get remoteAddress(): string | undefined {
    return this.real?.remoteAddress;
  }

  get remotePort(): number | undefined {
    return this.real?.remotePort;
  }

  get remoteFamily(): string | undefined {
    return this.real?.remoteFamily;
  }

  setTimeout(ms: number): this {
    this.timeoutMs = ms;
    this.real?.setTimeout(ms);
    return this;
  }

  attach(socket: Socket | TLSSocket): void {
    this.real = socket;
    socket.setTimeout(this.timeoutMs);
    socket.on('timeout', () => this.emit('timeout'));
    socket.on('data', (d: Buffer) => {
      if (!this.push(d)) socket.pause();
    });
    socket.on('end', () => this.push(null));
    socket.on('error', (e) => this.destroy(e));
    if (socket instanceof TLSSocket) {
      socket.once('secureConnect', () => this.emit('secureConnect'));
      socket.on('session', (s) => this.emit('session', s));
    }
    for (const w of this.held.splice(0)) socket.write(w.chunk, w.encoding, w.callback);
    if (this.heldFinal) socket.end(this.heldFinal);
  }

  override _write(chunk: Buffer, encoding: BufferEncoding, callback: (e?: Error | null) => void): void {
    if (this.real) this.real.write(chunk, encoding, callback);
    else this.held.push({ chunk, encoding, callback });
  }

  override _final(callback: (e?: Error | null) => void): void {
    if (this.real) this.real.end(callback);
    else this.heldFinal = callback;
  }

  override _read(): void {
    this.real?.resume();
  }

  override _destroy(error: Error | null, callback: (e?: Error | null) => void): void {
    this.real?.destroy();
    this.onDestroy();
    callback(error);
  }
}

/**
 * basic-ftp transfer strategy for active mode (PORT / EPRT): listens on the control connection's local address, tells
 * the server where to connect and installs an ActiveDataSocket. Only a connection from the server's own address is
 * accepted. For FTPS the accepted connection is wrapped as a TLS client (resuming the control session) and must pass
 * `checkTls` before any data moves.
 */
export const enterActiveMode = async (ftp: FtpContext, checkTls: (socket: TLSSocket) => void): Promise<FTPResponse> => {
  const control = ftp.socket;
  const local = plainAddress(control.localAddress);
  const peer = plainAddress(control.remoteAddress);
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, local, () => resolve());
  });
  const port = (listener.address() as AddressInfo).port;
  const secure = control instanceof TLSSocket;
  const timer = setTimeout(() => data.destroy(new Error(`The server did not open the active-mode data connection to ${local}:${port}.`)), ftp.timeout || 30_000);
  timer.unref();
  const data = new ActiveDataSocket(secure, () => {
    clearTimeout(timer);
    listener.close();
  });
  listener.on('connection', (raw) => {
    if (plainAddress(raw.remoteAddress) !== peer) {
      raw.destroy(); // Somebody else raced the server to our port.
      return;
    }
    clearTimeout(timer);
    listener.close();
    if (!secure) return data.attach(raw);
    const tls = tlsConnect({ ...ftp.tlsOptions, socket: raw, session: ftp.tlsSessionStore ?? (control as TLSSocket).getSession() });
    tls.on('session', (s: Buffer) => (ftp.tlsSessionStore = s));
    tls.once('secureConnect', () => {
      try {
        checkTls(tls);
      } catch (e) {
        data.destroy(e as Error);
      }
    });
    data.attach(tls);
  });
  ftp.dataSocket = data as unknown as Socket;
  const command = isIPv6(local) ? `EPRT |2|${local}|${port}|` : `PORT ${local.split('.').join(',')},${port >> 8},${port & 255}`;
  return ftp.request(command);
};
