import { isAbsolute, relative } from 'node:path';
import type { ServerConfig } from './schema';

/**
 * PhpStorm's "In place" server: the project already sits in the web server's document root, so nothing is copied.
 * It is resolved as a local folder rooted at the project, each mapping deploying a folder onto itself; the mappings'
 * web paths serve Open in Browser and Copy Web URL. Transfers to it are skipped (see Deployer).
 */
export const resolveInPlace = <T extends ServerConfig>(server: T, projectRoot: string): T => {
  if (server.type !== 'inplace') return server;
  const slash = (p: string) => p.split('\\').join('/');
  const mappings = server.mappings.map((m) => {
    const rel = isAbsolute(m.local) ? relative(projectRoot, m.local) : m.local;
    const inside = !rel.startsWith('..') && !isAbsolute(rel);
    return { ...m, remote: inside ? `/${slash(rel).replace(/^\.?\/?/, '')}` : m.remote };
  });
  return { ...server, host: '', rootPath: slash(projectRoot), mappings };
};

export const isInPlace = (server: Pick<ServerConfig, 'type'>): boolean => server.type === 'inplace';
