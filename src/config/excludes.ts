import { posix, win32 } from 'node:path';
import type { ProjectConfigFile } from './schema';

export type ExcludeKind = 'excludedLocal' | 'excludedRemote';

/**
 * PhpStorm "Deployment | Exclude Path / Include Path": returns a copy of the project config with `entry` added to or
 * removed from a server's excluded local or remote paths. Global servers keep their excluded paths per project, in
 * `globalServerData`. `same` decides whether an existing entry denotes the same path (local entries may be relative).
 */
export const editExcluded = (
  config: ProjectConfigFile,
  server: { id: string; global: boolean },
  kind: ExcludeKind,
  entry: string,
  include: boolean,
  same: (existing: string) => boolean = (e) => e === entry,
): ProjectConfigFile => {
  const apply = (list: string[]) => {
    const rest = list.filter((e) => !same(e));
    return include ? rest : [...rest, entry];
  };
  if (!server.global) {
    return { ...config, servers: config.servers.map((s) => (s.id === server.id ? { ...s, [kind]: apply(s[kind]) } : s)) };
  }
  const data = config.globalServerData?.[server.id] ?? { mappings: [], excludedLocal: [], excludedRemote: [] };
  return { ...config, globalServerData: { ...config.globalServerData, [server.id]: { ...data, [kind]: apply(data[kind]) } } };
};

/** Local path as stored in excluded paths: relative to the project root with "/" when inside it, else absolute. */
export const localExcludeEntry = (root: string, path: string, platform: NodeJS.Platform = process.platform): string => {
  const p = platform === 'win32' ? win32 : posix;
  const rel = p.relative(root, path);
  return rel && !rel.startsWith('..') && !p.isAbsolute(rel) ? rel.split(p.sep).join('/') : path;
};

/** Absolute local path of an excluded-path entry. */
export const resolveLocalExclude = (root: string, entry: string, platform: NodeJS.Platform = process.platform): string => {
  const p = platform === 'win32' ? win32 : posix;
  return p.isAbsolute(entry) ? p.normalize(entry) : p.resolve(root, entry);
};
