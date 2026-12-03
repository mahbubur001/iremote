import type { GlobalServer } from './schema';

const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, val: unknown) =>
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : val,
  );

/**
 * Merges the global servers edited in one settings dialog into the list currently on disk. Only servers the dialog
 * added, changed or removed (compared with what it was opened with) are touched, so servers added or edited by
 * another VS Code window or by Neovim in the meantime survive, and a dialog that showed no servers changes nothing.
 */
export const mergeGlobalServers = (onDisk: readonly GlobalServer[], opened: readonly GlobalServer[], edited: readonly GlobalServer[]): GlobalServer[] => {
  const openedById = new Map(opened.map((s) => [s.id, s]));
  const editedById = new Map(edited.map((s) => [s.id, s]));
  const removed = new Set(opened.filter((s) => !editedById.has(s.id)).map((s) => s.id));
  const changed = new Map(
    edited.filter((s) => {
      const before = openedById.get(s.id);
      return !before || stable(before) !== stable(s);
    }).map((s) => [s.id, s]),
  );
  const result = onDisk.filter((s) => !removed.has(s.id)).map((s) => changed.get(s.id) ?? s);
  for (const s of changed.values()) if (!onDisk.some((d) => d.id === s.id)) result.push(s);
  return result;
};
