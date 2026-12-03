import { EventEmitter } from 'node:events';
import { RemoteError, errorMessage, type ProgressFn, type RemoteClient } from '../protocol/types';
import type { ConnectionPool } from './ConnectionPool';

export type TaskKind = 'upload' | 'download' | 'delete' | 'mkdir' | 'rename' | 'chmod' | 'copy';
export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface TaskInfo {
  id: number;
  kind: TaskKind;
  serverId: string;
  serverName: string;
  /** Human-readable source (local path for uploads, remote for downloads). */
  source: string;
  /** Human-readable destination. */
  target: string;
  status: TaskStatus;
  bytes: number;
  total: number;
  error?: string;
  queuedAt: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface TaskSpec {
  kind: TaskKind;
  serverId: string;
  serverName: string;
  source: string;
  target: string;
  /** Tasks sharing a key run strictly in order; queued uploads with the same key are coalesced. */
  key: string;
  run: (client: RemoteClient, progress: ProgressFn) => Promise<void>;
  /** Stops a running task that doesn't go through its connection (e.g. an rsync process) when it is cancelled. */
  abort?: () => void;
}

interface Task {
  info: TaskInfo;
  spec: TaskSpec;
  resolve: () => void;
  reject: (e: unknown) => void;
  promise: Promise<void>;
}

export interface QueueEvents {
  changed: [TaskInfo];
  idle: [];
}

const MAX_HISTORY = 500;

/** FIFO with O(1) push and shift (folder uploads queue tens of thousands of tasks). */
class Fifo<T> {
  private items: T[] = [];
  private head = 0;

  get length(): number {
    return this.items.length - this.head;
  }

  push(item: T): void {
    this.items.push(item);
  }

  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const item = this.items[this.head++];
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }
}

/**
 * Runs transfers per server with limited concurrency. Tasks with the same key wait in a per-key FIFO; only the head of
 * a key whose previous task finished is "ready" (listed per server), so adding and starting tasks never scans the queue.
 */
export class TransferQueue extends EventEmitter<QueueEvents> {
  private nextId = 1;
  /** Queued (not yet started) tasks per key, in order. */
  private readonly waiting = new Map<string, Task[]>();
  /** Per server: queued tasks at the head of their key while no task of that key runs. */
  private ready = new Map<string, Fifo<Task>>();
  private readonly running = new Set<Task>();
  private readonly runningKeys = new Set<string>();
  private readonly runningPerServer = new Map<string, number>();
  private queuedCount = 0;
  private history: TaskInfo[] = [];
  private cancelledServers = new Set<string>();

  constructor(
    private readonly getPool: (serverId: string) => ConnectionPool,
    private readonly getConcurrency: (serverId: string) => number,
  ) {
    super();
  }

  get tasks(): readonly TaskInfo[] {
    return this.history;
  }

  get pendingCount(): number {
    return this.queuedCount + this.running.size;
  }

  enqueue(spec: TaskSpec): Promise<void> {
    const sameKey = this.waiting.get(spec.key);
    if (spec.kind === 'upload' || spec.kind === 'download') {
      // A newer save of the same file supersedes the queued one; both callers wait for the same transfer. Only the last
      // queued task of the key may absorb it: merging into an earlier one would move it ahead of a later delete/rename.
      const last = sameKey?.[sameKey.length - 1];
      if (last && last.spec.kind === spec.kind) {
        last.spec = spec;
        return last.promise;
      }
    }
    let resolve!: () => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const info: TaskInfo = {
      id: this.nextId++,
      kind: spec.kind,
      serverId: spec.serverId,
      serverName: spec.serverName,
      source: spec.source,
      target: spec.target,
      status: 'queued',
      bytes: 0,
      total: 0,
      queuedAt: Date.now(),
    };
    const task: Task = { info, spec, resolve, reject, promise };
    this.cancelledServers.delete(spec.serverId);
    if (sameKey) sameKey.push(task);
    else this.waiting.set(spec.key, [task]);
    this.queuedCount++;
    if (!sameKey && !this.runningKeys.has(spec.key)) this.readyFor(spec.serverId).push(task);
    this.history.unshift(info);
    if (this.history.length > MAX_HISTORY) this.history.length = MAX_HISTORY;
    this.emit('changed', info);
    this.pump();
    return promise;
  }

  private readyFor(serverId: string): Fifo<Task> {
    let fifo = this.ready.get(serverId);
    if (!fifo) this.ready.set(serverId, (fifo = new Fifo()));
    return fifo;
  }

  private pump(): void {
    for (const [serverId, fifo] of this.ready) {
      const limit = Math.max(1, this.getConcurrency(serverId));
      while (fifo.length > 0 && (this.runningPerServer.get(serverId) ?? 0) < limit) this.start(fifo.shift()!);
      if (fifo.length === 0) this.ready.delete(serverId);
    }
    if (this.queuedCount === 0 && this.running.size === 0) this.emit('idle');
  }

  private start(task: Task): void {
    const { key, serverId } = task.spec;
    const list = this.waiting.get(key)!;
    list.shift(); // The ready task is always the head of its key.
    if (list.length === 0) this.waiting.delete(key);
    this.queuedCount--;
    this.running.add(task);
    this.runningKeys.add(key);
    this.runningPerServer.set(serverId, (this.runningPerServer.get(serverId) ?? 0) + 1);
    void this.execute(task);
  }

  private finish(task: Task): void {
    const { key, serverId } = task.spec;
    this.running.delete(task);
    this.runningKeys.delete(key);
    this.runningPerServer.set(serverId, (this.runningPerServer.get(serverId) ?? 1) - 1);
    const next = this.waiting.get(key)?.[0];
    if (next) this.readyFor(next.spec.serverId).push(next);
  }

  private async execute(task: Task): Promise<void> {
    const { info } = task;
    info.status = 'running';
    info.startedAt = Date.now();
    this.emit('changed', info);
    let lastEmit = 0;
    const progress: ProgressFn = (bytes, total) => {
      info.bytes = bytes;
      info.total = total;
      const now = Date.now();
      if (now - lastEmit > 200) {
        lastEmit = now;
        this.emit('changed', info);
      }
    };
    try {
      await this.getPool(task.spec.serverId).use((client) => task.spec.run(client, progress));
      info.status = 'done';
      task.resolve();
    } catch (e) {
      const cancelled = this.cancelledServers.has(task.spec.serverId) || (e instanceof RemoteError && e.code === 'Cancelled');
      info.status = cancelled ? 'cancelled' : 'failed';
      info.error = cancelled ? 'Cancelled' : errorMessage(e);
      task.reject(cancelled ? new RemoteError('Cancelled', 'Transfer cancelled.', info.target, e) : e);
    } finally {
      info.finishedAt = Date.now();
      this.finish(task);
      this.emit('changed', info);
      this.pump();
    }
  }

  /** Cancels queued tasks and aborts in-flight transfers by dropping their connections. */
  async cancel(serverId?: string): Promise<void> {
    const match = (t: Task) => serverId === undefined || t.spec.serverId === serverId;
    for (const [key, list] of this.waiting) {
      const keep = list.filter((t) => !match(t));
      for (const task of list.filter(match)) {
        this.queuedCount--;
        task.info.status = 'cancelled';
        task.info.error = 'Cancelled';
        task.info.finishedAt = Date.now();
        task.reject(new RemoteError('Cancelled', 'Transfer cancelled.', task.info.target));
        this.emit('changed', task.info);
      }
      if (keep.length) this.waiting.set(key, keep);
      else this.waiting.delete(key);
    }
    // Rebuild the ready lists from the remaining heads, in queue order.
    const heads = [...this.waiting].filter(([key]) => !this.runningKeys.has(key)).map(([, list]) => list[0]);
    this.ready = new Map();
    for (const task of heads.sort((a, b) => a.info.id - b.info.id)) this.readyFor(task.spec.serverId).push(task);
    for (const task of [...this.running].filter(match)) task.spec.abort?.();
    const servers = new Set([...this.running].filter(match).map((t) => t.spec.serverId));
    for (const id of servers) {
      this.cancelledServers.add(id);
      await this.getPool(id).closeAll();
    }
    this.pump();
  }

  clearFinished(): void {
    this.history = this.history.filter((t) => t.status === 'queued' || t.status === 'running');
    this.emit('idle');
  }
}
