import type { RemoteStat } from '../protocol/types';
import type { SyncRecord } from './StateCache';

export type SyncState = 'same' | 'localOnly' | 'remoteOnly' | 'localNewer' | 'remoteNewer' | 'conflict';
export type SyncAction = 'upload' | 'download' | 'deleteRemote' | 'deleteLocal' | 'skip';

export interface LocalStat {
  size: number;
  mtime: number;
}

/** Size and mtime tolerances: FTP/SFTP report whole seconds. */
export const sameTime = (a: number, b: number) => Math.abs(a - b) < 2000;

/** The local file still matches the state recorded after the last transfer. */
export const localUnchanged = (local: LocalStat, record: SyncRecord): boolean =>
  local.size === record.localSize && sameTime(local.mtime, record.localMtime);

/** The remote file still matches the state recorded after the last transfer. */
export const remoteUnchanged = (remote: RemoteStat, record: SyncRecord): boolean => {
  const timeKnown = remote.mtime > 0 && record.remoteMtime > 0;
  return remote.size === record.remoteSize && (!timeKnown || sameTime(remote.mtime, record.remoteMtime));
};

export const defaultAction = (state: SyncState): SyncAction => {
  switch (state) {
    case 'localOnly':
    case 'localNewer':
      return 'upload';
    case 'remoteOnly':
    case 'remoteNewer':
      return 'download';
    case 'same':
    case 'conflict':
      return 'skip';
  }
};

/** Pure classification of one file pair; exported for unit tests. */
export const classify = (local: LocalStat | undefined, remote: RemoteStat | undefined, record: SyncRecord | undefined): SyncState => {
  if (local && !remote) return 'localOnly';
  if (!local && remote) return 'remoteOnly';
  if (!local || !remote) return 'same';
  if (record) {
    const localChanged = !localUnchanged(local, record);
    const remoteChanged = !remoteUnchanged(remote, record);
    if (!localChanged && !remoteChanged) return 'same';
    if (localChanged && !remoteChanged) return 'localNewer';
    if (!localChanged && remoteChanged) return 'remoteNewer';
    return 'conflict';
  }
  if (remote.mtime === 0) return local.size === remote.size ? 'same' : 'conflict';
  if (local.size === remote.size && sameTime(local.mtime, remote.mtime)) return 'same';
  if (local.mtime > remote.mtime + 2000) return 'localNewer';
  if (remote.mtime > local.mtime + 2000) return 'remoteNewer';
  return 'conflict';
};

/**
 * The action Sync proposes. A file that was transferred before and now exists on one side only was deleted on the
 * other side: when the remaining copy is unchanged since that transfer, the delete is propagated instead of bringing
 * the file back. If the remaining copy changed since, it is offered for transfer as usual.
 */
export const suggestAction = (
  state: SyncState,
  local: LocalStat | undefined,
  remote: RemoteStat | undefined,
  record: SyncRecord | undefined,
  overwriteUpToDate: boolean,
): SyncAction => {
  if (state === 'same') return overwriteUpToDate ? 'upload' : 'skip';
  if (record && state === 'remoteOnly' && remote && remoteUnchanged(remote, record)) return 'deleteRemote';
  if (record && state === 'localOnly' && local && localUnchanged(local, record)) return 'deleteLocal';
  return defaultAction(state);
};
