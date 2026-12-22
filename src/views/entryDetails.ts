import type { RemoteStat } from '../protocol/types';

/** PhpStorm's Remote Host view options: extra columns shown after each entry's name, and details on hover. */
export interface DetailOptions {
  size: boolean;
  date: boolean;
  permissions: boolean;
  /** A details card (paths, size, date, permissions) when the pointer rests on a row. Off by default. */
  tooltips: boolean;
  /** PhpStorm "Highlight Symlinks": links in italics with their target. On by default. */
  symlinks: boolean;
  /** PhpStorm "Highlight Mappings": mapping roots tinted, with the local folder they map to. On by default. */
  mappings: boolean;
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** "512 B", "12.3 KB", "4.0 MB" — binary units, like the Neovim Remote Host. */
export function formatSize(bytes: number): string {
  let size = Math.max(0, bytes);
  let i = 0;
  while (size >= 1024 && i < UNITS.length - 1) {
    size /= 1024;
    i++;
  }
  return i === 0 ? `${size} ${UNITS[0]}` : `${size.toFixed(1)} ${UNITS[i]}`;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** "2026-11-08 14:02" in local time; empty when the server did not report a time. */
export function formatDate(mtime: number): string {
  if (!mtime) return '';
  const d = new Date(mtime);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Like PhpStorm's Remote Host: "rw-r--r--", "rwxr-xr-x"; setuid/setgid/sticky shown as s/S, t/T (as in `ls -l`). */
export function formatPermissions(stat: Pick<RemoteStat, 'mode'>): string {
  if (stat.mode === undefined) return '';
  const m = stat.mode;
  const triad = (bits: number, special: boolean, specialChar: string): string => {
    const x = bits & 1;
    const exec = special ? (x ? specialChar : specialChar.toUpperCase()) : x ? 'x' : '-';
    return `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${exec}`;
  };
  return triad((m >> 6) & 7, !!(m & 0o4000), 's') + triad((m >> 3) & 7, !!(m & 0o2000), 's') + triad(m & 7, !!(m & 0o1000), 't');
}
