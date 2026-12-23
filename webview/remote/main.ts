import './style.css';
import { vscode } from '../shared/dom';
import type { RemoteHostToHost, RemoteHostToWebview, RhIcon, RhRow, RhServer, RhState, ServerType } from '../shared/protocol';

// ---- State ---------------------------------------------------------------------------------------

type Listing = { rows?: RhRow[]; error?: string; loading?: boolean; slow?: boolean };
type Edit = { id: number; mode: 'rename' | 'newFile' | 'newFolder'; path: string; value: string; original: string; error?: string; caret?: number; placed?: boolean };

const post = (m: RemoteHostToHost) => vscode.postMessage(m);

let st: RhState | undefined;
let serverId: string | undefined;
let rootPath = '/';
const listings = new Map<string, Listing>();
const waiters = new Map<string, (() => void)[]>();
let open = new Set<string>();
let sel: string[] = [];
let anchor: string | undefined;
let cursor: string | undefined;
let query = '';
let busy = new Set<string>();
let busySummary: string | undefined;
let edit: Edit | undefined;
let dropTarget: string | undefined;
let note: string | undefined;
let noteTimer: ReturnType<typeof setTimeout> | undefined;
let rowIndex: string[] = [];
let rendering = false;

/** Expanded folders per server survive reloads of the view. */
const saved = (vscode.getState() as { open?: Record<string, string[]> } | undefined) ?? {};
const persistOpen = () => {
  if (!serverId) return;
  vscode.setState({ open: { ...saved.open, [serverId]: [...open] } });
  saved.open = { ...saved.open, [serverId]: [...open] };
};

const server = (): RhServer | undefined => st?.servers.find((s) => s.id === st?.current);
const rowOf = (path: string): RhRow | undefined => {
  const parent = parentOf(path);
  return listings.get(parent)?.rows?.find((r) => r.path === path);
};
const parentOf = (p: string) => (p === '/' ? '/' : p.slice(0, p.lastIndexOf('/')) || '/');
const childPath = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const mod = () => (st?.isMac ? '⌘' : 'Ctrl+');

const app = document.getElementById('app')!;

// ---- Icons ---------------------------------------------------------------------------------------

const svg = (body: string, cls = '') => `<svg class="${cls}" viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;
const ICONS = {
  chev: svg('<path d="m6 4 4 4-4 4"/>'),
  chevDown: svg('<path d="m4 6 4 4 4-4"/>'),
  folder: svg('<path d="M1.75 4.25v8a1 1 0 0 0 1 1h10.5a1 1 0 0 0 1-1v-6.5a1 1 0 0 0-1-1H8L6.5 3.25H2.75a1 1 0 0 0-1 1z" class="fill"/>', 'folder'),
  folderOpen: svg('<path d="M1.75 12.25v-8a1 1 0 0 1 1-1H6.5L8 4.75h4.25a1 1 0 0 1 1 1V7"/><path d="M1.9 12.6 3.4 7.6a1 1 0 0 1 1-.7h9.4a.8.8 0 0 1 .77 1L13.3 12.4a1 1 0 0 1-.96.85H2.4" class="fill"/>', 'folder'),
  excluded: svg('<circle cx="8" cy="8" r="5.5"/><path d="m4.2 11.8 7.6-7.6"/>', 'excluded-ico'),
  link: svg('<path d="M6.5 9.5 9.5 6.5"/><path d="M7.2 4.6 8.6 3.2a2.6 2.6 0 0 1 3.7 3.7l-1.4 1.4M8.8 11.4l-1.4 1.4a2.6 2.6 0 0 1-3.7-3.7l1.4-1.4"/>'),
  cloud: svg('<path d="M4.5 12.5h7.25a3 3 0 0 0 .2-6A4.25 4.25 0 0 0 3.8 7.1 2.75 2.75 0 0 0 4.5 12.5z"/>'),
  search: svg('<circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.5 3.5"/>'),
  dots: svg('<circle cx="3.5" cy="8" r="1.1" class="solid"/><circle cx="8" cy="8" r="1.1" class="solid"/><circle cx="12.5" cy="8" r="1.1" class="solid"/>'),
  star: svg('<path d="m8 2 1.8 3.7 4 .5-2.9 2.8.7 4L8 11.1 4.4 13l.7-4L2.2 6.2l4-.5z" class="solid"/>', 'star'),
};
const TYPE_GLYPH: Record<string, string> = {
  sftp: svg('<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75"/><path d="m4.75 6.5 2 1.75-2 1.75M8.5 10h3"/>'),
  ftp: svg('<path d="M5 13V3M2.5 5.5 5 3l2.5 2.5M11 3v10M8.5 10.5 11 13l2.5-2.5"/>'),
  webdav: svg('<circle cx="8" cy="8" r="5.75"/><path d="M2.25 8h11.5M8 2.25a9 9 0 0 1 0 11.5M8 2.25a9 9 0 0 0 0 11.5"/>'),
  local: svg('<path d="M1.75 4.25v8a1 1 0 0 0 1 1h10.5a1 1 0 0 0 1-1v-6.5a1 1 0 0 0-1-1H8L6.5 3.25H2.75a1 1 0 0 0-1 1z"/>'),
  inplace: svg('<path d="M2 7.75 8 2.75l6 5M3.75 6.5v7h8.5v-7M6.75 13.5v-3.75h2.5v3.75"/>'),
};
const family = (t: ServerType) => (t.startsWith('ftp') ? 'ftp' : t);
const TYPE_LABEL: Record<ServerType, string> = { sftp: 'SFTP', ftp: 'FTP', ftps: 'FTPS', 'ftps-implicit': 'FTPS', webdav: 'WebDAV', local: 'Local', inplace: 'In place' };
const typeIcon = (t: ServerType) => `<span class="type fam-${family(t)}">${TYPE_GLYPH[family(t)]}</span>`;

/** IntelliJ-style file icon: a page with a colored type label. */
const FILE_TYPES: Record<string, [string, string]> = {
  php: ['PHP', 'purple'], phtml: ['PHP', 'purple'], js: ['JS', 'yellow'], mjs: ['JS', 'yellow'], cjs: ['JS', 'yellow'], ts: ['TS', 'blue'], tsx: ['TSX', 'blue'], jsx: ['JSX', 'yellow'],
  css: ['CSS', 'blue'], scss: ['SCSS', 'pink'], less: ['LESS', 'blue'], html: ['<>', 'orange'], htm: ['<>', 'orange'], twig: ['TW', 'green'], vue: ['VUE', 'green'],
  json: ['{}', 'yellow'], xml: ['XML', 'orange'], yml: ['YML', 'red'], yaml: ['YML', 'red'], md: ['MD', 'teal'], txt: ['TXT', 'gray'], log: ['LOG', 'gray'], sql: ['SQL', 'teal'],
  png: ['IMG', 'green'], jpg: ['IMG', 'green'], jpeg: ['IMG', 'green'], gif: ['IMG', 'green'], webp: ['IMG', 'green'], svg: ['SVG', 'green'], ico: ['ICO', 'green'],
  zip: ['ZIP', 'orange'], gz: ['GZ', 'orange'], tar: ['TAR', 'orange'], sh: ['SH', 'gray'], py: ['PY', 'blue'], rb: ['RB', 'red'], env: ['ENV', 'gray'], htaccess: ['•••', 'gray'],
  pdf: ['PDF', 'red'], woff: ['FNT', 'gray'], woff2: ['FNT', 'gray'], ttf: ['FNT', 'gray'], lock: ['LCK', 'gray'], ini: ['INI', 'gray'], conf: ['CNF', 'gray'],
};
const fileIcon = (name: string) => {
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  const [label, color] = FILE_TYPES[ext] ?? (ext && ext.length <= 4 ? [ext.toUpperCase(), 'gray'] : ['', 'gray']);
  const w = Math.max(9, label.length * 3.6 + 2.4);
  return `<svg class="file" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.25 1.75h6.5l3 3v9.5h-9.5z" class="fill"/><path d="M9.75 1.75v3h3"/>${
    label ? `<rect x="1" y="8.2" width="${w}" height="6" rx="1.2" class="tag tag-${color}"/><text x="${1 + w / 2}" y="12.6" text-anchor="middle" class="tag-text">${esc(label)}</text>` : ''
  }</svg>`;
};

/** Icons of the active file icon theme received so far (by icon id), and the theme fonts already loaded. */
const themeIcons = new Map<string, RhIcon>();
const fontsLoaded = new Set<string>();
let iconEpoch = -1;
const fontFamily = (id: string) => `iremote-icon-${id.replace(/[^\w-]/g, '_')}`;
const addIcons = (icons?: Record<string, RhIcon>) => {
  for (const [id, def] of Object.entries(icons ?? {})) {
    themeIcons.set(id, def);
    const font = def.font;
    if (font?.src && !fontsLoaded.has(font.id)) {
      fontsLoaded.add(font.id);
      // The CSP allows no inline style sheets: theme fonts are registered through the FontFace API.
      void new FontFace(fontFamily(font.id), `url(${font.src})`)
        .load()
        .then((face) => (document.fonts.add(face), render()))
        .catch(() => undefined);
    }
  }
};
/** The tree arrow: the product icon theme's (font glyph) or VS Code's codicon — a down chevron, turned when closed. */
const twistie = (): string => {
  const t = st?.twistie;
  if (t?.char && t.font) {
    addIcons({ __twistie: t });
    return `<span class="tw-glyph tf" data-font="${esc(t.font.id)}">${esc(t.char)}</span>`;
  }
  return '<span class="tw-glyph codicon codicon-chevron-down"></span>';
};

/** A theme icon, or undefined to use the built-in one. Glyph styles are applied after rendering (CSSOM). */
const themedIcon = (id?: string): string | undefined => {
  const def = id ? themeIcons.get(id) : undefined;
  if (!def) return undefined;
  if (def.src) return `<img class="ti" src="${def.src}" alt="">`;
  if (def.char && def.font) return `<span class="tf" data-font="${esc(def.font.id)}" data-color="${esc(def.color ?? '')}" data-size="${esc(def.size ?? '')}">${esc(def.char)}</span>`;
  return undefined;
};

// ---- Listing -------------------------------------------------------------------------------------

/** Lists a folder; the skeleton appears only if the server takes longer than a moment. */
const list = (path: string) => {
  if (!serverId) return;
  const prev = listings.get(path);
  listings.set(path, { ...prev, loading: true });
  post({ type: 'list', serverId, path });
  setTimeout(() => {
    const l = listings.get(path);
    if (l?.loading && !l.rows) {
      l.slow = true;
      render();
    }
  }, 250);
};

const ensureListed = (path: string): Promise<void> =>
  new Promise((resolve) => {
    const l = listings.get(path);
    if (l?.rows || l?.error) return resolve();
    waiters.set(path, [...(waiters.get(path) ?? []), resolve]);
    if (!l?.loading) list(path);
  });

const toggleOpen = (path: string, force?: boolean) => {
  const isOpen = open.has(path);
  if (force === isOpen) return;
  if (isOpen) {
    open.delete(path);
    // Collapsing a folder that holds the cursor moves it to the folder.
    if (cursor?.startsWith(`${path}/`)) setSelection([path]);
  } else {
    open.add(path);
    if (!listings.get(path)?.rows) list(path);
  }
  persistOpen();
  render();
};

/** Re-lists `path` and the open folders below it (everything when no path), keeping the old rows until the new arrive. */
const invalidate = (path?: string) => {
  for (const key of [...listings.keys()]) {
    const under = !path || key === path || key.startsWith(path === '/' ? '/' : `${path}/`);
    if (!under) continue;
    if (key === rootPath || open.has(key)) list(key);
    else listings.delete(key);
  }
  if (!listings.has(rootPath)) list(rootPath);
};

async function reveal(path: string, expand: boolean) {
  const chain: string[] = [];
  for (let p = parentOf(path); p.length >= rootPath.length && p !== path; p = parentOf(p)) {
    chain.unshift(p);
    if (p === rootPath || p === '/') break;
  }
  for (const p of chain) {
    if (p !== rootPath) open.add(p);
    await ensureListed(p);
  }
  if (expand) {
    open.add(path);
    await ensureListed(path);
  }
  persistOpen();
  setSelection([path]);
  render();
  scrollToCursor();
  (app.querySelector('.tree') as HTMLElement | null)?.focus();
}

// ---- Selection -----------------------------------------------------------------------------------

const setSelection = (paths: string[], cur = paths[paths.length - 1]) => {
  sel = paths;
  cursor = cur;
  if (!paths.length || paths.length === 1) anchor = cur;
  if (serverId) post({ type: 'select', serverId, paths });
};

/** Paths of the rows currently shown, in display order. */
const visibleRows = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const r of listings.get(dir)?.rows ?? []) {
      out.push(r.path);
      if (r.isDir && open.has(r.path)) walk(r.path);
    }
  };
  walk(rootPath);
  return out;
};

const matches = () => (query ? visibleRows().filter((p) => (rowOf(p)?.name ?? '').toLowerCase().includes(query.toLowerCase())) : []);

const scrollToCursor = () => {
  const el = cursor ? app.querySelector(`.row[data-path="${CSS.escape(cursor)}"]`) : null;
  el?.scrollIntoView({ block: 'nearest' });
};

// ---- Rendering -----------------------------------------------------------------------------------

const detailsOn = () => !!st && (st.details.size || st.details.date || st.details.permissions);

const rowHtml = (r: RhRow, depth: number): string => {
  const isOpen = r.isDir && open.has(r.path);
  const listing = listings.get(r.path);
  const leaf = r.isDir && !!listing?.rows && listing.rows.length === 0 && !(edit && edit.mode !== 'rename' && edit.path === r.path);
  const index = rowIndex.push(r.path) - 1;
  const d = st?.details;
  const maproot = !!r.mappingRoot && !!d?.mappings;
  const symlink = r.isLink && !!d?.symlinks;
  const classes = ['row', sel.includes(r.path) ? 'sel' : '', cursor === r.path ? 'cursor' : '', r.state, dropTarget === r.path ? 'drop' : '', r.isDir ? 'dir' : 'file', maproot ? 'maproot' : '', symlink ? 'symlink' : '']
    .filter(Boolean)
    .join(' ');
  const icon =
    r.isDir && r.state === 'excluded'
      ? ICONS.excluded
      : (themedIcon(r.isDir && isOpen ? (r.iconOpen ?? r.icon) : r.icon) ?? (r.isDir ? (isOpen ? ICONS.folderOpen : ICONS.folder) : fileIcon(r.name)));
  let label = esc(r.name);
  if (query) {
    const i = r.name.toLowerCase().indexOf(query.toLowerCase());
    if (i >= 0) label = `${esc(r.name.slice(0, i))}<mark>${esc(r.name.slice(i, i + query.length))}</mark>${esc(r.name.slice(i + query.length))}`;
  }
  const editing = edit?.mode === 'rename' && edit.path === r.path;
  const hints = [
    maproot ? `<span class="maptag" title="Mapped to ${esc(r.mappingLocal ?? r.mappingRoot!)}">${ICONS.link}${esc(r.mappingRoot!)}</span>` : '',
    r.excludedListed ? '<span class="badge excluded-badge">excluded</span>' : '',
    symlink ? `<span class="hint linkto" title="Symbolic link">→ ${esc(r.linkTarget ?? 'link')}</span>` : '',
  ].join('');
  const cols = d
    ? `${d.size ? `<span class="col c-size">${r.size}</span>` : ''}${d.date ? `<span class="col c-date">${esc(r.date)}</span>` : ''}${d.permissions ? `<span class="col c-perm">${esc(r.permissions)}</span>` : ''}`
    : '';
  const html = `<div class="${classes}" id="r${index}" role="treeitem" aria-level="${depth}" aria-selected="${sel.includes(r.path)}" ${r.isDir ? `aria-expanded="${isOpen}"` : ''}
      data-path="${esc(r.path)}" draggable="${editing ? 'false' : 'true'}" data-depth="${depth - 1}">
    <span class="twist ${leaf || !r.isDir ? 'none' : ''}">${r.isDir ? twistie() : ''}</span><span class="ico">${icon}</span>${
      editing ? editorHtml() : `<span class="label">${label}</span>`
    }${hints}${r.changed ? '<span class="changed" title="Changed on the server since your last upload or download"></span>' : ''}${
      busy.has(r.path) ? '<span class="spin" title="Transferring…"></span>' : ''
    }<span class="grow"></span>${cols}</div>`;
  const parts = [html];
  if (editing && edit?.error) parts.push(`<div class="edit-error" data-depth="${depth - 1}">${esc(edit.error)}</div>`);
  if (isOpen) parts.push(childrenHtml(r.path, depth + 1));
  return parts.join('');
};

const editorHtml = () =>
  `<input class="inline-edit" value="${esc(edit?.value ?? '')}" aria-label="${edit?.mode === 'rename' ? 'New name' : edit?.mode === 'newFolder' ? 'Folder name' : 'File name'}" spellcheck="false">`;

const childrenHtml = (dir: string, depth: number): string => {
  const listing = listings.get(dir);
  const parts: string[] = [];
  if (edit && edit.mode !== 'rename' && edit.path === dir) {
    parts.push(`<div class="row sel cursor editing" data-depth="${depth - 1}"><span class="twist none"></span><span class="ico">${edit.mode === 'newFolder' ? ICONS.folder : fileIcon(edit.value || 'file')}</span>${editorHtml()}<span class="hint">Enter to create · Esc to cancel</span></div>`);
    if (edit.error) parts.push(`<div class="edit-error" data-depth="${depth - 1}">${esc(edit.error)}</div>`);
  }
  if (!listing?.rows) {
    if (listing?.error) {
      parts.push(`<div class="row note error" data-depth="${depth - 1}" data-retry="${esc(dir)}"><span class="twist none"></span><span class="codicon codicon-error"></span><span class="label">${esc(listing.error)}</span><span class="link">Retry</span></div>`);
    } else if (listing?.slow) {
      for (const w of [120, 90, 140]) parts.push(`<div class="row skeleton" data-depth="${depth - 1}"><span class="twist none"></span><span class="ico"></span><span class="skel" data-w="${w}"></span></div>`);
    }
    return parts.join('');
  }
  for (const r of listing.rows) parts.push(rowHtml(r, depth));
  return parts.join('');
};

const crumbs = (): string => {
  const s = server();
  if (!s) return '';
  const target = cursor ? (rowOf(cursor)?.isDir ? cursor : parentOf(cursor)) : rootPath;
  const rel = target.length > rootPath.length ? target.slice(rootPath === '/' ? 1 : rootPath.length + 1).split('/') : [];
  let acc = rootPath;
  const segs = rel.map((name) => {
    acc = childPath(acc, name);
    return `${ICONS.chev}<span class="crumb" data-crumb="${esc(acc)}">${esc(name)}</span>`;
  });
  return `<div class="path-bar" title="${esc(target)}"><span class="crumb root" data-crumb="${esc(rootPath)}">${ICONS.cloud}${esc(s.name)}</span>${segs.join('')}</div>`;
};

const footHtml = () => {
  const s = server();
  const rootListing = listings.get(rootPath);
  const connected = !!s?.connected && !rootListing?.error;
  return `<div class="foot">${
    note
      ? `<span class="codicon codicon-info"></span><span class="ellipsis">${esc(note)}</span>`
      : busySummary
        ? `<span class="spin small"></span><span class="ellipsis">${esc(busySummary)}</span>`
        : `<span class="dot small ${rootListing?.error ? 'err' : connected ? 'on' : ''}"></span><span>${rootListing?.error ? 'Connection failed' : connected ? 'Connected' : rootListing?.loading ? 'Connecting…' : 'Not connected'}</span>`
  }<span class="grow"></span>${sel.length > 1 ? `<span>${sel.length} selected</span>` : ''}</div>`;
};

/**
 * Selection changes from the mouse update the existing rows: re-creating the row under the pointer would cancel the
 * browser's drag start and double-click (and its focus handling).
 */
const refreshSelection = () => {
  const tree = app.querySelector<HTMLElement>('.tree');
  if (!tree) return render();
  for (const row of tree.querySelectorAll<HTMLElement>('.row[data-path]')) {
    const path = row.dataset.path!;
    row.classList.toggle('sel', sel.includes(path));
    row.classList.toggle('cursor', cursor === path);
    row.setAttribute('aria-selected', String(sel.includes(path)));
    if (cursor === path) tree.setAttribute('aria-activedescendant', row.id);
  }
  app.querySelector('.path-bar')?.replaceWith(htmlToNode(crumbs()));
  app.querySelector('.foot')?.replaceWith(htmlToNode(footHtml()));
};

const htmlToNode = (html: string): Node => {
  const t = document.createElement('template');
  t.innerHTML = html;
  return t.content.firstElementChild ?? document.createTextNode('');
};

const render = () => {
  rowIndex = [];
  if (!st) {
    app.innerHTML = '';
    return;
  }
  const s = server();
  if (!s && st.servers.length) {
    // Servers exist but this project has no default and none was chosen: nothing is connected until one is picked.
    const project = st.project?.name ?? 'this project';
    app.innerHTML = `<div class="toolbar"><button class="server-box unset ${document.querySelector('.server-popup') ? 'open' : ''}" data-act="servers" title="Choose server" aria-haspopup="listbox">
        <span class="dot"></span><span class="nm">Select a server…</span><span class="meta"></span>${ICONS.chevDown}</button></div>
      <div class="empty pick"><div class="art">${ICONS.cloud}</div><h4>No server selected for ${esc(project)}</h4>
      <p>This project has no default server. Pick one to browse it — nothing connects until you do.</p>
      <div class="srvlist" role="list">${st.servers
        .map((x) => `<div class="srv-pick" role="listitem" data-pick="${esc(x.id)}" title="Browse ${esc(x.name)}">${typeIcon(x.type)}<span class="two"><span>${esc(x.name)}</span><small>${TYPE_LABEL[x.type]} · ${esc(x.address)}</small></span><span class="link">Browse</span></div>`)
        .join('')}</div>
      <div class="pick-links"><span class="link" data-run="iremote.setDefaultServer">Set Default Server…</span><span class="link" data-run="iremote.openSettings">Add Server…</span></div></div>
      <div class="foot"><span class="dot small"></span><span>Not connected</span></div>`;
    return;
  }
  if (!s) {
    app.innerHTML = `<div class="empty"><div class="art">${ICONS.cloud}</div><h4>No deployment servers yet</h4>
      <p>Add an SFTP, FTP, WebDAV or local server to browse it here and deploy your project.</p>
      <button class="btn primary" data-run="iremote.openSettings"><span class="codicon codicon-add"></span>Add Server…</button></div>`;
    return;
  }
  const rootListing = listings.get(rootPath);
  const connected = s.connected && !rootListing?.error;
  const d = st.details;
  const toolbar = `<div class="toolbar">
      <button class="server-box ${document.querySelector('.server-popup') ? 'open' : ''}" data-act="servers" title="Choose server" aria-haspopup="listbox">
        <span class="dot ${rootListing?.error ? 'err' : connected ? 'on' : ''}"></span>${typeIcon(s.type)}
        <span class="nm">${esc(s.name)}</span>${s.isDefault ? `<span class="def" title="Default server">${ICONS.star}</span>` : ''}
        <span class="meta">${TYPE_LABEL[s.type]} · ${esc(s.address)}</span>${ICONS.chevDown}</button>
      <button class="ib" data-run="iremote.openSettings" data-arg="${esc(s.id)}" title="Deployment Settings…">${ICONS.dots}</button>
    </div>${
      st.project && !st.project.hasDefault
        ? `<div class="hintbar">Browsing <b>${esc(s.name)}</b> — ${esc(st.project.name)} has no default server.<span class="grow"></span><span class="link" data-default="${esc(s.id)}">Use as default</span><span class="link" data-clear>Clear</span></div>`
        : ''
    }${crumbs()}`;
  const cols = detailsOn()
    ? `<div class="cols"><span class="c-name">Name</span>${d.size ? '<span class="col c-size">Size</span>' : ''}${d.date ? '<span class="col c-date">Modified</span>' : ''}${d.permissions ? '<span class="col c-perm">Permissions</span>' : ''}</div>`
    : '';
  let body: string;
  if (rootListing?.error && !rootListing.rows) {
    body = `<div class="banner err"><span class="codicon codicon-error"></span><div><b>Can't connect to ${esc(s.name)}</b><div class="muted">${esc(rootListing.error)}</div>
        <div class="acts"><span class="link" data-retry="${esc(rootPath)}">Retry</span><span class="link" data-run="iremote.openSettings" data-arg="${esc(s.id)}">Edit Server…</span><span class="link" data-run="iremote.showLog">Show Log</span></div></div></div>`;
  } else {
    const hits = query ? matches().length : 0;
    body = `<div class="tree ${detailsOn() ? 'with-cols' : ''} ${st.fileIcons?.hidesArrows ? 'no-arrows' : ''}" tabindex="0" role="tree" aria-label="${esc(s.name)}" aria-multiselectable="true">${childrenHtml(rootPath, 1)}${
      rootListing?.rows && rootListing.rows.length === 0 && !(edit && edit.path === rootPath) ? '<div class="empty-folder">This folder is empty.</div>' : ''
    }<div class="speed ${query ? 'on' : ''} ${query && !hits ? 'none' : ''}" aria-live="polite">${ICONS.search}<span class="q">${esc(query)}</span><span class="n">${
      query ? (hits ? `${hits} match${hits > 1 ? 'es' : ''} · ↑↓` : 'No matches') : ''
    }</span></div></div>`;
  }
  const foot = footHtml();

  const tree = app.querySelector('.tree');
  const scroll = tree?.scrollTop ?? 0;
  const hadFocus = !!tree && tree.contains(document.activeElement);
  // Replacing a focused input fires focusout while it is still attached; the inline editor must not treat that as
  // the user leaving the field.
  rendering = true;
  app.innerHTML = toolbar + cols + body + foot;
  rendering = false;
  // The webview's CSP forbids inline style attributes; indentation and widths are applied through the CSSOM instead.
  for (const el of app.querySelectorAll<HTMLElement>('[data-depth]')) el.style.setProperty('--depth', el.dataset.depth!);
  for (const el of app.querySelectorAll<HTMLElement>('[data-w]')) el.style.width = `${el.dataset.w}px`;
  for (const el of app.querySelectorAll<HTMLElement>('.tf[data-font]')) {
    el.style.setProperty('font-family', fontFamily(el.dataset.font!));
    if (el.dataset.color) el.style.setProperty('color', el.dataset.color);
    if (el.dataset.size) el.style.setProperty('font-size', el.dataset.size);
  }
  const fresh = app.querySelector<HTMLElement>('.tree');
  if (fresh) {
    fresh.scrollTop = scroll;
    const i = cursor ? rowIndex.indexOf(cursor) : -1;
    if (i >= 0) fresh.setAttribute('aria-activedescendant', `r${i}`);
    if (hadFocus) fresh.focus({ preventScroll: true });
  }
  const input = app.querySelector<HTMLInputElement>('.inline-edit');
  if (input && edit) {
    input.focus({ preventScroll: true });
    const v = edit.value;
    if (!edit.placed) {
      // Rename selects the name without its extension, like the Explorer and IntelliJ.
      edit.placed = true;
      const stem = edit.mode === 'rename' && v.lastIndexOf('.') > 0 ? v.lastIndexOf('.') : v.length;
      input.setSelectionRange(edit.mode === 'rename' ? 0 : v.length, stem);
    } else input.setSelectionRange(edit.caret ?? v.length, edit.caret ?? v.length);
  }
};

// ---- Popups: server switcher, context menu, tooltip ------------------------------------------------

const closePopups = () => {
  document.querySelectorAll('.popup').forEach((p) => p.remove());
  app.querySelector('.server-box')?.classList.remove('open');
};

const place = (el: HTMLElement, x: number, y: number) => {
  document.body.append(el);
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
  el.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`;
};

const openServerPopup = () => {
  if (!st) return;
  closePopups();
  const box = app.querySelector<HTMLElement>('.server-box');
  const r = box?.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'popup server-popup';
  el.setAttribute('role', 'listbox');
  el.style.width = `${Math.max(240, r?.width ?? 240)}px`;
  let filter = '';
  let hl = Math.max(0, st.servers.findIndex((s) => s.id === st?.current));
  const draw = () => {
    const matching = st!.servers.filter((s) => `${s.name} ${s.address}`.toLowerCase().includes(filter.toLowerCase()));
    // Servers of a group are listed under it (once, under their first group); the others by scope.
    const sections: { title: string; items: RhServer[] }[] = [];
    const placed = new Set<string>();
    for (const g of st!.groups) {
      const items = g.servers.map((id) => matching.find((s) => s.id === id)).filter((s): s is RhServer => !!s && !placed.has(s.id));
      items.forEach((s) => placed.add(s.id));
      if (items.length) sections.push({ title: `${esc(g.name)}${g.isDefault ? ` <span class="def">${ICONS.star}</span>` : ''}`, items });
    }
    for (const [scope, title] of [['project', 'This project'], ['global', 'All projects']] as const) {
      const items = matching.filter((s) => s.scope === scope && !placed.has(s.id));
      if (items.length) sections.push({ title, items });
    }
    const shown = sections.flatMap((x) => x.items);
    hl = Math.min(hl, Math.max(0, shown.length - 1));
    const group = ({ title, items }: { title: string; items: RhServer[] }) => {
      return `<div class="grp">${title}</div>${items
        .map(
          (s) => `<div class="mi srv ${shown.indexOf(s) === hl ? 'hl' : ''} ${s.id === st!.current ? 'current' : ''}" data-server="${esc(s.id)}" role="option" aria-selected="${s.id === st!.current}">
            <span class="dot ${s.connected ? 'on' : ''}"></span>${typeIcon(s.type)}
            <span class="two"><span>${esc(s.name)}${s.isDefault ? ` <span class="def">${ICONS.star}</span>` : ''}</span><small>${TYPE_LABEL[s.type]} · ${esc(s.address)}</small></span>
            ${s.id === st!.current ? '<span class="codicon codicon-check right"></span>' : ''}</div>`,
        )
        .join('')}`;
    };
    listEl.innerHTML = sections.map(group).join('') || '<div class="grp">No servers match</div>';
  };
  el.innerHTML = `<div class="search">${ICONS.search}<input placeholder="Search servers" aria-label="Search servers" spellcheck="false"></div><div class="list"></div>
    <div class="popup-foot"><div class="mi" data-run="iremote.openSettings"><span class="codicon codicon-add"></span>Add Server…</div><div class="mi" data-run="iremote.openSettings" data-arg="${esc(st.current ?? '')}"><span class="codicon codicon-settings-gear"></span>Settings…</div></div>`;
  const listEl = el.querySelector<HTMLElement>('.list')!;
  const input = el.querySelector('input')!;
  draw();
  place(el, r?.left ?? 8, (r?.bottom ?? 40) + 4);
  box?.classList.add('open');
  input.focus();
  // The popup lives outside #app, so it handles its own clicks.
  el.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the search field
  el.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const id = target.closest<HTMLElement>('[data-server]')?.dataset.server;
    const run = target.closest<HTMLElement>('[data-run]');
    if (!id && !run) return;
    closePopups();
    if (id && id !== st?.current) post({ type: 'switchServer', id });
    if (run) post({ type: 'run', command: run.dataset.run!, args: run.dataset.arg ? [run.dataset.arg] : [] });
  });
  input.addEventListener('input', () => ((filter = input.value), (hl = 0), draw()));
  input.addEventListener('keydown', (e) => {
    const shown = listEl.querySelectorAll<HTMLElement>('.srv');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      hl = (hl + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % Math.max(1, shown.length);
      draw();
    } else if (e.key === 'Enter') {
      const id = shown[hl]?.dataset.server;
      closePopups();
      if (id && id !== st?.current) post({ type: 'switchServer', id });
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePopups();
      app.querySelector<HTMLElement>('.server-box')?.focus();
    }
  });
};

type MenuItem = { label: string; icon?: string; cmd?: string; keys?: string; disabled?: boolean; danger?: boolean; sub?: MenuItem[] } | '-';

/** IntelliJ's Remote Host menu order: new / transfer / clipboard / edit / compare / deployment / copy & open / refresh. */
const menuFor = (paths: string[]): MenuItem[] => {
  const root = st?.root;
  const rows = paths.map(rowOf).filter((r): r is RhRow => !!r);
  const r = rows[0];
  const onRoot = !r;
  const isDir = onRoot || r.isDir;
  const mapped = onRoot ? !!root?.mapped : r.state === 'mapped';
  const web = onRoot ? !!root?.web : r.web;
  const ssh = onRoot ? !!root?.ssh : r.ssh;
  const M = mod();
  const items: MenuItem[] = [];
  if (isDir) items.push({ label: 'New', icon: 'add', sub: [{ label: 'File', icon: 'new-file', cmd: 'iremote.remote.newFile' }, { label: 'Directory', icon: 'new-folder', cmd: 'iremote.remote.newFolder' }] });
  if (!isDir) items.push({ label: 'Edit Remote File', icon: 'edit', cmd: 'iremote.remote.open' }, { label: 'Open Local Mapped File', icon: 'go-to-file', cmd: 'iremote.remote.openLocal', disabled: !mapped });
  if (isDir) items.push({ label: 'Upload Here…', icon: 'cloud-upload', cmd: 'iremote.remote.uploadHere' });
  items.push({ label: 'Download from Here', icon: 'cloud-download', cmd: 'iremote.remote.download' }, '-');
  if (!onRoot) items.push({ label: 'Cut', cmd: 'iremote.remote.cut', keys: `${M}X` }, { label: 'Copy', icon: 'copy', cmd: 'iremote.remote.copy', keys: `${M}C` });
  items.push({ label: 'Paste', icon: 'clippy', cmd: 'iremote.remote.paste', keys: `${M}V`, disabled: !isDir || !st?.clipboard });
  if (!onRoot) {
    items.push({ label: 'Duplicate', icon: 'files', cmd: 'iremote.remote.duplicate' }, '-');
    items.push({ label: 'Rename…', icon: 'edit', cmd: 'iremote.remote.rename', keys: '⇧F6', disabled: rows.length > 1 });
    items.push({ label: 'Delete…', icon: 'trash', cmd: 'iremote.remote.delete', keys: st?.isMac ? '⌘⌫' : 'Delete', danger: true });
  }
  items.push('-');
  if (isDir) items.push({ label: 'Sync with Local…', icon: 'sync', cmd: 'iremote.remote.syncWithLocal', disabled: !mapped });
  else items.push({ label: 'Compare with Local Version', icon: 'diff', cmd: 'iremote.remote.compareWithLocal', disabled: !mapped });
  if (!onRoot) {
    items.push(r.excludedListed ? { label: 'Remove Path from Excluded', icon: 'pass', cmd: 'iremote.remote.includePath' } : { label: 'Exclude Path', icon: 'circle-slash', cmd: 'iremote.remote.excludePath', disabled: r.state === 'excluded' });
    if (r.chmod) items.push({ label: 'Change Permissions…', icon: 'key', cmd: 'iremote.remote.chmod' });
  }
  items.push('-');
  items.push({
    label: 'Copy Paths',
    icon: 'copy',
    sub: [
      { label: 'Absolute Path', cmd: 'iremote.remote.copyPath', keys: `${st?.isMac ? '⇧⌘' : 'Ctrl+Shift+'}C` },
      { label: 'Path from Server Root', cmd: 'iremote.remote.copyRelativePath', disabled: onRoot },
      { label: 'File Name', cmd: 'iremote.remote.copyName', disabled: onRoot },
      { label: 'Local Path', cmd: 'iremote.remote.copyLocalPath', disabled: !mapped },
      { label: 'Web URL', cmd: 'iremote.remote.copyWebUrl', disabled: !web },
    ],
  });
  if (web) items.push({ label: 'Open in Browser', icon: 'globe', cmd: 'iremote.remote.openInBrowser' });
  items.push({ label: 'Reveal Local Mapped File', icon: 'files', cmd: 'iremote.remote.revealLocal', disabled: !mapped });
  if (ssh) items.push({ label: 'Open SSH Session Here', icon: 'terminal', cmd: 'iremote.remote.openSshSession' });
  if (isDir) items.push({ label: 'Add as Workspace Folder', icon: 'root-folder', cmd: 'iremote.remote.mountWorkspace' });
  if (isDir) items.push('-', { label: 'Refresh', icon: 'refresh', cmd: 'iremote.remote.refresh' });
  return items;
};

/**
 * A submenu opens to the right of its item; in a narrow view, where it would cover the item, to the left or else
 * below it.
 */
const placeSub = (el: HTMLElement, from: DOMRect) => {
  document.body.append(el);
  const { width, height } = el.getBoundingClientRect();
  let x = from.right + 2;
  let y = from.top - 5;
  if (x + width > window.innerWidth - 4) {
    if (from.left - width - 2 >= 4) x = from.left - width - 2;
    else {
      x = Math.max(4, Math.min(from.left + 24, window.innerWidth - width - 4));
      y = from.bottom - 1; // No gap: the pointer must not cross another item on its way in.
    }
  }
  el.style.left = `${x}px`;
  el.style.top = `${Math.max(4, Math.min(y, window.innerHeight - height - 4))}px`;
};

const showMenu = (items: MenuItem[], x: number, y: number, paths: string[], level = 0, from?: DOMRect): HTMLElement => {
  document.querySelectorAll<HTMLElement>('.menu').forEach((m) => Number(m.dataset.level) >= level && m.remove());
  const el = document.createElement('div');
  el.className = 'popup menu';
  el.dataset.level = String(level);
  el.setAttribute('role', 'menu');
  el.innerHTML = items
    .map((it, i) =>
      it === '-'
        ? '<div class="msep" role="separator"></div>'
        : `<div class="mi ${it.disabled ? 'dis' : ''} ${it.danger ? 'danger' : ''}" role="menuitem" tabindex="-1" data-i="${i}" ${it.disabled ? 'aria-disabled="true"' : ''} ${it.sub ? 'aria-haspopup="menu"' : ''}>
          <span class="mi-ico">${it.icon ? `<span class="codicon codicon-${it.icon}"></span>` : ''}</span><span class="mi-label">${esc(it.label)}</span>${
            it.sub ? '<span class="codicon codicon-chevron-right sub"></span>' : it.keys ? `<span class="kbd">${esc(it.keys)}</span>` : ''
          }</div>`,
    )
    .join('');
  const run = (it: Exclude<MenuItem, '-'>) => {
    if (it.disabled || !it.cmd || !serverId) return;
    closePopups();
    post({ type: 'command', command: it.cmd, serverId, paths: paths.length ? paths : [rootPath] });
  };
  el.addEventListener('mouseover', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('.mi');
    if (!target) return;
    const it = items[Number(target.dataset.i)];
    if (it === '-' || !it) return;
    target.focus({ preventScroll: true });
    document.querySelectorAll<HTMLElement>('.menu').forEach((m) => Number(m.dataset.level) > level && m.remove());
    if (it.sub && !it.disabled) {
      const r = target.getBoundingClientRect();
      showMenu(it.sub, r.right + 2, r.top - 5, paths, level + 1, r);
      target.focus({ preventScroll: true });
    }
  });
  el.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('.mi');
    const it = target && items[Number(target.dataset.i)];
    if (it && it !== '-' && !it.sub) run(it);
  });
  el.addEventListener('keydown', (e) => {
    const buttons = [...el.querySelectorAll<HTMLElement>('.mi:not(.dis)')];
    const i = buttons.indexOf(document.activeElement as HTMLElement);
    const it = items[Number((document.activeElement as HTMLElement)?.dataset.i)];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    else if ((e.key === 'Enter' || e.key === ' ') && it && it !== '-') {
      if (it.sub) {
        const r = (document.activeElement as HTMLElement).getBoundingClientRect();
        showMenu(it.sub, r.right + 2, r.top - 5, paths, level + 1, r).querySelector<HTMLElement>('.mi:not(.dis)')?.focus();
      } else run(it);
    } else if (e.key === 'ArrowRight' && it && it !== '-' && it.sub) {
      const r = (document.activeElement as HTMLElement).getBoundingClientRect();
      showMenu(it.sub, r.right + 2, r.top - 5, paths, level + 1, r).querySelector<HTMLElement>('.mi:not(.dis)')?.focus();
    } else if (e.key === 'ArrowLeft' && level > 0) {
      el.remove();
      document.querySelector<HTMLElement>(`.menu[data-level="${level - 1}"] .mi:focus-within, .menu[data-level="${level - 1}"] .mi`)?.focus();
    } else if (e.key === 'Escape') {
      closePopups();
      app.querySelector<HTMLElement>('.tree')?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });
  if (from) placeSub(el, from);
  else place(el, x, y);
  if (level === 0) el.querySelector<HTMLElement>('.mi:not(.dis)')?.focus({ preventScroll: true });
  return el;
};

const openContextMenu = (x: number, y: number) => {
  closePopups();
  showMenu(menuFor(sel), x, y, sel);
};

let tipTimer: ReturnType<typeof setTimeout> | undefined;
const hideTip = () => {
  if (tipTimer) clearTimeout(tipTimer);
  document.querySelector('.tip')?.remove();
};
const showTip = (rowEl: HTMLElement) => {
  const r = rowOf(rowEl.dataset.path ?? '');
  if (!r || !st?.details.tooltips || document.querySelector('.menu')) return;
  hideTip();
  const el = document.createElement('div');
  el.className = 'popup tip';
  const state = r.state === 'excluded' ? '<span class="badge excluded-badge">excluded</span>' : r.state === 'mapped' ? '<span class="badge mapped-badge">mapped</span>' : '<span class="badge">not mapped</span>';
  const line = (k: string, v?: string) => (v ? `<dt>${k}</dt><dd>${esc(v)}</dd>` : '');
  el.innerHTML = `<h5>${themedIcon(r.icon) ?? (r.isDir ? ICONS.folder : fileIcon(r.name))}<span class="ellipsis">${esc(r.name)}</span>${state}</h5><dl>${line('Server', r.path)}${line('Local', r.localPath)}${
    r.isDir ? '' : line('Size', `${r.size}${r.bytes >= 1024 ? ` (${r.bytes.toLocaleString()} bytes)` : ''}`)
  }${line('Link to', r.isLink ? (r.linkTarget ?? 'unknown target') : undefined)}${line('Modified', r.date + (r.changed ? ' · changed on the server' : ''))}${line('Permissions', r.permissions ? `${r.permissions}${r.mode ? ` (${r.mode})` : ''}` : undefined)}</dl>`;
  const box = rowEl.getBoundingClientRect();
  place(el, box.left + 24, box.bottom + 4);
};

// ---- Inline name editor ----------------------------------------------------------------------------

const validate = (e: Edit, value: string): string | undefined => {
  const v = value.trim();
  if (!v) return 'Name cannot be empty';
  if (v.includes('\\') || v.split('/').some((seg) => seg === '.' || seg === '..')) return 'Invalid name';
  if (e.mode === 'rename' && v.includes('/')) return 'Use drag and drop to move files';
  const dir = e.mode === 'rename' ? parentOf(e.path) : e.path;
  const original = e.mode === 'rename' ? e.path.slice(e.path.lastIndexOf('/') + 1) : undefined;
  const first = v.split('/')[0];
  if (first !== original && listings.get(dir)?.rows?.some((r) => r.name === first) && !v.includes('/')) return `“${first}” already exists in this folder`;
  return undefined;
};

const finishEdit = (commit: boolean) => {
  const e = edit;
  if (!e) return;
  const input = app.querySelector<HTMLInputElement>('.inline-edit');
  const value = input?.value ?? e.value;
  if (commit) {
    const error = validate(e, value);
    if (error) {
      e.error = error;
      e.value = value;
      render();
      return;
    }
  }
  edit = undefined;
  post({ type: 'nameDone', id: e.id, value: commit && value.trim() !== e.original ? value.trim() : undefined });
  render();
  app.querySelector<HTMLElement>('.tree')?.focus();
};

async function startEdit(m: Extract<RemoteHostToWebview, { type: 'editName' }>) {
  if (edit) finishEdit(false);
  if (m.mode === 'rename') await reveal(m.path, false);
  else {
    if (m.path !== rootPath) {
      open.add(m.path);
      await reveal(m.path, true);
    } else await ensureListed(rootPath);
  }
  edit = { id: m.id, mode: m.mode, path: m.path, value: m.value, original: m.mode === 'rename' ? m.value : '' };
  render();
  app.querySelector('.inline-edit')?.scrollIntoView({ block: 'nearest' });
}

// ---- Events ------------------------------------------------------------------------------------------

const rowEl = (t: EventTarget | null) => (t as HTMLElement | null)?.closest?.<HTMLElement>('.row[data-path]') ?? null;

/** Rows are re-rendered on mousedown, so the browser's own focusing has no element left: focus the tree explicitly. */
const focusTree = () => app.querySelector<HTMLElement>('.tree')?.focus({ preventScroll: true });

app.addEventListener('mousedown', (e) => {
  const target = e.target as HTMLElement;
  if (target.closest('.inline-edit')) return;
  hideTip();
  if (!target.closest('.popup')) document.querySelectorAll('.popup').forEach((p) => p.remove());
  if (edit) finishEdit(true);
  const act = target.closest<HTMLElement>('[data-act]')?.dataset.act;
  if (act === 'servers') {
    e.preventDefault();
    if (document.querySelector('.server-popup')) closePopups();
    else openServerPopup();
    return;
  }
  const row = rowEl(target);
  if (!row) {
    if (target.closest('.tree') && e.button === 0 && !target.closest('.speed')) {
      setSelection([]);
      refreshSelection();
    }
    return;
  }
  const path = row.dataset.path!;
  if (e.button === 2) {
    if (!sel.includes(path)) setSelection([path]);
    refreshSelection();
    return;
  }
  if (e.button !== 0) return;
  if (target.closest('.twist') && rowOf(path)?.isDir) {
    // Expanding re-renders the tree: keep the focus in it ourselves.
    e.preventDefault();
    toggleOpen(path);
    focusTree();
    return;
  }
  if (e.metaKey || e.ctrlKey) setSelection(sel.includes(path) ? sel.filter((p) => p !== path) : [...sel, path], path);
  else if (e.shiftKey && anchor) {
    const v = visibleRows();
    const [a, b] = [v.indexOf(anchor), v.indexOf(path)].sort((x, y) => x - y);
    const keep = anchor;
    setSelection(v.slice(a, b + 1), path);
    anchor = keep;
  } else if (!(sel.includes(path) && sel.length > 1)) setSelection([path]);
  else cursor = path;
  refreshSelection();
});

app.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const pick = target.closest<HTMLElement>('[data-pick]')?.dataset.pick;
  if (pick) return post({ type: 'switchServer', id: pick });
  const makeDefault = target.closest<HTMLElement>('[data-default]')?.dataset.default;
  if (makeDefault) return post({ type: 'setDefault', id: makeDefault });
  if (target.closest('[data-clear]')) return post({ type: 'switchServer', id: '' });
  const runEl = target.closest<HTMLElement>('[data-run]');
  if (runEl) {
    closePopups();
    return post({ type: 'run', command: runEl.dataset.run!, args: runEl.dataset.arg ? [runEl.dataset.arg] : [] });
  }
  const retry = target.closest<HTMLElement>('[data-retry]')?.dataset.retry;
  if (retry) return list(retry);
  const crumb = target.closest<HTMLElement>('[data-crumb]')?.dataset.crumb;
  if (crumb) {
    if (crumb === rootPath) {
      setSelection([]);
      render();
    } else void reveal(crumb, false);
    return;
  }
  // Plain click on one row of a multi-selection selects just that row (mousedown kept the selection for dragging).
  const row = rowEl(target);
  if (row && !e.metaKey && !e.ctrlKey && !e.shiftKey && sel.length > 1 && !target.closest('.twist')) {
    setSelection([row.dataset.path!]);
    refreshSelection();
  }
});

app.addEventListener('dblclick', (e) => {
  const row = rowEl(e.target);
  if (!row || (e.target as HTMLElement).closest('.twist, .inline-edit')) return;
  const r = rowOf(row.dataset.path!);
  if (!r || !serverId) return;
  if (r.isDir) toggleOpen(r.path);
  else post({ type: 'open', serverId, path: r.path });
});

app.addEventListener('contextmenu', (e) => {
  const target = e.target as HTMLElement;
  if (target.closest('.inline-edit, .popup')) return;
  e.preventDefault();
  if (!target.closest('.tree')) return;
  const row = rowEl(target);
  if (!row) setSelection([]);
  refreshSelection();
  openContextMenu(e.clientX, e.clientY);
});

app.addEventListener('mouseover', (e) => {
  const row = rowEl(e.target);
  if (tipTimer) clearTimeout(tipTimer);
  if (!row || document.querySelector('.menu, .server-popup')) return hideTip();
  tipTimer = setTimeout(() => showTip(row), 800);
});
app.addEventListener('mouseleave', hideTip);

app.addEventListener('input', (e) => {
  const input = e.target as HTMLInputElement;
  if (!input.classList.contains('inline-edit') || !edit) return;
  edit.value = input.value;
  edit.caret = input.selectionStart ?? undefined;
  // Typing clears the error without re-rendering (a new input element would lose the caret and the focus).
  if (edit.error) {
    edit.error = undefined;
    app.querySelector('.edit-error')?.remove();
  }
});

app.addEventListener(
  'keydown',
  (e) => {
    const input = (e.target as HTMLElement).closest('.inline-edit');
    if (!input) return;
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finishEdit(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finishEdit(false);
    }
  },
  true,
);

app.addEventListener('focusout', (e) => {
  if (rendering) return;
  if ((e.target as HTMLElement).classList?.contains('inline-edit') && edit && !(e.relatedTarget as HTMLElement | null)?.closest?.('.inline-edit')) {
    // Clicking elsewhere commits a valid name and cancels an invalid one (like the Explorer).
    const value = (e.target as HTMLInputElement).value;
    finishEdit(!validate(edit, value) && value.trim() !== '');
  }
});

document.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).closest?.('input, .popup')) return;
  if (!serverId) return;
  const v = visibleRows();
  const at = cursor ? v.indexOf(cursor) : -1;
  const move = (to: number) => {
    const p = v[Math.max(0, Math.min(v.length - 1, to))];
    if (!p) return;
    if (e.shiftKey && anchor) {
      const keep = anchor;
      const [a, b] = [v.indexOf(anchor), v.indexOf(p)].sort((x, y) => x - y);
      setSelection(v.slice(a, b + 1), p);
      anchor = keep;
    } else setSelection([p]);
    render();
    scrollToCursor();
  };
  const r = cursor ? rowOf(cursor) : undefined;
  switch (e.key) {
    case 'ArrowDown':
    case 'ArrowUp': {
      e.preventDefault();
      if (query) {
        const m = matches();
        if (!m.length) return;
        const i = cursor ? m.indexOf(cursor) : -1;
        setSelection([m[(i + (e.key === 'ArrowDown' ? 1 : -1) + m.length) % m.length]]);
        render();
        scrollToCursor();
        return;
      }
      move(at < 0 ? 0 : at + (e.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    case 'Home':
      e.preventDefault();
      return move(0);
    case 'End':
      e.preventDefault();
      return move(v.length - 1);
    case 'ArrowRight':
      e.preventDefault();
      if (r?.isDir) {
        if (!open.has(r.path)) toggleOpen(r.path);
        else move(at + 1);
      }
      return;
    case 'ArrowLeft':
      e.preventDefault();
      if (r?.isDir && open.has(r.path)) toggleOpen(r.path);
      else if (cursor && parentOf(cursor) !== rootPath && parentOf(cursor).length >= rootPath.length) move(v.indexOf(parentOf(cursor)));
      return;
    case 'Enter':
      e.preventDefault();
      if (!r) return;
      query = '';
      if (r.isDir) toggleOpen(r.path);
      else post({ type: 'open', serverId, path: r.path });
      render();
      return;
    case 'Escape':
      if (query) {
        e.preventDefault();
        query = '';
        render();
      }
      return;
    case 'ContextMenu':
    case 'F10':
      if (e.key === 'F10' && !e.shiftKey) return;
      e.preventDefault();
      {
        const el = cursor ? app.querySelector(`.row[data-path="${CSS.escape(cursor)}"]`) : null;
        const box = el?.getBoundingClientRect();
        openContextMenu(box ? box.left + 32 : 20, box ? box.bottom : 60);
      }
      return;
    case 'Backspace':
      if (!query || e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      query = query.slice(0, -1);
      break;
    default:
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelection(v, cursor);
        render();
        return;
      }
      // Speed search: typing in the tree jumps to the first match (IntelliJ).
      if (e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey || (e.key === ' ' && !query)) return;
      e.preventDefault();
      query += e.key;
  }
  const m = matches();
  if (m.length && !(cursor && m.includes(cursor))) setSelection([m[0]]);
  render();
  scrollToCursor();
});

// The view's keybindings (copy, paste, rename, delete…) apply while the tree itself has focus.
let treeFocused = false;
const syncFocus = () => {
  const focused = document.hasFocus() && document.activeElement?.classList.contains('tree') === true;
  if (focused === treeFocused) return;
  treeFocused = focused;
  post({ type: 'treeFocus', focused });
};
document.addEventListener('focusin', () => queueMicrotask(syncFocus));
document.addEventListener('focusout', () => setTimeout(syncFocus));
window.addEventListener('focus', syncFocus);

// Clicking outside the popups closes them.
document.addEventListener('mousedown', (e) => {
  if (!(e.target as HTMLElement).closest?.('.popup, .server-box')) closePopups();
});
window.addEventListener('blur', () => {
  hideTip();
  closePopups();
  syncFocus();
});

// ---- Drag and drop ------------------------------------------------------------------------------------

const INTERNAL = 'application/vnd.iremote.paths';
let dragging: string[] | undefined;

const dropDirFor = (t: EventTarget | null): string => {
  const row = rowEl(t);
  if (!row) return rootPath;
  const r = rowOf(row.dataset.path!);
  return r?.isDir ? r.path : parentOf(row.dataset.path!);
};

/** Footer note and drop highlight, updated in place (a re-render during a drag would replace the dragged row). */
const showNote = (text: string | undefined, ms = 0) => {
  note = text;
  if (noteTimer) clearTimeout(noteTimer);
  if (text && ms) noteTimer = setTimeout(() => showNote(undefined), ms);
  for (const row of app.querySelectorAll<HTMLElement>('.row[data-path]')) row.classList.toggle('drop', row.dataset.path === dropTarget);
  app.querySelector('.tree')?.classList.toggle('drop-root', dropTarget === rootPath);
  app.querySelector('.foot')?.replaceWith(htmlToNode(footHtml()));
};

app.addEventListener('dragstart', (e) => {
  const row = rowEl(e.target);
  if (!row || !serverId || !e.dataTransfer) return;
  const path = row.dataset.path!;
  if (!sel.includes(path)) {
    setSelection([path]);
    refreshSelection();
  }
  dragging = [...sel];
  e.dataTransfer.effectAllowed = 'copyMove';
  e.dataTransfer.setData(INTERNAL, JSON.stringify({ serverId, paths: dragging }));
  // VS Code does not pass drag data out of webviews, so dropping rows on the editor or the Explorer is not supported
  // (open with double-click / Enter, download with Download from Here); the URIs are offered for other targets.
  e.dataTransfer.setData('text/uri-list', dragging.map((p) => `iremote://${encodeURIComponent(serverId!)}${encodeURI(p)}`).join('\r\n'));
});

app.addEventListener('dragend', () => {
  dragging = undefined;
  dropTarget = undefined;
  showNote(undefined);
});

app.addEventListener('dragover', (e) => {
  if (!e.dataTransfer || !(e.target as HTMLElement).closest('.tree')) return;
  const types = [...e.dataTransfer.types];
  const internal = !!dragging || types.includes(INTERNAL);
  if (!internal && !types.includes('text/uri-list') && !types.includes('Files')) return;
  const dir = dropDirFor(e.target);
  if (internal && dragging?.some((p) => dir === p || dir.startsWith(`${p}/`) || parentOf(p) === dir)) {
    e.dataTransfer.dropEffect = 'none';
    if (dropTarget !== undefined) {
      dropTarget = undefined;
      showNote(undefined);
    }
    return;
  }
  e.preventDefault();
  e.dataTransfer.dropEffect = internal ? 'move' : 'copy';
  if (dropTarget !== dir) {
    dropTarget = dir;
    const where = dir === rootPath ? server()?.name ?? rootPath : dir;
    showNote(internal ? `Move ${dragging?.length ?? ''} item(s) to ${where}` : `Upload to ${where}`);
  }
});

app.addEventListener('dragleave', (e) => {
  if (!app.contains(e.relatedTarget as Node | null)) {
    dropTarget = undefined;
    showNote(undefined);
  }
});

app.addEventListener('drop', (e) => {
  e.preventDefault();
  const dir = dropTarget ?? dropDirFor(e.target);
  dropTarget = undefined;
  if (!serverId || !e.dataTransfer) return showNote(undefined);
  const internal = e.dataTransfer.getData(INTERNAL);
  if (internal) {
    const { serverId: from, paths } = JSON.parse(internal) as { serverId: string; paths: string[] };
    showNote(undefined);
    if (from === serverId) post({ type: 'move', serverId, paths, targetDir: dir });
    return;
  }
  const uris = e.dataTransfer
    .getData('text/uri-list')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('file:'));
  if (uris.length) {
    showNote(undefined);
    post({ type: 'dropFiles', serverId, targetDir: dir, uris });
  } else showNote('Hold Shift while dragging from the Explorer to drop here, or use Upload Here… / ⌘V.', 6000);
});

// ---- Messages -------------------------------------------------------------------------------------------

window.addEventListener('message', (event: MessageEvent<RemoteHostToWebview>) => {
  const m = event.data;
  switch (m.type) {
    case 'state': {
      const changed = m.current !== serverId || m.root?.path !== rootPath;
      // A new icon theme (or none): drop the icons received so far; the listings below arrive with the new ones.
      const epoch = m.fileIcons?.epoch ?? -1;
      const iconsChanged = epoch !== iconEpoch;
      if (iconsChanged) {
        iconEpoch = epoch;
        themeIcons.clear();
      }
      st = m;
      if (changed) {
        serverId = m.current;
        rootPath = m.root?.path ?? '/';
        listings.clear();
        open = new Set(serverId ? (saved.open?.[serverId] ?? []) : []);
        sel = [];
        cursor = anchor = undefined;
        query = '';
        if (serverId) list(rootPath);
      }
      render();
      return;
    }
    case 'children': {
      if (m.serverId !== serverId) return;
      addIcons(m.icons);
      listings.set(m.path, m.error ? { error: m.error } : { rows: m.rows });
      for (const resolve of waiters.get(m.path) ?? []) resolve();
      waiters.delete(m.path);
      // Open folders that are no longer listed (deleted, renamed) are forgotten; selections too.
      if (m.rows) {
        const names = new Set(m.rows.map((r) => r.path));
        for (const p of [...open]) if (parentOf(p) === m.path && !names.has(p)) open.delete(p);
        const keep = sel.filter((p) => parentOf(p) !== m.path || names.has(p));
        if (keep.length !== sel.length) setSelection(keep, keep.includes(cursor ?? '') ? cursor : keep[keep.length - 1]);
        // Re-list open subfolders that were listed before (their contents may have changed too).
        for (const r of m.rows) if (r.isDir && open.has(r.path) && !listings.get(r.path)?.rows) list(r.path);
      }
      render();
      return;
    }
    case 'invalidate':
      if (m.serverId && m.serverId !== serverId) return;
      invalidate(m.path);
      return;
    case 'reveal':
      if (m.serverId !== serverId) return;
      void reveal(m.path, m.expand);
      return;
    case 'collapseAll':
      open.clear();
      persistOpen();
      if (cursor && parentOf(cursor) !== rootPath) setSelection([]);
      render();
      return;
    case 'busy':
      busy = new Set(m.paths);
      busySummary = m.summary;
      render();
      return;
    case 'editName':
      void startEdit(m);
      return;
    case 'clipboard':
      if (st) st.clipboard = m.filled;
      return;
  }
});

post({ type: 'ready' });
