import './style.css';
import { h, icon, iconButton, vscode } from '../shared/dom';
import type {
  UiGroup,
  SecretChange,
  SecretState,
  ServerType,
  SettingsToHost,
  SettingsToWebview,
  UiOptions,
  UiProject,
  UiServer,
} from '../shared/protocol';

// ---- State ---------------------------------------------------------------------------------------

type Selection = { kind: 'server'; id: string } | { kind: 'group'; id: string } | { kind: 'options' } | undefined;
type Tab = 'connection' | 'mappings' | 'excluded';
type Result = Extract<SettingsToWebview, { type: 'result' }>;

let projects: UiProject[] = [];
let activeKey = '';
let selection: Selection;
let tab: Tab = 'connection';
let secrets: Record<string, SecretState> = {};
let secretChanges: Record<string, SecretChange> = {};
let problems: string[] = [];
let dirty = false;
let status: { kind: 'info' | 'error' | 'ok'; text: string } | undefined;
let query = '';
let advancedOpen = false;
let logLevel: 'errors' | 'brief' | 'details' = 'brief';
let requestSeq = 0;
const pending = new Map<number, (r: Result) => void>();
/** Servers edited since the last save (dot in the server list). */
const dirtyIds = new Set<string>();
const testResults = new Map<string, { ok?: boolean; message: string; running?: boolean; ms?: number }>();

const TYPE_LABELS: Record<ServerType, string> = {
  sftp: 'SFTP',
  ftp: 'FTP',
  ftps: 'FTPS',
  'ftps-implicit': 'FTPS (implicit)',
  webdav: 'WebDAV',
  local: 'Local folder',
  inplace: 'In place',
};
type Family = 'sftp' | 'ftp' | 'webdav' | 'local' | 'inplace';
const FAMILIES: [Family, string, string][] = [
  ['sftp', 'SFTP', 'SSH file transfer'],
  ['ftp', 'FTP', 'FTP or FTPS (TLS)'],
  ['webdav', 'WebDAV', 'HTTP(S) server'],
  ['local', 'Local folder', 'Local, network or mounted folder'],
  ['inplace', 'In place', 'Project is the web root'],
];
const family = (t: ServerType): Family => (t.startsWith('ftp') ? 'ftp' : (t as Family));
const isSecure = (t: ServerType) => t === 'sftp' || t.startsWith('ftps');
const DEFAULT_PORTS: Partial<Record<ServerType, number>> = { sftp: 22, ftp: 21, ftps: 21, 'ftps-implicit': 990, webdav: undefined };
const ENCODINGS = ['utf8', 'latin1', 'ascii', 'utf16le'];
const isMac = navigator.platform.toLowerCase().includes('mac');
const MOD = isMac ? '⌘' : 'Ctrl+';

const post = (m: SettingsToHost) => vscode.postMessage(m);

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RequestMessage = DistributiveOmit<Extract<SettingsToHost, { requestId: number }>, 'requestId'>;

const request = (m: RequestMessage): Promise<Result> => {
  const requestId = ++requestSeq;
  return new Promise((resolve) => {
    pending.set(requestId, resolve);
    post({ ...m, requestId } as SettingsToHost);
  });
};

const project = (): UiProject | undefined => projects.find((p) => p.key === activeKey);
const currentGroup = (): UiGroup | undefined => {
  const sel = selection;
  return sel?.kind === 'group' ? project()?.groups.find((g) => g.id === sel.id) : undefined;
};
const currentServer = (): UiServer | undefined => {
  const sel = selection;
  return sel?.kind === 'server' ? project()?.servers.find((s) => s.id === sel.id) : undefined;
};

const newId = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;

/** Records an edit. With a server: marks it in the list, shares connection edits of global servers, refreshes its header. */
const markDirty = (server?: UiServer) => {
  dirty = true;
  status = undefined;
  if (server) {
    dirtyIds.add(server.id);
    if (server.scope === 'global') propagateGlobal(server);
    updateRow(server);
    if (currentServer() === server) refreshMeta(server);
  }
  renderFooter();
};

/** Global servers share connection settings across projects; mappings stay per project. */
const propagateGlobal = (server: UiServer) => {
  const { mappings: _m, excludedLocal: _l, excludedRemote: _r, ...conn } = server;
  for (const p of projects) {
    if (p.key === activeKey) continue;
    const other = p.servers.find((s) => s.id === server.id);
    if (other) Object.assign(other, conn);
  }
};

const secretFor = (id: string): SecretChange => (secretChanges[id] ??= { savePassword: true, savePassphrase: true });

/** "user@host:port", the folder of a local server, or a hint when nothing is set yet. */
const subline = (s: UiServer): string => {
  if (s.type === 'local') return s.rootPath || 'No folder chosen';
  if (s.type === 'inplace') return s.webUrl || 'Project folder';
  if (s.type === 'webdav') return s.host.replace(/^https?:\/\//, '') || 'No URL';
  if (!s.host) return 'No host';
  const port = s.port && s.port !== DEFAULT_PORTS[s.type] ? `:${s.port}` : '';
  return `${s.username ? `${s.username}@` : ''}${s.host}${port}`;
};

// ---- Rendering helpers ------------------------------------------------------------------------------

const root = document.getElementById('app')!;
let sidebarEl: HTMLElement;
let listEl: HTMLElement;
let contentEl: HTMLElement;
let footerEl: HTMLElement;

let fieldSeq = 0;
const nextId = (prefix: string) => `${prefix}${++fieldSeq}`;

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Protocol glyphs drawn in the type tiles (24×24, stroked). */
const GLYPHS: Record<Family, string> = {
  sftp: 'M5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11A2.5 2.5 0 0 1 5.5 4zM7.5 10l2.5 2.5-2.5 2.5M12.5 15H16',
  ftp: 'M7 20V4M3 8l4-4 4 4M17 4v16M13 16l4 4 4-4',
  webdav: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18',
  local: 'M3 7.5V18a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9.5a2 2 0 0 0-2-2h-7L10 5H5a2 2 0 0 0-2 2.5z',
  inplace: 'M3 11.5 12 4l9 7.5M5.5 9.5V20h13V9.5M10 20v-5.5h4V20',
};
const glyph = (f: Family): SVGSVGElement => {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', GLYPHS[f]);
  svg.append(path);
  return svg;
};

/** Colored protocol tile; a lock badge marks encrypted protocols. */
const groupTile = (size: 'sm' | 'md' | 'lg' = 'sm') => h('span', { class: `tile tile-${size} fam-group`, title: 'Server group' }, icon('layers'));

const typeTile = (t: ServerType, size: 'sm' | 'md' | 'lg' = 'sm') =>
  h('span', { class: `tile tile-${size} fam-${family(t)}`, title: TYPE_LABELS[t] }, glyph(family(t)), isSecure(t) ? h('span', { class: 'lock' }, icon('lock')) : null);

const textInput = (
  value: string | undefined,
  onChange: (v: string) => void,
  opts: { placeholder?: string; type?: string; id?: string; mono?: boolean; invalid?: (v: string) => string | undefined; label?: string } = {},
) => {
  const input = h('input', {
    type: opts.type ?? 'text',
    value: value ?? '',
    placeholder: opts.placeholder,
    id: opts.id,
    class: opts.mono ? 'mono' : '',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': opts.label,
  });
  // Errors show once the field was edited (or for values that were already wrong), not on a fresh empty form.
  let touched = !!value;
  const validate = () => {
    const err = opts.invalid?.(input.value);
    input.classList.toggle('invalid', !!err && touched);
    input.setAttribute('aria-invalid', String(!!err && touched));
    input.dataset.error = touched ? (err ?? '') : '';
    // A line can hold several inputs (host : port); its message shows the first one that is wrong.
    const line = input.closest('.field');
    const msg = line?.querySelector('.field-error');
    if (msg) msg.textContent = [...line!.querySelectorAll<HTMLInputElement>('input[data-error]')].map((i) => i.dataset.error).find(Boolean) ?? '';
  };
  input.addEventListener('input', () => {
    touched = true;
    onChange(input.value);
    validate();
  });
  input.addEventListener('blur', validate);
  queueMicrotask(validate);
  return input;
};

/** Label above the control, an error line and an optional hint below. */
const field = (label: string, control: Node, opts: { hint?: string; id?: string; optional?: boolean; extra?: Node } = {}) =>
  h(
    'div',
    { class: 'field' },
    h('div', { class: 'field-label' }, h('label', { for: opts.id }, label, opts.optional ? h('span', { class: 'optional' }, ' (optional)') : null), opts.extra ?? null),
    control,
    h('div', { class: 'field-error', role: 'alert' }),
    opts.hint ? h('div', { class: 'hint' }, opts.hint) : null,
  );

const card = (title: string | undefined, desc: string | undefined, ...children: (Node | null)[]) =>
  h(
    'section',
    { class: 'card' },
    title ? h('div', { class: 'card-head' }, h('h3', {}, title), desc ? h('p', {}, desc) : null) : null,
    h('div', { class: 'card-body' }, ...children),
  );

/** Switch with a title and an optional hint; the whole row toggles it. */
const toggle = (title: string, checked: boolean, onChange: (v: boolean) => void, hint?: string) => {
  const input = h('input', { type: 'checkbox', role: 'switch', checked, on: { change: () => onChange(input.checked) } });
  return h(
    'label',
    { class: 'switch-row' },
    h('span', { class: 'txt' }, h('span', { class: 'switch-title' }, title), hint ? h('span', { class: 'hint' }, hint) : null),
    h('span', { class: 'switch' }, input, h('span', { class: 'track', 'aria-hidden': 'true' })),
  );
};

const checkbox = (label: string, checked: boolean, onChange: (v: boolean) => void, hint?: string) => {
  const id = nextId('cb');
  const input = h('input', { type: 'checkbox', id, checked, on: { change: () => onChange(input.checked) } });
  return h('div', { class: 'checkbox-row', title: hint }, input, h('label', { for: id }, label));
};

/** Button group for a few exclusive choices; it updates its own highlight, callers re-render only if layout changes. */
const segmented = <T extends string>(value: T, options: [T, string][], onChange: (v: T) => void, label: string) => {
  let current = value;
  const group = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label });
  for (const [v, l] of options) {
    const b = h('button', { class: v === value ? 'on' : '', role: 'radio', 'aria-checked': String(v === value) }, l);
    b.addEventListener('click', (e) => {
      e.preventDefault();
      if (v === current) return;
      current = v;
      for (const other of group.querySelectorAll('button')) {
        other.classList.toggle('on', other === b);
        other.setAttribute('aria-checked', String(other === b));
      }
      onChange(v);
    });
    group.append(b);
  }
  return group;
};

const select = <T extends string>(value: T, options: [T, string][], onChange: (v: T) => void, id?: string) => {
  const el = h('select', { id, on: { change: () => onChange(el.value as T) } }, ...options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
  return el;
};

const button = (label: string, onClick: () => void, opts: { primary?: boolean; icon?: string; disabled?: boolean; title?: string; cls?: string } = {}) =>
  h(
    'button',
    {
      class: `button ${opts.primary ? 'primary' : ''} ${opts.cls ?? ''}`,
      disabled: opts.disabled,
      title: opts.title,
      on: { click: (e) => (e.preventDefault(), onClick()) },
    },
    opts.icon ? icon(opts.icon) : null,
    label,
  );

const linkButton = (label: string, onClick: () => void) => h('button', { class: 'link-button', on: { click: (e) => (e.preventDefault(), onClick()) } }, label);

const removeButton = (title: string, onClick: () => void, boxed = false) => {
  const b = iconButton('trash', title, onClick);
  b.classList.add('remove');
  if (boxed) b.classList.add('remove-box');
  return b;
};

// ---- Paths: suggestions while typing --------------------------------------------------------------

type Listing = { entries: { name: string; isDir: boolean }[] } | { message: string };
/** Where suggestions come from: `absolute` paths start with "/", otherwise they are relative to the project. */
interface PathSource {
  key: string;
  absolute: boolean;
  files: boolean;
  list: (dir: string) => Promise<Listing>;
}

const listingCache = new Map<string, { at: number; value: Promise<Listing> }>();
const cachedListing = (key: string, load: () => Promise<Listing>): Promise<Listing> => {
  const hit = listingCache.get(key);
  if (hit && Date.now() - hit.at < 20_000) return hit.value;
  const value = load();
  listingCache.set(key, { at: Date.now(), value });
  // A failed or "not connected" answer is not kept, so the next keystroke asks again.
  void value.then((v) => 'message' in v && listingCache.delete(key));
  return value;
};

const isAbsolutePath = (v: string) => v.startsWith('/') || /^[A-Za-z]:[\\/]/.test(v);
const joinPath = (dir: string, name: string) => (dir === '' ? name : dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`);
const splitPath = (v: string, absolute: boolean): { dir: string; prefix: string } => {
  const norm = v.replace(/\\/g, '/');
  const cut = norm.lastIndexOf('/');
  if (absolute || isAbsolutePath(norm)) {
    if (cut < 0) return { dir: '/', prefix: norm };
    return { dir: cut === 0 ? '/' : norm.slice(0, cut), prefix: norm.slice(cut + 1) };
  }
  return { dir: cut < 0 ? '' : norm.slice(0, cut), prefix: norm.slice(cut + 1) };
};
/** Trims and drops trailing slashes ("/" stays "/"); absolute sources get a leading slash. */
const cleanPath = (v: string, absolute: boolean): string => {
  let p = v.trim().replace(/\\/g, '/');
  if (!p) return '';
  if (absolute && !isAbsolutePath(p)) p = `/${p}`;
  if (!absolute) p = p.replace(/^\.\//, '');
  return p.length > 1 ? p.replace(/\/+$/, '') || '/' : p;
};

const localSource = (files: boolean): PathSource => ({
  key: `local:${activeKey}`,
  absolute: false,
  files,
  list: (dir) =>
    cachedListing(`local:${activeKey}:${dir}`, async () => {
      const r = await request({ type: 'listDir', projectKey: activeKey, side: 'local', path: dir });
      return r.ok ? { entries: r.entries ?? [] } : { message: r.message ?? 'Cannot read this folder.' };
    }),
});

/** Folders on the server; `base` is prepended (mapping paths are relative to the root path). */
const remoteSource = (s: UiServer, base: string, files: boolean): PathSource => ({
  key: `remote:${s.id}:${base}`,
  absolute: true,
  files,
  list: (dir) => {
    const path = base && base !== '/' ? `${base.replace(/\/$/, '')}${dir === '/' ? '' : dir}` || '/' : dir;
    return cachedListing(`remote:${s.id}:${path}`, async () => {
      // A local server never prompts, so it may connect; others use the connection made by Test / Browse.
      const r = await request({ type: 'listDir', projectKey: activeKey, side: 'remote', server: s, secret: secretChanges[s.id], path, connect: s.type === 'local' });
      if (r.ok) return { entries: r.entries ?? [] };
      return { message: r.code === 'notConnected' ? 'Server folders are suggested after Test connection or Browse.' : (r.message ?? 'Cannot list this folder.') };
    });
  },
});

const closeSuggest = () => document.querySelector('.suggest')?.remove();

/**
 * Suggests the folders (and files) under the path being typed: ↑↓ choose, Tab / Enter complete (a folder goes on to
 * list its contents), Esc closes the list. The value is only completed; callers commit it as usual.
 */
const attachSuggest = (input: HTMLInputElement, source: PathSource) => {
  let list: HTMLElement | undefined;
  let items: { name: string; isDir: boolean }[] = [];
  let at = 0;
  let seq = 0;
  let typed = 0;
  const close = () => {
    list?.remove();
    list = undefined;
    items = [];
  };
  const place = () => {
    if (!list) return;
    const box = (input.closest('.adorned, .path-item') ?? input).getBoundingClientRect();
    list.style.left = `${box.left}px`;
    list.style.top = `${box.bottom + 3}px`;
    list.style.width = `${Math.max(box.width, 300)}px`;
  };
  const open = () => {
    if (list) return list;
    closeSuggest();
    list = h('div', { class: 'suggest', role: 'listbox' });
    list.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the field
    document.body.append(list);
    place();
    return list;
  };
  const showMessage = (text: string) => {
    items = [];
    open().replaceChildren(h('div', { class: 'suggest-note' }, text));
  };
  const show = async (typing = false) => {
    const mine = ++seq;
    const { dir, prefix } = splitPath(input.value, source.absolute);
    const listing = await source.list(dir);
    if (mine !== seq || document.activeElement !== input) return;
    if ('message' in listing) return typing ? showMessage(listing.message) : close();
    const lower = prefix.toLowerCase();
    items = listing.entries.filter((e) => (e.isDir || source.files) && e.name.toLowerCase().startsWith(lower) && e.name !== prefix);
    typed = prefix.length;
    if (!items.length) {
      if (!prefix) return close();
      return showMessage(`Nothing in ${dir || 'the project'} starts with “${prefix}” — the path is kept as typed.`);
    }
    at = Math.max(0, Math.min(at, items.length - 1));
    draw();
  };
  const draw = () => {
    const el = open();
    el.replaceChildren(
      ...items.map((e, i) =>
        h(
          'div',
          { class: `suggest-item ${i === at ? 'on' : ''}`, role: 'option', 'aria-selected': String(i === at), on: { click: () => accept(i) } },
          icon(e.isDir ? 'folder' : 'file'),
          h('span', { class: 'mono' }, h('b', {}, e.name.slice(0, typed)), e.name.slice(typed), e.isDir ? '/' : ''),
        ),
      ),
      h('div', { class: 'suggest-note' }, 'Tab to complete · ↑↓ to choose · Esc to close'),
    );
    el.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  const accept = (i: number) => {
    const e = items[i];
    if (!e) return;
    const { dir } = splitPath(input.value, source.absolute);
    input.value = joinPath(dir, e.name) + (e.isDir ? '/' : '');
    input.dispatchEvent(new Event('input'));
    at = 0;
    if (e.isDir) void show(true);
    else close();
  };
  input.addEventListener('focus', () => void show());
  input.addEventListener('input', (e) => {
    if (!e.isTrusted) return;
    at = 0;
    void show(true);
  });
  input.addEventListener('blur', close);
  // Capture phase: runs before the field's own Enter / Escape handling.
  input.addEventListener(
    'keydown',
    (e) => {
      if (!list || (!items.length && e.key !== 'Escape')) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        at = (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        draw();
      } else if (e.key === 'Tab' || e.key === 'Enter') accept(at);
      else if (e.key === 'Escape') close();
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );
};

document.addEventListener('scroll', (e) => !(e.target as Element | null)?.closest?.('.suggest') && closeSuggest(), true);
window.addEventListener('resize', closeSuggest);

/** Path field: monospace input with suggestions and, optionally, a browse button inside its right edge. */
const pathField = (
  value: string,
  onChange: (v: string) => void,
  opts: { source?: PathSource; browse?: () => Promise<string | undefined>; browseTitle?: string; placeholder?: string; id?: string; invalid?: (v: string) => string | undefined; label?: string },
) => {
  const input = textInput(value, onChange, { placeholder: opts.placeholder, id: opts.id, mono: true, invalid: opts.invalid, label: opts.label });
  if (opts.source) {
    const source = opts.source;
    attachSuggest(input, source);
    input.addEventListener('change', () => {
      const clean = cleanPath(input.value, source.absolute);
      if (clean === input.value) return;
      input.value = clean;
      input.dispatchEvent(new Event('input'));
    });
  }
  if (!opts.browse) return input;
  const browse = opts.browse;
  return h(
    'div',
    { class: 'adorned' },
    input,
    iconButton('folder-opened', opts.browseTitle ?? 'Browse…', async () => {
      const picked = await browse();
      if (picked === undefined) return;
      input.value = picked;
      input.dispatchEvent(new Event('input'));
    }),
  );
};

// ---- Folder pickers ------------------------------------------------------------------------------------

const relativeToRoot = (server: UiServer, abs: string): string => {
  const base = (server.rootPath || '/').replace(/\/$/, '');
  if (!base) return abs;
  if (abs === base) return '/';
  return abs.startsWith(`${base}/`) ? abs.slice(base.length) : abs;
};

/** VS Code's own file dialog; `relative` returns project-relative paths where possible. */
const browseLocal = async (current: string, folders = true, relative = true): Promise<string | undefined> => {
  const r = await request({ type: 'browseLocal', projectKey: activeKey, current, folders, relative });
  return r.ok ? r.path : undefined;
};

const parentOf = (p: string) => (p === '/' ? '/' : p.slice(0, p.lastIndexOf('/')) || '/');

/**
 * Folder tree of a server (▸ expands, click selects, double-click toggles, arrow keys move). Folders load on demand
 * over the dialog's connection; the path field accepts a typed folder too.
 */
const pickRemoteFolder = (s: UiServer, start: string): Promise<string | undefined> =>
  new Promise((resolve) => {
    type TreeNode = { dirs?: string[]; error?: string; loading?: boolean };
    const nodes = new Map<string, TreeNode>();
    const open = new Set<string>(['/']);
    let sel = cleanPath(start || s.rootPath || '/', true) || '/';
    let visible: string[] = [];
    const overlay = h('div', { class: 'modal-overlay' });
    const close = (v?: string) => {
      overlay.remove();
      closeSuggest();
      resolve(v);
    };
    const load = async (path: string) => {
      const known = nodes.get(path);
      if (known?.dirs || known?.loading) return;
      nodes.set(path, { loading: true });
      draw(false);
      const r = await request({ type: 'listDir', projectKey: activeKey, side: 'remote', server: s, secret: secretChanges[s.id], path, connect: true });
      nodes.set(path, r.ok ? { dirs: (r.entries ?? []).filter((e) => e.isDir).map((e) => e.name) } : { error: r.message ?? 'Cannot list this folder.' });
      if (overlay.isConnected) draw(false);
    };
    const reveal = async (path: string) => {
      const chain: string[] = [];
      for (let p = path; ; p = parentOf(p)) {
        chain.unshift(p);
        if (p === '/') break;
      }
      for (const p of chain) {
        open.add(p);
        await load(p);
      }
    };
    const toggleNode = (path: string) => {
      if (open.has(path) && path !== '/') open.delete(path);
      else {
        open.add(path);
        void load(path);
      }
      draw();
    };
    const pathInput = textInput(sel, () => undefined, { mono: true, label: 'Folder path' });
    attachSuggest(pathInput, remoteSource(s, '', false));
    pathInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const v = cleanPath(pathInput.value, true) || '/';
      const parent = nodes.get(parentOf(v));
      if (v === '/' || parent?.dirs?.includes(v.slice(v.lastIndexOf('/') + 1))) {
        sel = v;
        void reveal(v).then(() => draw());
      } else close(v); // a typed folder that isn't listed (yet) is used as is
    });
    const tree = h('div', { class: 'tree', role: 'tree', tabindex: '0', 'aria-label': `Folders on ${s.name}` });
    const chosen = h('span', { class: 'chosen' });
    const row = (path: string, name: string, depth: number): HTMLElement[] => {
      const node = nodes.get(path);
      const isOpen = open.has(path);
      const leaf = !!node?.dirs && node.dirs.length === 0;
      visible.push(path);
      const twist = h('span', { class: `twist ${isOpen ? 'open' : ''} ${leaf ? 'leaf' : ''}`, 'data-twist': '1' }, icon(node?.loading ? 'loading codicon-modifier-spin' : 'chevron-right'));
      const el = h(
        'div',
        {
          class: `node ${sel === path ? 'sel' : ''}`,
          role: 'treeitem',
          'aria-selected': String(sel === path),
          'aria-expanded': leaf ? undefined : String(isOpen),
          on: {
            click: (e) => {
              if ((e.target as Element).closest('[data-twist]') && !leaf) return toggleNode(path);
              sel = path;
              pathInput.value = path;
              draw();
            },
            dblclick: () => !leaf && toggleNode(path),
          },
        },
        twist,
        icon(isOpen && !leaf ? 'folder-opened' : 'folder'),
        h('span', { class: 'node-name' }, name),
      );
      el.style.paddingLeft = `${6 + depth * 16}px`;
      const out: HTMLElement[] = [el];
      if (isOpen) {
        if (node?.error) {
          const err = h('div', { class: 'node-note error' }, node.error);
          err.style.paddingLeft = `${28 + (depth + 1) * 16}px`;
          out.push(err);
        }
        for (const d of node?.dirs ?? []) out.push(...row(joinPath(path, d), d, depth + 1));
      }
      return out;
    };
    const draw = (focusTree = true) => {
      visible = [];
      tree.replaceChildren(...row('/', '/', 0));
      chosen.replaceChildren('Selects ', h('span', { class: 'mono' }, sel));
      tree.querySelector('.node.sel')?.scrollIntoView({ block: 'nearest' });
      if (focusTree && document.activeElement !== pathInput) tree.focus();
    };
    tree.addEventListener('keydown', (e) => {
      const i = visible.indexOf(sel);
      const node = nodes.get(sel);
      if (e.key === 'ArrowDown' && i < visible.length - 1) sel = visible[i + 1];
      else if (e.key === 'ArrowUp' && i > 0) sel = visible[i - 1];
      else if (e.key === 'ArrowRight') {
        if (!open.has(sel)) return toggleNode(sel);
        if (node?.dirs?.length) sel = joinPath(sel, node.dirs[0]);
      } else if (e.key === 'ArrowLeft') {
        if (open.has(sel) && sel !== '/') return toggleNode(sel);
        sel = parentOf(sel);
      } else if (e.key === 'Enter') return close(sel);
      else return;
      e.preventDefault();
      pathInput.value = sel;
      draw();
    });
    overlay.addEventListener('mousedown', (e) => e.target === overlay && close());
    overlay.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || document.querySelector('.suggest')) return;
      e.stopPropagation();
      close();
    });
    overlay.append(
      h(
        'div',
        { class: 'modal picker', role: 'dialog', 'aria-label': 'Choose folder' },
        h('div', { class: 'modal-head' }, h('div', { class: 'modal-title' }, `Choose a folder on ${s.name || s.host}`), h('div', { class: 'hint' }, 'Expand folders with ▸, or type a path.')),
        pathInput,
        tree,
        h('div', { class: 'modal-buttons' }, chosen, button('Cancel', () => close()), button('Select', () => close(cleanPath(pathInput.value, true) || sel), { primary: true })),
      ),
    );
    document.body.append(overlay);
    draw();
    void reveal(sel).then(() => overlay.isConnected && draw());
  });

/** Picks a folder on the deployment side: the tree for real servers, VS Code's dialog for local / mounted folders. */
const pickServerFolder = (s: UiServer, start: string) => (s.type === 'local' ? browseLocal(start, true, false) : pickRemoteFolder(s, start));

// ---- Menus ---------------------------------------------------------------------------------------------------

type MenuItem = { label: string; icon?: string; danger?: boolean; keys?: string; disabled?: boolean; run?: () => void } | 'separator';

const closeMenus = () => {
  document.querySelectorAll('.popup-menu').forEach((m) => m.remove());
  document.querySelectorAll('.menu-target').forEach((r) => r.classList.remove('menu-target'));
};

// Pressing outside any menu closes them (one listener, so a stale handler can't close the next menu).
document.addEventListener(
  'mousedown',
  (e) => {
    if (!(e.target as Element | null)?.closest?.('.popup-menu')) closeMenus();
  },
  true,
);

const showMenu = (items: MenuItem[], x: number, y: number, restoreFocus?: HTMLElement): HTMLElement => {
  closeMenus();
  const menu = h('div', { class: 'popup-menu', role: 'menu' });
  for (const item of items) {
    if (item === 'separator') {
      menu.append(h('div', { class: 'menu-separator', role: 'separator' }));
      continue;
    }
    menu.append(
      h(
        'button',
        {
          role: 'menuitem',
          class: item.danger ? 'danger' : '',
          disabled: item.disabled,
          on: {
            click: (e) => {
              e.stopPropagation();
              closeMenus();
              item.run?.();
            },
          },
        },
        h('span', { class: 'menu-icon' }, item.icon ? icon(item.icon) : null),
        h('span', { class: 'menu-label' }, item.label),
        item.keys ? h('span', { class: 'menu-keys' }, item.keys) : null,
      ),
    );
  }
  menu.addEventListener('keydown', (e) => {
    const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      closeMenus();
      restoreFocus?.focus();
    }
  });
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`;
  (menu.querySelector('button:not(:disabled)') as HTMLElement | null)?.focus();
  return menu;
};

const rowOf = (s: UiServer) => listEl?.querySelector<HTMLElement>(`.server[data-id="${CSS.escape(s.id)}"]`) ?? null;

/** Actions on a server; right-click and the header's ⋯ open the same menu without changing the selection. */
const serverMenu = (s: UiServer): MenuItem[] => {
  const p = project();
  return [
    { label: 'Test connection', icon: 'plug', disabled: s.type === 'inplace', run: () => void runTest(s) },
    { label: p?.defaultServer === s.id ? 'Unset default' : 'Use as default', icon: p?.defaultServer === s.id ? 'star-full' : 'star-empty', run: () => toggleDefault(s) },
    'separator',
    { label: 'Rename', icon: 'edit', keys: 'F2', run: () => startRename(s) },
    { label: 'Duplicate', icon: 'copy', keys: `${MOD}D`, run: () => copyServer(s) },
    { label: s.scope === 'project' ? 'Share with all projects' : 'Make visible only for this project', icon: s.scope === 'project' ? 'globe' : 'lock', run: () => setScope(s, s.scope === 'project' ? 'global' : 'project') },
    'separator',
    { label: 'Delete', icon: 'trash', keys: isMac ? '⌘⌫' : 'Delete', danger: true, run: () => removeServer(s) },
  ];
};

const openServerMenu = (s: UiServer, x: number, y: number) => {
  const row = rowOf(s);
  showMenu(serverMenu(s), x, y, row ?? undefined);
  row?.classList.add('menu-target');
};

// ---- Server actions ---------------------------------------------------------------------------------

/** Adds a server to the other projects (connection shared, no mappings) or removes it from them. */
const setScope = (s: UiServer, scope: 'project' | 'global') => {
  s.scope = scope;
  if (scope === 'project') {
    for (const other of projects) if (other.key !== activeKey) other.servers = other.servers.filter((x) => x.id !== s.id);
  } else {
    for (const other of projects) {
      if (other.key === activeKey || other.servers.some((x) => x.id === s.id)) continue;
      other.servers.push({ ...JSON.parse(JSON.stringify(s)), mappings: [], excludedLocal: [], excludedRemote: [] });
    }
  }
  markDirty(s);
  if (currentServer() === s) renderContent();
};

/** New servers are shared with all projects (their mappings stay per project); "Visible only for this project" is off. */
const addServer = (type: ServerType = 'sftp') => {
  const p = project();
  if (!p) return;
  const names = new Set(p.servers.map((s) => s.name));
  let name = 'New server';
  for (let i = 2; names.has(name); i++) name = `New server ${i}`;
  const server: UiServer = {
    id: newId(),
    name,
    type,
    scope: 'global',
    host: type === 'webdav' ? 'https://' : '',
    port: DEFAULT_PORTS[type],
    username: '',
    auth: type === 'sftp' ? 'password' : undefined,
    webdavAuth: type === 'webdav' ? 'basic' : undefined,
    rootPath: type === 'local' ? '' : '/',
    webUrl: '',
    passive: true,
    mappings: [{ local: '', remote: '/', web: '/' }],
    excludedLocal: [],
    excludedRemote: [],
  };
  p.servers.push(server);
  if (!p.defaultServer) p.defaultServer = server.id;
  query = '';
  selection = { kind: 'server', id: server.id };
  tab = 'connection';
  setScope(server, 'global');
  render();
  rowOf(server)?.scrollIntoView({ block: 'nearest' });
  startRename(server);
};

const removeServer = (s: UiServer) => {
  const p = project();
  if (!p) return;
  const idx = p.servers.indexOf(s);
  if (idx < 0) return;
  p.servers.splice(idx, 1);
  if (s.scope === 'global') for (const other of projects) other.servers = other.servers.filter((x) => x.id !== s.id);
  if (p.defaultServer === s.id) p.defaultServer = undefined;
  for (const x of projects) for (const g of x.groups) g.servers = g.servers.filter((id) => id !== s.id);
  delete secretChanges[s.id];
  dirtyIds.delete(s.id);
  if (selection?.kind === 'server' && selection.id === s.id) {
    const next = p.servers[Math.min(idx, p.servers.length - 1)];
    selection = next ? { kind: 'server', id: next.id } : undefined;
  }
  markDirty();
  render();
};

const copyServer = (s: UiServer) => {
  const p = project();
  if (!p) return;
  const copy: UiServer = JSON.parse(JSON.stringify(s));
  copy.id = newId();
  const names = new Set(p.servers.map((x) => x.name));
  let name = `${s.name} (copy)`;
  for (let i = 2; names.has(name); i++) name = `${s.name} (copy ${i})`;
  copy.name = name;
  copy.trustedCertificateFingerprint = undefined;
  p.servers.splice(p.servers.indexOf(s) + 1, 0, copy);
  if (copy.scope === 'global') setScope(copy, 'global');
  selection = { kind: 'server', id: copy.id };
  markDirty(copy);
  render();
  startRename(copy);
};

const toggleDefault = (s: UiServer) => {
  const p = project();
  if (!p) return;
  p.defaultServer = p.defaultServer === s.id ? undefined : s.id;
  markDirty(s);
  if (currentServer() === s) renderHead();
};

/** Rename in place in the server list (PhpStorm: Rename… / Shift+F6). */
const startRename = (s: UiServer) => {
  const row = rowOf(s);
  const name = row?.querySelector('.name');
  if (!row || !name) return;
  const input = h('input', { type: 'text', class: 'rename', value: s.name, spellcheck: 'false', 'aria-label': 'Server name' });
  let done = false;
  const finish = (commit: boolean) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (commit && v && v !== s.name) {
      s.name = v;
      markDirty(s);
      if (currentServer() === s) renderHead();
    }
    renderList();
    rowOf(s)?.focus();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
  name.replaceWith(input);
  input.focus();
  input.select();
};

const runTest = async (s: UiServer) => {
  const started = Date.now();
  testResults.set(s.id, { running: true, message: 'Connecting…' });
  refreshTest(s);
  const r = await request({ type: 'test', projectKey: activeKey, server: s, secret: secretChanges[s.id] });
  testResults.set(s.id, { ok: r.ok, message: r.message ?? (r.ok ? 'Connected.' : 'Failed.'), ms: Date.now() - started });
  // A working connection makes the server's folders available as suggestions.
  for (const key of listingCache.keys()) if (key.startsWith(`remote:${s.id}:`)) listingCache.delete(key);
  refreshTest(s);
};

const refreshTest = (s: UiServer) => {
  updateRow(s);
  if (currentServer() === s) renderTestPill(s);
};

// ---- Sidebar ---------------------------------------------------------------------------------------

const isSelected = (id: string) => (selection?.kind === 'server' || selection?.kind === 'group') && selection.id === id;

/** Marks the selection in the list in place, so the clicked row keeps its (natural) focus. */
const applySelection = () => {
  for (const row of listEl.querySelectorAll<HTMLElement>('.server, .group-row')) {
    const on = isSelected(row.dataset.id ?? '');
    row.classList.toggle('selected', on);
    row.setAttribute('aria-selected', String(on));
    row.tabIndex = on ? 0 : -1;
  }
  sidebarEl.querySelector('.nav-item')?.classList.toggle('selected', selection?.kind === 'options');
  const id = selection?.kind === 'server' ? selection.id : undefined;
  for (const s of project()?.servers ?? []) if (testResults.has(s.id) || s.id === id) updateRow(s);
};

/**
 * Shows a server without rebuilding the list: re-creating the clicked row (and focusing it from code) while VS Code
 * moves focus into the webview made the next click get lost. Keyboard navigation moves focus explicitly.
 */
const selectServer = (id: string, focus = false) => {
  const prev = selection?.kind === 'server' ? selection.id : undefined;
  selection = { kind: 'server', id };
  applySelection();
  const old = prev && project()?.servers.find((s) => s.id === prev);
  if (old) updateRow(old);
  renderContent();
  if (focus) listEl.querySelector<HTMLElement>('.server.selected')?.focus();
};

const rowStatus = (s: UiServer): Node => {
  const t = testResults.get(s.id);
  if (!t || (selection?.kind === 'server' && selection.id === s.id)) return document.createTextNode(subline(s));
  if (t.running) return h('span', {}, 'Connecting…');
  return t.ok ? h('span', { class: 'ok' }, `✓ Connected · ${t.ms} ms`) : h('span', { class: 'fail', title: t.message }, `✕ ${t.message}`);
};

const serverRow = (s: UiServer, visibleIds: string[]) => {
  const p = project();
  const selected = selection?.kind === 'server' && selection.id === s.id;
  return h(
    'div',
    {
      class: `server ${selected ? 'selected' : ''}`,
      role: 'option',
      tabindex: selected || (!currentServer() && visibleIds[0] === s.id) ? '0' : '-1',
      'data-id': s.id,
      'aria-selected': String(selected),
      title: `${TYPE_LABELS[s.type]} · ${subline(s)}`,
      on: {
        click: () => !isSelected(s.id) && selectServer(s.id),
        dblclick: () => startRename(s),
        contextmenu: (e) => {
          e.preventDefault();
          const me = e as MouseEvent;
          openServerMenu(s, me.clientX, me.clientY);
        },
        keydown: (e) => {
          const ke = e as KeyboardEvent;
          if ((ke.target as HTMLElement).tagName === 'INPUT') return;
          const mod = ke.metaKey || ke.ctrlKey;
          const i = visibleIds.indexOf(s.id);
          const next = ke.key === 'ArrowDown' ? visibleIds[i + 1] : ke.key === 'ArrowUp' ? visibleIds[i - 1] : undefined;
          if (next) return void (ke.preventDefault(), selectServer(next, true));
          if (ke.key === 'F2' || (ke.key === 'F6' && ke.shiftKey)) return void (ke.preventDefault(), startRename(s));
          if (mod && ke.key === 'd') return void (ke.preventDefault(), copyServer(s));
          if ((mod && ke.key === 'Backspace') || ke.key === 'Delete') return void (ke.preventDefault(), removeServer(s));
          if (ke.key === 'ContextMenu' || (ke.shiftKey && ke.key === 'F10')) {
            ke.preventDefault();
            const r = (ke.currentTarget as HTMLElement).getBoundingClientRect();
            openServerMenu(s, r.left + 24, r.bottom);
          }
        },
      },
    },
    typeTile(s.type),
    h('span', { class: 'name' }, s.name || '(unnamed)', dirtyIds.has(s.id) ? h('span', { class: 'dirty-dot', title: 'Unsaved changes' }) : null),
    p?.defaultServer === s.id ? h('span', { class: 'badge' }, 'Default') : h('span', {}),
    h('span', { class: 'sub' }, rowStatus(s)),
  );
};

/**
 * Refreshes one row's contents in place. The row element itself stays: replacing it between mousedown and mouseup
 * (an edit committed on blur) would swallow the click that caused the blur.
 */
const updateRow = (s: UiServer) => {
  const row = rowOf(s);
  if (!row) return renderList();
  const fresh = serverRow(s, []);
  row.title = fresh.title;
  row.replaceChildren(...fresh.childNodes);
};

// ---- Server groups ----------------------------------------------------------------------------------

const groupSub = (g: UiGroup): string => {
  const names = g.servers.map((id) => project()?.servers.find((s) => s.id === id)?.name).filter(Boolean);
  return names.length ? names.join(', ') : 'No servers yet';
};

const addGroup = () => {
  const p = project();
  if (!p) return;
  const names = new Set(p.groups.map((g) => g.name));
  let name = 'New group';
  for (let i = 2; names.has(name); i++) name = `New group ${i}`;
  // Starts with the selected server, the usual first member.
  const sel = selection?.kind === 'server' ? selection.id : undefined;
  const group: UiGroup = { id: newId(), name, servers: sel ? [sel] : [] };
  p.groups.push(group);
  selection = { kind: 'group', id: group.id };
  markDirty();
  render();
  contentEl.querySelector<HTMLInputElement>('.server-name')?.select();
};

const removeGroup = (g: UiGroup) => {
  const p = project();
  if (!p) return;
  const idx = p.groups.indexOf(g);
  p.groups.splice(idx, 1);
  if (p.defaultServer === g.id) p.defaultServer = undefined;
  if (selection?.kind === 'group' && selection.id === g.id) {
    const next = p.groups[Math.min(idx, p.groups.length - 1)];
    selection = next ? { kind: 'group', id: next.id } : p.servers[0] ? { kind: 'server', id: p.servers[0].id } : undefined;
  }
  markDirty();
  render();
};

const toggleGroupDefault = (g: UiGroup) => {
  const p = project();
  if (!p) return;
  p.defaultServer = p.defaultServer === g.id ? undefined : g.id;
  markDirty();
  render();
};

const groupMenu = (g: UiGroup): MenuItem[] => {
  const isDefault = project()?.defaultServer === g.id;
  return [
    { label: isDefault ? 'Unset default' : 'Use as default', icon: isDefault ? 'star-full' : 'star-empty', run: () => toggleGroupDefault(g) },
    'separator',
    { label: 'Delete group', icon: 'trash', danger: true, run: () => removeGroup(g) },
  ];
};

const groupRow = (g: UiGroup) => {
  const selected = isSelected(g.id);
  return h(
    'div',
    {
      class: `server group-row ${selected ? 'selected' : ''}`,
      role: 'option',
      tabindex: selected ? '0' : '-1',
      'data-id': g.id,
      'aria-selected': String(selected),
      title: `Server group · ${groupSub(g)}`,
      on: {
        click: () => {
          if (isSelected(g.id)) return;
          selection = { kind: 'group', id: g.id };
          applySelection();
          renderContent();
        },
        contextmenu: (e) => {
          e.preventDefault();
          const me = e as MouseEvent;
          showMenu(groupMenu(g), me.clientX, me.clientY);
        },
        keydown: (e) => {
          const ke = e as KeyboardEvent;
          if ((ke.metaKey && ke.key === 'Backspace') || ke.key === 'Delete') return void (ke.preventDefault(), removeGroup(g));
        },
      },
    },
    groupTile(),
    h('span', { class: 'name' }, g.name || '(unnamed)'),
    project()?.defaultServer === g.id ? h('span', { class: 'badge' }, 'Default') : h('span', {}),
    h('span', { class: 'sub' }, `${g.servers.length} server${g.servers.length === 1 ? '' : 's'} · ${groupSub(g)}`),
  );
};

/** The page of a server group: its name, default flag and member servers. */
const renderGroup = (g: UiGroup) => {
  const p = project()!;
  const nameInput = h('input', {
    type: 'text',
    class: 'server-name',
    value: g.name,
    spellcheck: 'false',
    'aria-label': 'Group name',
    on: {
      input: () => {
        g.name = nameInput.value;
        markDirty();
        const row = listEl.querySelector<HTMLElement>(`.group-row[data-id="${CSS.escape(g.id)}"] .name`);
        if (row) row.textContent = g.name || '(unnamed)';
      },
      keydown: (e) => (e as KeyboardEvent).key === 'Enter' && nameInput.blur(),
    },
  });
  const isDefault = p.defaultServer === g.id;
  const star = iconButton(isDefault ? 'star-full' : 'star-empty', isDefault ? 'Default (click to unset)' : 'Use as default', () => toggleGroupDefault(g));
  star.classList.toggle('starred', isDefault);
  const more = iconButton('ellipsis', 'More actions', () => {
    const r = more.getBoundingClientRect();
    showMenu(groupMenu(g), r.right - 230, r.bottom + 4);
  });
  const meta = h('div', { class: 'server-meta' }, `Server group · ${g.servers.length} server${g.servers.length === 1 ? '' : 's'}`);
  const members = h(
    'div',
    { class: 'members', role: 'group', 'aria-label': 'Servers in this group' },
    ...p.servers.map((s) => {
      const id = nextId('member');
      const input = h('input', {
        type: 'checkbox',
        id,
        checked: g.servers.includes(s.id),
        on: {
          change: () => {
            // Members keep the server list's order (the first one serves single-server actions).
            const set = new Set(g.servers);
            if (input.checked) set.add(s.id);
            else set.delete(s.id);
            g.servers = p.servers.filter((x) => set.has(x.id)).map((x) => x.id);
            meta.textContent = `Server group · ${g.servers.length} server${g.servers.length === 1 ? '' : 's'}`;
            markDirty();
            renderList();
          },
        },
      });
      return h('label', { class: 'member', for: id }, input, typeTile(s.type), h('span', { class: 'name' }, s.name), h('span', { class: 'sub' }, subline(s)));
    }),
  );
  bodyEl = undefined;
  lastView = 'group';
  contentEl.replaceChildren(
    h('div', { class: 'page-head' }, h('div', { class: 'title-row' }, groupTile('lg'), h('div', { class: 'title-text' }, nameInput, meta), h('div', { class: 'actions' }, star, more))),
    h(
      'div',
      { class: 'scroll' },
      card('Servers in this group', 'Upload to the group (as default server, from Upload To…, after commit or as a task) goes to every checked server.', p.servers.length ? members : h('p', { class: 'hint' }, 'Add servers first.')),
      card(
        undefined,
        undefined,
        h('p', { class: 'hint' }, 'Remote Host, Download, Compare and Sync work with one server: with the group as default they use its first server.'),
      ),
    ),
  );
};

/** Server list only (the search field and footer stay, so typing in the search keeps focus). */
const renderList = () => {
  if (!listEl) return;
  const p = project();
  const servers = p?.servers ?? [];
  const q = query.trim().toLowerCase();
  const match = (s: UiServer) => !q || `${s.name} ${s.host} ${s.username ?? ''} ${s.rootPath}`.toLowerCase().includes(q);
  const own = servers.filter((s) => s.scope === 'project' && match(s));
  const shared = servers.filter((s) => s.scope === 'global' && match(s));
  const visibleIds = [...own, ...shared].map((s) => s.id);
  const scrollTop = listEl.scrollTop;
  const groups: Node[] = [];
  if (own.length) groups.push(h('div', { class: 'group-label' }, 'This project'), ...own.map((s) => serverRow(s, visibleIds)));
  if (shared.length) groups.push(h('div', { class: 'group-label', title: 'Shared with all projects; mappings stay per project.' }, 'All projects'), ...shared.map((s) => serverRow(s, visibleIds)));
  if (!servers.length) groups.push(h('div', { class: 'empty' }, 'No servers yet.'));
  else if (!visibleIds.length) groups.push(h('div', { class: 'empty' }, 'No servers match.'));
  const serverGroups = (p?.groups ?? []).filter((g) => !q || g.name.toLowerCase().includes(q));
  if (servers.length) {
    groups.push(
      h(
        'div',
        { class: 'group-label with-action', title: 'Upload to a group goes to all its servers.' },
        h('span', {}, 'Server groups'),
        iconButton('add', 'New server group', () => addGroup()),
      ),
      ...serverGroups.map((g) => groupRow(g)),
    );
  }
  listEl.replaceChildren(...groups);
  listEl.scrollTop = scrollTop;
};

const renderSidebar = () => {
  const projectPicker =
    projects.length > 1
      ? h(
          'div',
          { class: 'project-select' },
          select(
            activeKey,
            projects.map((x) => [x.key, x.name]),
            (v) => {
              activeKey = v;
              const first = project()?.servers[0];
              selection = first ? { kind: 'server', id: first.id } : undefined;
              render();
            },
            'project',
          ),
        )
      : null;
  const search = h('input', {
    type: 'text',
    value: query,
    placeholder: 'Search servers',
    'aria-label': 'Search servers',
    spellcheck: 'false',
    on: {
      input: () => {
        query = search.value;
        renderList();
      },
      keydown: (e) => {
        if ((e as KeyboardEvent).key === 'ArrowDown') (listEl.querySelector('.server') as HTMLElement | null)?.focus();
        if ((e as KeyboardEvent).key === 'Escape' && search.value) {
          e.stopPropagation();
          search.value = query = '';
          renderList();
        }
      },
    },
  });
  listEl = h('div', { class: 'server-list', role: 'listbox', 'aria-label': 'Servers' });
  const options = h(
    'button',
    {
      class: `nav-item ${selection?.kind === 'options' ? 'selected' : ''}`,
      on: {
        click: () => {
          selection = { kind: 'options' };
          applySelection();
          renderContent();
        },
      },
    },
    icon('settings-gear'),
    'Options',
  );
  sidebarEl.replaceChildren(
    ...(projectPicker ? [projectPicker] : []),
    h('div', { class: 'side-search' }, h('label', { class: 'search' }, icon('search'), search)),
    listEl,
    h('div', { class: 'side-foot' }, button('Add server', () => addServer(), { icon: 'add', cls: 'add-server' }), options),
  );
  renderList();
};

// ---- Content header ------------------------------------------------------------------------------

let headEl: HTMLElement | undefined;
let metaEl: HTMLElement | undefined;
let testPillEl: HTMLElement | undefined;

const metaText = (s: UiServer) => `${subline(s)} · ${TYPE_LABELS[s.type]} · ${s.scope === 'project' ? 'This project only' : 'All projects'}`;

const refreshMeta = (s: UiServer) => {
  if (metaEl) metaEl.textContent = metaText(s);
  const tile = headEl?.querySelector('.title-row > .tile');
  tile?.replaceWith(typeTile(s.type, 'lg'));
};

const renderTestPill = (s: UiServer) => {
  if (!testPillEl) return;
  const t = testResults.get(s.id);
  testPillEl.replaceChildren();
  testPillEl.className = 'test-pill';
  if (!t) return;
  testPillEl.classList.add(t.running ? 'running' : t.ok ? 'ok' : 'fail');
  testPillEl.title = t.message;
  testPillEl.append(icon(t.running ? 'loading codicon-modifier-spin' : t.ok ? 'check' : 'error'), h('span', {}, t.running ? 'Connecting…' : t.ok ? `Connected · ${t.ms} ms` : t.message));
};

const renderHead = () => {
  const s = currentServer();
  const p = project();
  if (!s || !p || !headEl) return;
  const nameInput = h('input', {
    type: 'text',
    class: 'server-name',
    value: s.name,
    spellcheck: 'false',
    'aria-label': 'Server name',
    on: {
      input: () => {
        s.name = nameInput.value;
        markDirty(s);
      },
      blur: () => {
        if (nameInput.value.trim() !== nameInput.value) {
          s.name = nameInput.value = nameInput.value.trim();
          markDirty(s);
        }
      },
      keydown: (e) => (e as KeyboardEvent).key === 'Enter' && nameInput.blur(),
    },
  });
  metaEl = h('div', { class: 'server-meta' }, metaText(s));
  testPillEl = h('span', { class: 'test-pill' });
  const isDefault = p.defaultServer === s.id;
  const star = iconButton(isDefault ? 'star-full' : 'star-empty', isDefault ? 'Default server (click to unset)' : 'Use as default server', () => toggleDefault(s));
  star.classList.toggle('starred', isDefault);
  const more = iconButton('ellipsis', 'More actions', () => {
    const r = more.getBoundingClientRect();
    openServerMenu(s, r.right - 230, r.bottom + 4);
  });
  const testing = testResults.get(s.id)?.running;
  const counts: Record<Tab, number> = { connection: 0, mappings: s.mappings.length, excluded: s.excludedLocal.length + s.excludedRemote.length };
  const tabs: [Tab, string][] = [
    ['connection', 'Connection'],
    ['mappings', 'Mappings'],
    ['excluded', 'Excluded Paths'],
  ];
  headEl.replaceChildren(
    h(
      'div',
      { class: 'title-row' },
      typeTile(s.type, 'lg'),
      h('div', { class: 'title-text' }, nameInput, metaEl),
      h('div', { class: 'actions' }, testPillEl, s.type === 'inplace' ? null : button('Test connection', () => void runTest(s), { icon: 'plug', disabled: testing }), star, more),
    ),
    h(
      'div',
      { class: 'tabs', role: 'tablist' },
      ...tabs.map(([t, label]) =>
        h(
          'button',
          { role: 'tab', class: tab === t ? 'active' : '', 'aria-selected': String(tab === t), on: { click: () => ((tab = t), renderContent()) } },
          label,
          counts[t] ? h('span', { class: 'count' }, String(counts[t])) : null,
        ),
      ),
    ),
  );
  renderTestPill(s);
};

// ---- Connection tab ----------------------------------------------------------------------------------

// One aligned form, like PhpStorm's dialog: labels in a narrow column, one line per setting, hairlines between sections.

/** A form line: right-aligned label, the controls, then the error and an optional hint under the controls. */
const row = (label: string, controls: (Node | null)[], opts: { id?: string; hint?: string } = {}) =>
  h(
    'div',
    { class: 'field frow' },
    h('label', { class: 'frow-label', for: opts.id }, label),
    h('div', { class: 'frow-ctl' }, ...controls),
    h('div', { class: 'field-error', role: 'alert' }),
    opts.hint ? h('div', { class: 'hint' }, opts.hint) : null,
  );

const section = (caption: string | undefined, ...rows: (Node | null)[]) => h('section', { class: 'form-sec' }, caption ? h('div', { class: 'form-cap' }, caption) : null, ...rows);

const sized = <T extends HTMLElement>(el: T, cls: string): T => (el.classList.add(cls), el);
const unit = (text: string) => h('span', { class: 'unit' }, text);
const note = (text: string) => h('span', { class: 'note' }, text);

const secretField = (s: UiServer, kind: 'password' | 'passphrase') => {
  const has = kind === 'password' ? secrets[s.id]?.hasPassword : secrets[s.id]?.hasPassphrase;
  const change = secretChanges[s.id];
  const saveKey = kind === 'password' ? 'savePassword' : 'savePassphrase';
  const id = `secret-${kind}`;
  if (has && !change) {
    return h(
      'div',
      { class: 'secret-saved', title: 'Saved in the system keychain' },
      icon('lock'),
      h('span', {}, 'In keychain'),
      linkButton('Change', () => {
        secretFor(s.id);
        renderBody();
        (document.getElementById(id) as HTMLInputElement | null)?.focus();
      }),
      linkButton('Forget', () => {
        // Saving with savePassword/savePassphrase false and no value forgets the stored secret.
        secretFor(s.id)[saveKey] = false;
        markDirty(s);
        renderBody();
      }),
    );
  }
  const keeps = has && change?.[saveKey] !== false;
  const input = textInput(
    change?.[kind] ?? '',
    (v) => {
      secretFor(s.id)[kind] = v;
      markDirty(s);
    },
    { type: 'password', id, placeholder: keeps ? 'Empty: keep the saved one' : kind === 'password' ? 'Asked on connect if empty' : 'Asked on connect if needed' },
  );
  const remember = checkbox(
    'Remember',
    change ? change[saveKey] : true,
    (v) => {
      secretFor(s.id)[saveKey] = v;
      markDirty(s);
    },
    'Store it in the system keychain',
  );
  return h('div', { class: 'secret-field' }, input, remember);
};

const portValidator = (v: string) => (v === '' || (/^\d+$/.test(v) && +v > 0 && +v < 65536) ? undefined : 'Port must be 1–65535');
const urlValidator = (v: string) => (/^https?:\/\/.+/.test(v) ? undefined : 'Enter an http(s) URL');

const changeType = (s: UiServer, t: ServerType) => {
  if (s.port === undefined || s.port === DEFAULT_PORTS[s.type]) s.port = DEFAULT_PORTS[t];
  if (t === 'sftp' && !s.auth) s.auth = 'password';
  if (t === 'webdav') {
    if (!s.webdavAuth) s.webdavAuth = 'basic';
    if (!/^https?:\/\//.test(s.host)) s.host = s.host ? `https://${s.host}` : 'https://';
  } else if (s.type === 'webdav') s.host = s.host.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (t === 'local' && s.type !== 'local') s.rootPath = '';
  if (t !== 'local' && (s.type === 'local' || s.type === 'inplace')) s.rootPath = '/';
  // In place: the project folder is the server; each mapping only gives the web path of a local folder.
  if (t === 'inplace') s.mappings.forEach((m) => (m.remote = `/${m.local.replace(/^\/+/, '')}`));
  s.type = t;
  markDirty(s);
  renderContent();
};

const serverSection = (s: UiServer) => {
  const fam = family(s.type);
  const types = h(
    'div',
    { class: 'type-tabs', role: 'radiogroup', 'aria-label': 'Server type' },
    ...FAMILIES.map(([f, title, desc]) =>
      h(
        'button',
        {
          class: `type-tab fam-${f} ${fam === f ? 'on' : ''}`,
          role: 'radio',
          'aria-checked': String(fam === f),
          title: desc,
          on: { click: (e) => (e.preventDefault(), fam !== f && changeType(s, f)) },
        },
        glyph(f),
        h('span', {}, title),
      ),
    ),
  );
  const rows: Node[] = [row('Type', [types])];
  if (s.type === 'inplace') {
    rows.push(row('', [note('The web server already serves this project (it lies under its document root), so nothing is copied. Mappings give the web path of each folder for Open in Browser.')]));
  } else if (s.type === 'local') {
    const folder = pathField(s.rootPath, (v) => ((s.rootPath = v), markDirty(s)), {
      id: 'folder',
      placeholder: '/path/to/mounted/folder',
      browse: () => browseLocal(s.rootPath, true, false),
      source: remoteSource(s, '', false),
      invalid: (v) => (v.trim() ? undefined : 'Choose the target folder'),
    });
    rows.push(row('Folder', [folder], { id: 'folder', hint: 'Local disk, network share or mounted volume.' }));
  } else if (s.type === 'webdav') {
    const url = textInput(s.host, (v) => ((s.host = v.trim()), markDirty(s)), { id: 'host', mono: true, placeholder: 'https://cloud.example.com/remote.php/dav/files/me', invalid: urlValidator });
    rows.push(row('URL', [sized(url, 'grow')], { id: 'host' }));
  } else {
    const host = textInput(s.host, (v) => ((s.host = v.trim()), markDirty(s)), { id: 'host', mono: true, placeholder: 'example.com', invalid: (v) => (v.trim() ? undefined : 'Host is required') });
    const port = textInput(s.port?.toString(), (v) => ((s.port = v ? Number(v) : undefined), markDirty(s)), { id: 'port', mono: true, label: 'Port', placeholder: String(DEFAULT_PORTS[s.type] ?? ''), invalid: portValidator });
    let security: HTMLSelectElement | null = null;
    if (fam === 'ftp') {
      security = select(
        s.type,
        [
          ['ftp', 'No encryption'],
          ['ftps', 'Explicit TLS (FTPS)'],
          ['ftps-implicit', 'Implicit TLS'],
        ],
        (t) => changeType(s, t),
        'ftp-security',
      );
      security.setAttribute('aria-label', 'FTP security');
    }
    rows.push(row('Host', [sized(host, 'grow'), sized(unit(':'), 'sep'), sized(port, 'port'), security], { id: 'host' }));
  }
  return section('Server', ...rows);
};

const loginSection = (s: UiServer) => {
  if (s.type === 'local' || s.type === 'inplace') return null;
  const rows: Node[] = [];
  const user = sized(textInput(s.username, (v) => ((s.username = v), markDirty(s)), { id: 'username', placeholder: 'user' }), 'short');
  const password = () => row('Password', [secretField(s, 'password')], { id: 'secret-password' });
  if (s.type === 'sftp') {
    const method = segmented(
      s.auth ?? 'password',
      [
        ['password', 'Password'],
        ['key', 'Key pair'],
        ['agent', 'Agent'],
        ['openssh', '~/.ssh/config'],
      ],
      (v) => {
        s.auth = v;
        markDirty(s);
        renderBody();
      },
      'Authentication method',
    );
    rows.push(row('Username', [user, method], { id: 'username' }));
    if (s.auth === 'key') {
      const key = pathField(s.privateKeyPath ?? '', (v) => ((s.privateKeyPath = v), markDirty(s)), {
        id: 'key',
        placeholder: '~/.ssh/id_ed25519 (OpenSSH or PuTTY)',
        browse: () => browseLocal(s.privateKeyPath ?? '', false, false),
        invalid: (v) => (v.trim() ? undefined : 'Private key file is required'),
      });
      rows.push(row('Private key', [key], { id: 'key' }), row('Passphrase', [secretField(s, 'passphrase')], { id: 'secret-passphrase' }));
    } else if (s.auth === 'openssh') {
      const alias = textInput(s.sshConfigHost, (v) => ((s.sshConfigHost = v), markDirty(s)), { id: 'alias', mono: true, placeholder: s.host || 'Host alias' });
      rows.push(
        row('Host alias', [sized(alias, 'short'), unit('optional')], {
          id: 'alias',
          hint: 'HostName, User, Port, IdentityFile and ProxyJump come from ~/.ssh/config, keys from the SSH agent. Empty: the host above.',
        }),
      );
    } else if (s.auth === 'agent') {
      rows.push(row('', [note('Keys come from the running SSH agent (SSH_AUTH_SOCK, or Pageant on Windows).')]));
    } else {
      rows.push(password());
    }
  } else if (s.type === 'webdav') {
    const none = s.webdavAuth === 'none';
    const method = segmented(
      s.webdavAuth ?? 'basic',
      [
        ['basic', 'Basic'],
        ['digest', 'Digest'],
        ['none', 'None'],
      ],
      (v) => {
        s.webdavAuth = v;
        markDirty(s);
        renderBody();
      },
      'Authentication method',
    );
    user.disabled = none;
    rows.push(row('Username', [user, method], { id: 'username' }));
    if (!none) rows.push(password());
  } else {
    const anonymous = s.username === 'anonymous';
    user.disabled = anonymous;
    const anon = checkbox('Anonymous', anonymous, (v) => {
      s.username = v ? 'anonymous' : '';
      markDirty(s);
      renderBody();
    });
    rows.push(row('Username', [user, anon], { id: 'username' }));
    if (!anonymous) rows.push(password());
  }
  return section('Login', ...rows);
};

const pathsSection = (s: UiServer) => {
  const rows: Node[] = [];
  if (s.type !== 'local' && s.type !== 'inplace') {
    const root = pathField(s.rootPath, (v) => ((s.rootPath = v), markDirty(s)), {
      id: 'root-path',
      placeholder: '/',
      browse: () => pickRemoteFolder(s, s.rootPath),
      browseTitle: 'Browse server…',
      source: remoteSource(s, '', false),
    });
    const detect = async () => {
      const r = await request({ type: 'detectRoot', projectKey: activeKey, server: s, secret: secretChanges[s.id] });
      if (r.ok && r.path) {
        s.rootPath = r.path;
        const input = document.getElementById('root-path') as HTMLInputElement | null;
        if (input) input.value = r.path;
        markDirty(s);
      } else {
        testResults.set(s.id, { ok: false, message: r.message ?? 'Cannot detect the root path.' });
        refreshTest(s);
      }
    };
    root.append(iconButton('wand', 'Autodetect (the login folder on the server)', () => void detect()));
    rows.push(row('Root path', [root], { id: 'root-path', hint: 'Mapping paths and the Remote Host are relative to it.' }));
  }
  const web = textInput(s.webUrl, (v) => ((s.webUrl = v), markDirty(s)), { id: 'web-url', mono: true, placeholder: 'https://example.com — for Open in Browser', invalid: (v) => (!v ? undefined : urlValidator(v)) });
  rows.push(row('Web server URL', [sized(web, 'grow')], { id: 'web-url' }));
  return section(s.type === 'inplace' ? 'Web' : 'Paths', ...rows);
};

const scopeRow = (s: UiServer) =>
  row('', [
    checkbox('Visible only for this project', s.scope === 'project', (v) => setScope(s, v ? 'project' : 'global')),
    note(s.scope === 'project' ? 'Stored in .vscode/iremote.json, listed only here.' : 'Off: shared with all projects; mappings stay per project.'),
  ]);

const advancedRows = (s: UiServer): { rows: Node[]; summary: string } => {
  const rows: Node[] = [];
  const num = (value: number | undefined, onChange: (v: string) => void, id: string, placeholder: string, label?: string) =>
    sized(textInput(value?.toString(), onChange, { id, placeholder, label }), 'num');
  const keepAlive = (placeholder: string) => num(s.keepAliveSeconds, (v) => ((s.keepAliveSeconds = v ? Number(v) : undefined), markDirty(s)), 'keepalive', placeholder, 'Keep-alive interval (s)');
  const maxConn = num(s.maxConnections, (v) => ((s.maxConnections = v ? Math.max(1, Number(v)) : undefined), markDirty(s)), 'max-conn', s.type === 'sftp' ? '2' : '4');
  const checks: Node[] = [];
  if (s.type === 'sftp') {
    const jump = textInput(s.jumpHost, (v) => ((s.jumpHost = v), markDirty(s)), { id: 'jump', mono: true, placeholder: 'user@bastion.example.com:22 — optional (ProxyJump)' });
    rows.push(row('Jump host', [sized(jump, 'grow')], { id: 'jump' }), row('Connections', [maxConn, unit('max.'), unit('Keep-alive'), keepAlive('30'), unit('s')], { id: 'max-conn' }));
    checks.push(
      checkbox('Use sudo to run SFTP server', !!s.sudo, (v) => ((s.sudo = v || undefined), markDirty(s), renderBody()), 'Edit files owned by root or the web server user. Needs passwordless sudo for sftp-server (sudo -n).'),
      checkbox('Shell commands for content comparison', !!s.allowShellCommands, (v) => ((s.allowShellCommands = v), markDirty(s)), 'Runs sha1sum on the server instead of downloading files to compare them.'),
    );
  } else if (s.type.startsWith('ftp')) {
    const cmd = textInput(s.keepAliveCommand, (v) => ((s.keepAliveCommand = v || undefined), markDirty(s)), { id: 'keepalive-cmd', mono: true, placeholder: 'NOOP', label: 'Keep-alive command' });
    const encoding = select((s.encoding ?? 'utf8') as string, ENCODINGS.map((e) => [e, e]), (v) => ((s.encoding = v === 'utf8' ? undefined : v), markDirty(s)), 'encoding');
    encoding.setAttribute('aria-label', 'Encoding');
    rows.push(
      row('Connections', [maxConn, unit('max.'), unit('Encoding'), encoding], { id: 'max-conn' }),
      row('Keep-alive', [keepAlive('off'), unit('s, command'), sized(cmd, 'cmd')], { id: 'keepalive' }),
    );
    checks.push(
      checkbox('Passive mode', s.passive !== false, (v) => ((s.passive = v), markDirty(s)), 'Off: active mode (PORT/EPRT) — the server connects back to this computer, which needs a reachable address (no NAT).'),
      checkbox('Hidden files', s.hiddenFiles !== false, (v) => ((s.hiddenFiles = v), markDirty(s)), 'Show and process hidden files. Off: files and folders starting with a dot are not listed, downloaded or synchronized.'),
      checkbox('LIST instead of MLSD', !!s.alwaysUseList, (v) => ((s.alwaysUseList = v || undefined), markDirty(s)), 'For servers whose MLSD listings are wrong or incomplete.'),
      checkbox('Compatible listing', !!s.listInFolder, (v) => ((s.listInFolder = v || undefined), markDirty(s)), 'Compatible with old servers: change into each folder and list it without a path (servers that ignore LIST arguments).'),
    );
  } else if (s.type === 'webdav') {
    rows.push(row('Connections', [maxConn, unit('max.')], { id: 'max-conn' }));
  }
  const tls = s.type === 'ftps' || s.type === 'ftps-implicit' || (s.type === 'webdav' && s.host.startsWith('https'));
  if (tls) {
    checks.push(
      checkbox('Allow untrusted certificates', !!s.allowUntrustedCertificate, (v) => ((s.allowUntrustedCertificate = v), markDirty(s)), 'Self-signed or mismatched certificates prompt for confirmation instead of failing.'),
    );
  }
  if (s.type === 'ftps' || s.type === 'ftps-implicit') {
    checks.push(checkbox('Disable TLS 1.3', !!s.disableTls13, (v) => ((s.disableTls13 = v || undefined), markDirty(s)), 'Negotiate at most TLS 1.2, for servers that fail transfers over TLS 1.3.'));
  }
  if (checks.length) rows.push(row('', [h('div', { class: 'checks' }, ...checks)]));
  if (s.type === 'sftp' && s.sudo) {
    const path = textInput(s.sftpServerPath, (v) => ((s.sftpServerPath = v || undefined), markDirty(s)), { id: 'sftp-server', mono: true, placeholder: 'Detected (/usr/lib/openssh/sftp-server, …)' });
    rows.push(row('SFTP server', [sized(path, 'grow'), unit('optional')], { id: 'sftp-server' }));
  }
  if (tls && s.trustedCertificateFingerprint) {
    rows.push(row('Certificate', [note(`Accepted: ${s.trustedCertificateFingerprint}`), linkButton('Forget', () => ((s.trustedCertificateFingerprint = undefined), markDirty(s), renderBody()))]));
  }
  const conns = `${s.maxConnections ?? (s.type === 'sftp' ? 2 : 4)} connections`;
  const summary =
    s.type === 'sftp'
      ? ['jump host', 'keep-alive', 'sudo', conns]
      : s.type === 'webdav'
        ? [tls ? 'certificates' : '', conns]
        : s.type.startsWith('ftp')
          ? [`${s.passive === false ? 'active' : 'passive'} mode`, 'hidden files', 'listing', 'keep-alive', s.encoding ?? 'utf8', conns, tls ? 'TLS' : '']
          : [];
  return { rows, summary: summary.filter(Boolean).join(' · ') };
};

const advancedSection = (s: UiServer) => {
  if (s.type === 'inplace' || s.type === 'local') return null;
  const { rows, summary } = advancedRows(s);
  const details = h(
    'details',
    { class: 'advanced', open: advancedOpen },
    h('summary', {}, icon('chevron-right'), h('span', { class: 'summary-title' }, 'Advanced'), h('span', { class: 'hint' }, summary)),
    h('div', { class: 'adv-body' }, ...rows),
  );
  details.addEventListener('toggle', () => (advancedOpen = details.open));
  return details;
};

const renderConnection = (s: UiServer): Node[] => [
  h('div', { class: 'conn-form' }, serverSection(s), loginSection(s), pathsSection(s), section(undefined, scopeRow(s), advancedSection(s))),
];

// ---- Mappings tab ---------------------------------------------------------------------------------

const renderMappings = (s: UiServer): Node[] => {
  const p = project()!;
  const rows = s.mappings.map((m, i) =>
    h(
      'div',
      { class: 'mapping' },
      field(
        'Local path',
        pathField(m.local, (v) => ((m.local = v), markDirty(s)), {
          placeholder: `${p.name} (project root)`,
          browse: () => browseLocal(m.local, true, true),
          source: localSource(false),
          label: 'Local path',
        }),
      ),
      s.type === 'inplace' ? null : h('span', { class: 'arrow', 'aria-hidden': 'true' }, icon('arrow-right')),
      s.type === 'inplace'
        ? null
        : field(
        'Deployment path',
        pathField(m.remote, (v) => ((m.remote = v), markDirty(s)), {
          placeholder: '/',
          browse:
            s.type === 'local'
              ? undefined
              : async () => {
                  const base = (s.rootPath || '/').replace(/\/$/, '');
                  const picked = await pickRemoteFolder(s, `${base}${m.remote.startsWith('/') ? '' : '/'}${m.remote}`);
                  return picked === undefined ? undefined : relativeToRoot(s, picked);
                },
          browseTitle: 'Browse server…',
          source: remoteSource(s, s.rootPath || '/', false),
          invalid: (v) => (v.trim() ? undefined : 'Deployment path is required'),
          label: 'Deployment path',
        }),
        { extra: h('span', { class: 'hint', title: `Relative to the root path ${s.rootPath || '/'}` }, `in ${s.rootPath || 'root'}`) },
      ),
      field('Web path', textInput(m.web, (v) => ((m.web = v), markDirty(s)), { placeholder: '/', mono: true, label: 'Web path' })),
      removeButton(
        'Remove mapping',
        () => {
          s.mappings.splice(i, 1);
          markDirty(s);
          renderContent();
        },
        true,
      ),
    ),
  );
  return [
    card(
      'Path mappings',
      'Where local folders are deployed on the server, and their URL. The longest matching local path wins.',
      ...(rows.length ? rows : [h('div', { class: 'empty-box' }, 'No mappings — files of this project cannot be uploaded to this server.')]),
      h(
        'div',
        { class: 'card-actions' },
        button(
          'Add mapping',
          () => {
            s.mappings.push({ local: '', remote: '/', web: '/' });
            markDirty(s);
            renderContent();
            const inputs = contentEl.querySelectorAll<HTMLInputElement>('.mapping input');
            inputs[inputs.length - 3]?.focus();
          },
          { icon: 'add' },
        ),
      ),
    ),
  ];
};

// ---- Excluded paths tab --------------------------------------------------------------------------

const renderExcluded = (s: UiServer): Node[] => {
  const section = (title: string, desc: string, items: string[], kind: 'local' | 'remote') => {
    const absolute = kind === 'remote';
    const source = kind === 'local' ? localSource(true) : remoteSource(s, '', true);
    const pick = () => (kind === 'local' ? browseLocal('', true, true) : pickServerFolder(s, s.rootPath));
    /** Adding a path that is already listed highlights the existing row instead. */
    const add = (path: string) => {
      const i = items.indexOf(path);
      if (i >= 0) return flash(kind, i);
      items.push(path);
      markDirty(s);
      renderContent();
    };
    const rows = items.map((path, i) => {
      const input = textInput(path, () => undefined, { mono: true, placeholder: kind === 'local' ? 'path/in/project' : '/path/on/server', label: `${title} ${i + 1}` });
      attachSuggest(input, source);
      const commit = () => {
        const v = cleanPath(input.value, absolute);
        const dup = items.findIndex((x, j) => x === v && j !== i);
        if (!v || dup >= 0) {
          items.splice(i, 1);
          markDirty(s);
          renderContent();
          if (dup >= 0) flash(kind, dup > i ? dup - 1 : dup);
          return;
        }
        if (v !== items[i]) {
          items[i] = v;
          markDirty(s);
        }
        input.value = v;
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
        if (e.key === 'Escape') {
          e.stopPropagation();
          input.value = items[i];
          input.blur();
        }
      });
      input.addEventListener('blur', commit);
      return h(
        'div',
        { class: 'path-item', 'data-kind': kind, 'data-index': String(i) },
        icon(kind === 'local' ? 'file-directory' : 'cloud'),
        input,
        iconButton('folder-opened', kind === 'local' ? 'Browse…' : 'Browse server…', async () => {
          const picked = kind === 'local' ? await browseLocal(items[i], true, true) : await pickServerFolder(s, items[i] || s.rootPath);
          if (!picked || picked === items[i]) return;
          if (items.includes(picked)) return flash(kind, items.indexOf(picked));
          items[i] = picked;
          markDirty(s);
          renderContent();
        }),
        removeButton('Remove', () => {
          items.splice(i, 1);
          markDirty(s);
          renderContent();
        }),
      );
    });
    return card(
      title,
      desc,
      rows.length ? h('div', { class: 'path-list' }, ...rows) : h('div', { class: 'empty-box' }, 'Nothing excluded.'),
      h(
        'div',
        { class: 'card-actions' },
        button(kind === 'local' ? 'Add local path…' : 'Add server path…', async () => {
          const picked = await pick();
          if (picked) add(picked);
        }, { icon: 'add' }),
        button('Type a path', () => {
          items.push('');
          renderContent();
          const inputs = contentEl.querySelectorAll<HTMLInputElement>(`.path-item[data-kind="${kind}"] input`);
          inputs[inputs.length - 1]?.focus();
        }),
      ),
    );
  };
  return [
    section('Local paths', 'Never uploaded, downloaded or synced.', s.excludedLocal, 'local'),
    section('Deployment paths', 'Never downloaded, deleted or synced on the server.', s.excludedRemote, 'remote'),
  ];
};

const flash = (kind: 'local' | 'remote', index: number) => {
  const row = contentEl.querySelector<HTMLElement>(`.path-item[data-kind="${kind}"][data-index="${index}"]`);
  if (!row) return;
  row.classList.remove('flash');
  void row.offsetWidth;
  row.classList.add('flash');
  row.scrollIntoView({ block: 'nearest' });
};

// ---- Options page ----------------------------------------------------------------------------------

const renderOptions = (o: UiOptions): Node[] => {
  const permRow = (label: string, key: 'filePermissions' | 'folderPermissions', fallback: string) => {
    const enabled = o[key] !== '';
    const input = textInput(o[key] || fallback, (v) => ((o[key] = v), markDirty()), { mono: true, label, invalid: (v) => (/^[0-7]{3,4}$/.test(v) ? undefined : 'Octal mode, e.g. 644') });
    input.disabled = !enabled;
    input.classList.add('perm');
    return h(
      'div',
      { class: 'perm-row' },
      toggle(label, enabled, (v) => {
        o[key] = v ? input.value || fallback : '';
        input.disabled = !v;
        markDirty();
      }),
      input,
    );
  };
  return [
    card(
      'Upload',
      undefined,
      field(
        'Upload changed files automatically to the default server',
        segmented(
          o.autoUpload,
          [
            ['always', 'Always'],
            ['onExplicitSave', `On explicit save (${MOD}S)`],
            ['never', 'Never'],
          ],
          (v) => ((o.autoUpload = v), markDirty()),
          'Automatic upload',
        ),
      ),
      field(
        'Upload committed files to the default server',
        segmented(
          o.uploadAfterCommit,
          [
            ['never', 'Never'],
            ['ask', 'Ask after each commit'],
            ['defaultServer', 'Always'],
          ],
          (v) => ((o.uploadAfterCommit = v), markDirty()),
          'Upload after commit',
        ),
        { hint: 'After a git commit in VS Code, upload the files it changed.' },
      ),
      toggle('Skip external changes', o.skipExternalChanges, (v) => ((o.skipExternalChanges = v), markDirty()), 'Ignore files changed outside the editor (git checkout, build tools) when uploading automatically.'),
      toggle('Delete remote files when local are deleted', o.deleteRemoteOnLocalDelete, (v) => ((o.deleteRemoteOnLocalDelete = v), markDirty())),
      field(
        'Warn when uploading over a newer file',
        select(
          o.warnOnNewerRemote,
          [
            ['timestampAndSize', 'Compare timestamp and size'],
            ['content', 'Compare content'],
            ['none', 'No'],
          ],
          (v) => ((o.warnOnNewerRemote = v), markDirty()),
          'warn-newer',
        ),
        { id: 'warn-newer' },
      ),
      toggle(
        'Keep base copies for merging',
        o.keepMergeBase,
        (v) => ((o.keepMergeBase = v), markDirty()),
        'Merge and Upload then merges three ways (your file, the server’s and the version both had). Turning it off deletes the copies.',
      ),
    ),
    card(
      'Transfers',
      undefined,
      toggle('Overwrite up-to-date files', o.overwriteUpToDate, (v) => ((o.overwriteUpToDate = v), markDirty()), 'Upload and Download also transfer files unchanged since the last transfer; Sync offers them for upload.'),
      toggle('Preserve file timestamps', o.preserveTimestamps, (v) => ((o.preserveTimestamps = v), markDirty())),
      toggle(
        'Preserve original file permissions',
        o.preserveLocalPermissions,
        (v) => ((o.preserveLocalPermissions = v), markDirty()),
        'Uploads give the server file the local file’s mode, downloads the reverse. Overridden permissions below take precedence.',
      ),
      toggle(
        'Use a temporary file during upload',
        o.useTempFile,
        (v) => ((o.useTempFile = v), markDirty()),
        'SFTP and local folders: upload to a temporary name and rename it into place, so an interrupted upload never leaves a half-written file.',
      ),
      toggle('Create empty directories', o.createEmptyDirectories, (v) => ((o.createEmptyDirectories = v), markDirty())),
      toggle('Delete target items when source ones do not exist', o.deleteMissingTargets, (v) => ((o.deleteMissingTargets = v), markDirty()), 'Uploading or downloading a folder also deletes files on the other side that no longer exist in it (excluded paths are kept; local files go to the trash).'),
      toggle('Prompt when overwriting or deleting local items', o.confirmLocalOverwrite, (v) => ((o.confirmLocalOverwrite = v), markDirty()), 'Ask before a download replaces a local file changed since the last transfer, or deletes local files.'),
      toggle('Use rsync for upload / download (SFTP)', o.useRsync, (v) => ((o.useRsync = v), markDirty(), renderContent()), 'Folder transfers to SFTP servers that log in with a key, agent or ~/.ssh/config run the system rsync over ssh. Other servers transfer normally.'),
      o.useRsync
        ? h(
            'div',
            { class: 'two-col' },
            field('rsync executable', textInput(o.rsyncPath, (v) => ((o.rsyncPath = v.trim() || 'rsync'), markDirty()), { id: 'rsync-path', mono: true, placeholder: 'rsync' }), { id: 'rsync-path' }),
            field('rsync options', textInput(o.rsyncOptions, (v) => ((o.rsyncOptions = v), markDirty()), { id: 'rsync-options', mono: true, placeholder: '-az' }), { id: 'rsync-options' }),
          )
        : null,
      h(
        'div',
        { class: 'two-col' },
        field(
          'Parallel transfers',
          textInput(String(o.concurrency), (v) => ((o.concurrency = Math.min(16, Math.max(1, Number(v) || 1))), markDirty()), { id: 'concurrency', invalid: (v) => (/^\d+$/.test(v) && +v >= 1 && +v <= 16 ? undefined : '1–16') }),
          { id: 'concurrency' },
        ),
      ),
    ),
    card(
      'Logging',
      undefined,
      field(
        'Operations logging',
        segmented(
          logLevel,
          [
            ['errors', 'Errors only'],
            ['brief', 'Brief'],
            ['details', 'Details'],
          ],
          (v) => ((logLevel = v), markDirty()),
          'Operations logging',
        ),
        { hint: 'What the iRemote output channel records (the iremote.log.level setting, for all projects).' },
      ),
    ),
    card(
      'Remote files',
      undefined,
      toggle('Notify about remote changes', o.notifyRemoteChanges, (v) => ((o.notifyRemoteChanges = v), markDirty()), 'When VS Code regains focus, check open files against the server and report changes made there.'),
      toggle('Confirm deleting remote files', o.confirmRemoteDelete, (v) => ((o.confirmRemoteDelete = v), markDirty())),
      toggle('Confirm uploading files', o.confirmUpload, (v) => ((o.confirmUpload = v), markDirty()), 'Ask before manual uploads (not automatic upload).'),
    ),
    card('Permissions', undefined, permRow('Override default permissions on files', 'filePermissions', '644'), permRow('Override default permissions on folders', 'folderPermissions', '755')),
    card(
      'Exclude',
      undefined,
      field(
        'Exclude items by name',
        textInput(o.excludeNames.join(';'), (v) => ((o.excludeNames = v.split(';').map((x) => x.trim()).filter(Boolean)), markDirty()), { id: 'exclude-names', mono: true, placeholder: '.git;.idea;node_modules;*.log' }),
        { id: 'exclude-names', hint: 'Semicolon-separated names or wildcards, matched against every path segment.' },
      ),
    ),
  ];
};

// ---- Content -------------------------------------------------------------------------------------------

let bodyEl: HTMLElement | undefined;
let lastView = '';

const renderBody = () => {
  const s = currentServer();
  if (!s || !bodyEl) return;
  const view = `${s.id}:${tab}`;
  const scrollTop = view === lastView ? bodyEl.scrollTop : 0;
  lastView = view;
  closeSuggest();
  bodyEl.replaceChildren(...(tab === 'connection' ? renderConnection(s) : tab === 'mappings' ? renderMappings(s) : renderExcluded(s)));
  bodyEl.scrollTop = scrollTop;
};

const renderContent = () => {
  const p = project();
  closeSuggest();
  if (!p) {
    contentEl.replaceChildren(h('div', { class: 'placeholder' }, icon('folder'), h('p', {}, 'Open a folder or workspace to configure deployment.')));
    return;
  }
  if (selection?.kind === 'options') {
    const gear = h('span', { class: 'tile tile-lg fam-options' }, icon('settings-gear'));
    bodyEl = undefined;
    lastView = 'options';
    contentEl.replaceChildren(
      h('div', { class: 'page-head' }, h('div', { class: 'title-row' }, gear, h('div', { class: 'title-text' }, h('h2', {}, 'Options'), h('div', { class: 'server-meta' }, `Apply to all servers of ${p.name}`)))),
      h('div', { class: 'scroll' }, ...renderOptions(p.options)),
    );
    return;
  }
  const g = currentGroup();
  if (g) return renderGroup(g);
  const s = currentServer();
  if (!s) {
    bodyEl = undefined;
    contentEl.replaceChildren(
      h('div', { class: 'placeholder' }, icon('server-environment'), h('p', {}, 'No server selected.'), button('Add server', () => addServer(), { icon: 'add', primary: true })),
    );
    return;
  }
  headEl = h('div', { class: 'page-head' });
  bodyEl = h('div', { class: 'scroll' });
  contentEl.replaceChildren(headEl, bodyEl);
  renderHead();
  renderBody();
};

// ---- Footer / save ------------------------------------------------------------------------------------

const validate = (): { message: string; serverId?: string; groupId?: string; tab?: Tab } | undefined => {
  for (const p of projects) {
    const names = new Set<string>();
    for (const s of p.servers) {
      const where = { serverId: s.id };
      if (!s.name.trim()) return { message: 'Every server needs a name.', ...where, tab: 'connection' };
      if (names.has(s.name.trim())) return { message: `Duplicate server name "${s.name}" in ${p.name}.`, ...where, tab: 'connection' };
      names.add(s.name.trim());
      if (s.type === 'local' && !s.rootPath.trim()) return { message: `${s.name}: choose the target folder.`, ...where, tab: 'connection' };
      if (s.type !== 'local' && s.type !== 'inplace' && !s.host.trim()) return { message: `${s.name}: host is required.`, ...where, tab: 'connection' };
      if (s.type === 'webdav' && !/^https?:\/\/.+/.test(s.host)) return { message: `${s.name}: WebDAV URL must start with http:// or https://.`, ...where, tab: 'connection' };
      if (s.port !== undefined && (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535)) return { message: `${s.name}: invalid port.`, ...where, tab: 'connection' };
      if (s.type === 'sftp' && s.auth === 'key' && !s.privateKeyPath?.trim()) return { message: `${s.name}: choose a private key file.`, ...where, tab: 'connection' };
      if (s.webUrl && !/^https?:\/\/.+/.test(s.webUrl)) return { message: `${s.name}: web server URL must start with http:// or https://.`, ...where, tab: 'connection' };
      if (s.type === 'inplace') for (const m of s.mappings) m.remote = `/${m.local.replace(/^\/+/, '')}`;
      if (s.mappings.some((m) => !m.remote.trim())) return { message: `${s.name}: every mapping needs a deployment path.`, ...where, tab: 'mappings' };
    }
    const groupNames = new Set<string>();
    for (const g of p.groups) {
      if (!g.name.trim()) return { message: 'Every server group needs a name.', groupId: g.id };
      if (groupNames.has(g.name.trim()) || names.has(g.name.trim())) return { message: `Duplicate name "${g.name}" in ${p.name}.`, groupId: g.id };
      groupNames.add(g.name.trim());
      if (p.defaultServer === g.id && !g.servers.length) return { message: `The default group "${g.name}" has no servers.`, groupId: g.id };
    }
    const o = p.options;
    if (o.filePermissions && !/^[0-7]{3,4}$/.test(o.filePermissions)) return { message: 'File permissions must be an octal mode such as 644.' };
    if (o.folderPermissions && !/^[0-7]{3,4}$/.test(o.folderPermissions)) return { message: 'Folder permissions must be an octal mode such as 755.' };
  }
  return undefined;
};

const save = (close: boolean) => {
  for (const p of projects)
    for (const s of p.servers) {
      for (const m of s.mappings) m.local = m.local.trim();
      s.excludedLocal = s.excludedLocal.map((x) => x.trim()).filter(Boolean);
      s.excludedRemote = s.excludedRemote.map((x) => x.trim()).filter(Boolean);
    }
  const problem = validate();
  if (problem) {
    status = { kind: 'error', text: problem.message };
    if (problem.serverId) {
      const owner = projects.find((p) => p.servers.some((s) => s.id === problem.serverId));
      if (owner) activeKey = owner.key;
      selection = { kind: 'server', id: problem.serverId };
      tab = problem.tab ?? tab;
    } else if (problem.groupId) {
      selection = { kind: 'group', id: problem.groupId };
    } else {
      selection = { kind: 'options' };
    }
    render();
    return;
  }
  status = { kind: 'info', text: 'Saving…' };
  renderFooter();
  post({ type: 'save', projects, secrets: secretChanges, close, logLevel });
};

const renderFooter = () => {
  const statusEl = status
    ? h('div', { class: `status ${status.kind}` }, icon(status.kind === 'error' ? 'error' : status.kind === 'ok' ? 'check' : 'info'), status.text)
    : problems.length
      ? h('div', { class: 'status error', title: problems.join('\n') }, icon('warning'), `${problems.length} configuration problem(s): ${problems[0]}`)
      : dirty
        ? h('div', { class: 'status' }, h('span', { class: 'dirty-dot' }), 'Unsaved changes')
        : h('div', { class: 'status' });
  // The buttons stay in place: an edit committed on blur re-renders the footer between mousedown and mouseup.
  if (!footerEl.querySelector('.footer-right')) {
    footerEl.replaceChildren(
      h('div', { class: 'footer-left' }),
      h(
        'div',
        { class: 'footer-right' },
        button('Cancel', () => post({ type: 'cancel' })),
        button('Apply', () => save(false), { title: `Save without closing (${MOD}S)`, cls: 'apply' }),
        button('OK', () => save(true), { primary: true, title: `Save and close (${MOD}Enter)` }),
      ),
    );
  }
  footerEl.querySelector('.footer-left')?.replaceChildren(statusEl);
  const apply = footerEl.querySelector<HTMLButtonElement>('.apply');
  if (apply) apply.disabled = !dirty;
};

const render = () => {
  sidebarEl = h('aside', { class: 'sidebar' });
  contentEl = h('main', { class: 'content' });
  footerEl = h('footer', { class: 'footer' });
  root.replaceChildren(h('div', { class: 'dialog' }, h('div', { class: 'body' }, sidebarEl, contentEl), footerEl));
  renderSidebar();
  renderContent();
  renderFooter();
};

// ---- Messages ----------------------------------------------------------------------------------------

window.addEventListener('message', (event: MessageEvent<SettingsToWebview>) => {
  const m = event.data;
  switch (m.type) {
    case 'init': {
      projects = m.projects;
      activeKey = projects.some((p) => p.key === m.activeProject) ? m.activeProject : (projects[0]?.key ?? '');
      secrets = m.secrets;
      logLevel = m.logLevel;
      secretChanges = {};
      problems = m.problems;
      dirty = false;
      dirtyIds.clear();
      listingCache.clear();
      const p = project();
      const wanted = m.selectedServer && p?.servers.find((s) => s.id === m.selectedServer);
      const prev = selection;
      const keep =
        prev?.kind === 'server' ? (p?.servers.some((s) => s.id === prev.id) ? prev : undefined) : prev?.kind === 'group' ? (p?.groups.some((g) => g.id === prev.id) ? prev : undefined) : prev;
      selection = wanted ? { kind: 'server', id: wanted.id } : (keep ?? (p?.servers[0] ? { kind: 'server', id: p.servers[0].id } : undefined));
      render();
      return;
    }
    case 'saved':
      if (m.ok) {
        dirty = false;
        dirtyIds.clear();
        status = { kind: 'ok', text: 'Settings saved.' };
        problems = m.problems ?? problems;
        renderList();
      } else {
        status = { kind: 'error', text: m.message ?? 'Saving failed.' };
      }
      renderFooter();
      return;
    case 'result':
      pending.get(m.requestId)?.(m);
      pending.delete(m.requestId);
      return;
  }
});

document.addEventListener('keydown', (e) => {
  // Escape first closes an open menu; stopping it here keeps VS Code from closing the whole popup.
  if (e.key === 'Escape' && (document.querySelector('.popup-menu') || document.querySelector('.suggest'))) {
    e.stopPropagation();
    e.preventDefault();
    closeSuggest();
    if (document.querySelector('.popup-menu')) {
      closeMenus();
      (listEl.querySelector('.server.selected') as HTMLElement | null)?.focus();
    }
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key === 's') {
    e.preventDefault();
    save(false);
  } else if (mod && e.key === 'Enter') {
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.();
    save(true);
  }
});

post({ type: 'ready' });
