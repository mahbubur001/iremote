/** Mode helpers for the Change Permissions dialog (no DOM, so unit tests can import them). */

/** Parses "644" / "0755" / "1777"; undefined unless it is 3 or 4 octal digits. */
export function parseOctal(text: string): number | undefined {
  const t = text.trim();
  return /^[0-7]{3,4}$/.test(t) ? parseInt(t, 8) : undefined;
}

/** "600", or four digits when setuid/setgid/sticky bits are set ("1777"). */
export function toOctal(mode: number): string {
  const m = mode & 0o7777;
  return m.toString(8).padStart(m > 0o777 ? 4 : 3, '0');
}

/** Bit for a grid cell: row 0..2 = owner/group/others, col 0..2 = read/write/execute. */
export const bit = (row: number, col: number): number => 1 << ((2 - row) * 3 + (2 - col));

/** A row or column header button: sets every bit of the line, or clears them all when they are all set already. */
export function toggleLine(mode: number, cells: number[]): number {
  const mask = cells.reduce((a, b) => a | b, 0);
  return (mode & mask) === mask ? mode & ~mask : mode | mask;
}
