import './style.css';
import { formatSize, h, icon, vscode } from '../shared/dom';
import type { SyncAction, SyncState, SyncToHost, SyncToWebview, UiSyncItem } from '../shared/protocol';

const post = (m: SyncToHost) => vscode.postMessage(m);

let serverName = '';
let scope = '';
let items: UiSyncItem[] = [];
let loading = 'Comparing…';
let error: string | undefined;
let running = false;
let summary: string | undefined;
let compareContents = false;
let canCompareContents = false;
let query = '';
const selected = new Set<number>();
const collapsed = new Set<string>();
let cursor: number | undefined;
let anchor: number | undefined;
const filters: Record<SyncState, boolean> = {
  same: false,
  localOnly: true,
  remoteOnly: true,
  localNewer: true,
  remoteNewer: true,
  conflict: true,
};

/** Filter chips in the order IntelliJ's folder diff shows them. */
const STATES: SyncState[] = ['localNewer', 'remoteNewer', 'localOnly', 'remoteOnly', 'conflict', 'same'];
const STATE_LABELS: Record<SyncState, string> = {
  localNewer: 'Changed locally',
  remoteNewer: 'Changed on server',
  localOnly: 'Only local',
  remoteOnly: 'Only on server',
  conflict: 'Conflicts',
  same: 'Identical',
};
const STATE_ICONS: Record<SyncState, string> = {
  localNewer: 'arrow-small-right',
  remoteNewer: 'arrow-small-left',
  localOnly: 'add',
  remoteOnly: 'cloud',
  conflict: 'warning',
  same: 'check',
};

const ACTIONS: Record<SyncAction, { icon: string; label: string; key: string }> = {
  upload: { icon: 'arrow-right', label: 'Upload', key: '→' },
  download: { icon: 'arrow-left', label: 'Download', key: '←' },
  deleteRemote: { icon: 'trash', label: 'Delete on server', key: 'Del' },
  deleteLocal: { icon: 'trash', label: 'Delete local file', key: 'Del' },
  skip: { icon: 'circle-slash', label: 'Skip', key: 'S' },
};

const allowedActions = (i: UiSyncItem): SyncAction[] => {
  const hasLocal = i.localSize !== undefined;
  const hasRemote = i.remoteSize !== undefined;
  if (hasLocal && hasRemote) return ['upload', 'download', 'skip'];
  if (hasLocal) return ['upload', 'deleteLocal', 'skip'];
  return ['download', 'deleteRemote', 'skip'];
};

/** A file that was synchronized before and now exists on one side only was deleted on the other side. */
const stateLabel = (i: UiSyncItem): string =>
  i.wasSynced && i.state === 'remoteOnly' ? 'Deleted locally' : i.wasSynced && i.state === 'localOnly' ? 'Deleted on server' : STATE_LABELS[i.state];

const dirOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const nameOf = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1);

const visible = () =>
  items.filter((i) => (filters[i.state] || selected.has(i.id)) && (!query || i.rel.toLowerCase().includes(query.toLowerCase())));

/** Visible items grouped by folder (root files first), in path order. */
const groups = (): [string, UiSyncItem[]][] => {
  const map = new Map<string, UiSyncItem[]>();
  for (const i of [...visible()].sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }))) {
    const d = dirOf(i.rel);
    map.set(d, [...(map.get(d) ?? []), i]);
  }
  return [...map.entries()].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b, undefined, { numeric: true })));
};

/** Rows in display order (collapsed folders hide theirs): keyboard navigation and Shift-click ranges use it. */
const ordered = () => groups().flatMap(([dir, list]) => (collapsed.has(dir) ? [] : list));

const pending = (list: UiSyncItem[]) => list.filter((i) => i.action !== 'skip' && i.status !== 'done');

const root = document.getElementById('app')!;

const setAction = (ids: Iterable<number>, action: SyncAction | 'delete') => {
  for (const id of ids) {
    const item = items.find((i) => i.id === id);
    if (!item) continue;
    const allowed = allowedActions(item);
    const a = action === 'delete' ? allowed.find((x) => x.startsWith('delete')) : action;
    if (a && allowed.includes(a)) item.action = a;
  }
  render();
};

const run = (onlySelected: boolean) => {
  const list = pending(onlySelected ? items.filter((i) => selected.has(i.id)) : visible());
  if (list.length === 0) return;
  running = true;
  summary = undefined;
  post({ type: 'run', items: list.map((i) => ({ id: i.id, action: i.action })) });
  render();
};

// ---- Header and toolbar ------------------------------------------------------------------------------

const header = (): HTMLElement => {
  const search = h('input', {
    type: 'text',
    value: query,
    placeholder: 'Filter by path',
    'aria-label': 'Filter by path',
    spellcheck: 'false',
    on: {
      input: () => {
        query = search.value;
        renderBody();
      },
    },
  });
  const cmp = h('input', { type: 'checkbox', role: 'switch', checked: compareContents, disabled: !canCompareContents || running, on: { change: () => (compareContents = cmp.checked) } });
  return h(
    'header',
    { class: 'header' },
    h('div', { class: 'title' }, h('span', { class: 'tile' }, icon('sync')), h('div', {}, h('h1', {}, `Sync with ${serverName}`), h('div', { class: 'muted' }, scope))),
    h('label', { class: 'search' }, icon('search'), search),
    h(
      'label',
      { class: 'switch-row', title: canCompareContents ? 'Hash or download files whose size or date differ to find identical content' : 'Not available for this server' },
      h('span', {}, 'Compare contents'),
      h('span', { class: 'switch' }, cmp, h('span', { class: 'track' })),
    ),
    h('button', { class: 'button', disabled: running, title: 'Compare again', on: { click: () => post({ type: 'refresh', compareContents }) } }, icon('refresh'), 'Refresh'),
  );
};

const chips = (): HTMLElement => {
  const counts = new Map<SyncState, number>();
  for (const i of items) counts.set(i.state, (counts.get(i.state) ?? 0) + 1);
  return h(
    'div',
    { class: 'chips', role: 'group', 'aria-label': 'Show' },
    ...STATES.map((s) =>
      h(
        'button',
        {
          class: `chip state-${s} ${filters[s] ? 'on' : ''}`,
          'aria-pressed': String(filters[s]),
          title: filters[s] ? `Hide “${STATE_LABELS[s]}”` : `Show “${STATE_LABELS[s]}”`,
          on: { click: () => ((filters[s] = !filters[s]), render()) },
        },
        icon(STATE_ICONS[s]),
        STATE_LABELS[s],
        h('span', { class: 'count' }, String(counts.get(s) ?? 0)),
      ),
    ),
  );
};

/** Bulk actions for the selection (with their keyboard shortcuts). */
const selectionBar = (): HTMLElement | null => {
  const sel = [...selected];
  if (!sel.length) return null;
  const btn = (action: SyncAction | 'delete', label: string, ic: string, key: string, danger = false) =>
    h('button', { class: `seg-btn ${danger ? 'danger' : ''}`, disabled: running, title: `${label} (${key})`, on: { click: () => setAction(sel, action) } }, icon(ic), label);
  return h(
    'div',
    { class: 'selection-bar' },
    h('span', { class: 'muted' }, `${sel.length} selected`),
    h('div', { class: 'seg' }, btn('upload', 'Upload', 'arrow-right', '→'), btn('download', 'Download', 'arrow-left', '←'), btn('skip', 'Skip', 'circle-slash', 'S'), btn('delete', 'Delete', 'trash', 'Del', true)),
    h('button', { class: 'link-button', on: { click: () => (selected.clear(), render()) } }, 'Clear selection'),
  );
};

// ---- Table -------------------------------------------------------------------------------------------

let menuEl: HTMLElement | undefined;
const closeMenu = () => {
  menuEl?.remove();
  menuEl = undefined;
};

const openActionMenu = (anchorEl: HTMLElement, i: UiSyncItem) => {
  closeMenu();
  const ids = selected.has(i.id) && selected.size > 1 ? [...selected] : [i.id];
  const menu = h(
    'div',
    { class: 'popup-menu', role: 'menu' },
    ...allowedActions(i).map((a) =>
      h(
        'button',
        { role: 'menuitem', class: `${a === i.action ? 'current' : ''} ${a.startsWith('delete') ? 'danger' : ''}`, on: { click: () => (closeMenu(), setAction(ids, a)) } },
        icon(ACTIONS[a].icon),
        h('span', { class: 'menu-label' }, ACTIONS[a].label + (ids.length > 1 ? ` (${ids.length})` : '')),
        h('span', { class: 'menu-keys' }, ACTIONS[a].key),
      ),
    ),
  );
  menu.addEventListener('keydown', (e) => {
    const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button')];
    const k = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') buttons[(k + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    else if (e.key === 'Escape') {
      closeMenu();
      anchorEl.focus();
    }
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  document.body.append(menu);
  const r = anchorEl.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(r.left, window.innerWidth - m.width - 6)}px`;
  menu.style.top = `${r.bottom + m.height + 4 > window.innerHeight ? r.top - m.height - 4 : r.bottom + 4}px`;
  (menu.querySelector('button.current') as HTMLElement | null)?.focus();
  menuEl = menu;
};
document.addEventListener('mousedown', (e) => !(e.target as Element).closest?.('.popup-menu') && closeMenu(), true);

const fmtTime = (ms?: number) => {
  if (!ms) return '';
  const d = new Date(ms);
  const today = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === today.toDateString() ? `Today ${time}` : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' })} ${time}`;
};

const side = (i: UiSyncItem, which: 'local' | 'remote') => {
  const size = which === 'local' ? i.localSize : i.remoteSize;
  const mtime = which === 'local' ? i.localMtime : i.remoteMtime;
  if (size === undefined) return h('td', { class: 'side none' }, h('span', { class: 'muted' }, which === 'local' ? 'not in the project' : 'not on the server'));
  const newer = mtime && (which === 'local' ? i.remoteMtime : i.localMtime) && mtime > (which === 'local' ? i.remoteMtime! : i.localMtime!) + 2000;
  return h(
    'td',
    { class: `side ${newer ? 'newer' : ''}` },
    h(
      'div',
      { class: 'side-cell' },
      h('span', { class: 'size' }, formatSize(size)),
      h('span', { class: 'time' }, fmtTime(mtime) || 'time unknown'),
      h(
        'button',
        { class: 'open-btn', title: `Open the ${which === 'local' ? 'local file' : `file on ${serverName}`}`, 'aria-label': `Open ${which === 'local' ? 'local' : 'server'} file`, on: { click: (e) => (e.stopPropagation(), post({ type: 'open', id: i.id, side: which })) } },
        icon('go-to-file'),
      ),
    ),
  );
};

const statusCell = (i: UiSyncItem): HTMLElement => {
  if (i.status === 'running') return h('td', { class: 'st running' }, icon('loading codicon-modifier-spin'));
  if (i.status === 'done') return h('td', { class: 'st done', title: 'Done' }, icon('pass-filled'));
  if (i.status === 'failed') return h('td', { class: 'st failed', title: i.error ?? 'Failed' }, icon('error'));
  return h('td', { class: 'st' });
};

const select = (id: number, e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
  const list = ordered();
  if (e.shiftKey && anchor !== undefined) {
    const a = list.findIndex((x) => x.id === anchor);
    const b = list.findIndex((x) => x.id === id);
    if (!(e.metaKey || e.ctrlKey)) selected.clear();
    for (const x of list.slice(Math.min(a, b), Math.max(a, b) + 1)) selected.add(x.id);
  } else if (e.metaKey || e.ctrlKey) {
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    anchor = id;
  } else {
    selected.clear();
    selected.add(id);
    anchor = id;
  }
  cursor = id;
  render();
};

const row = (i: UiSyncItem) => {
  const action = ACTIONS[i.action];
  const actionBtn = h(
    'button',
    {
      class: `action action-${i.action}`,
      disabled: running,
      title: `${action.label} — click to change`,
      'aria-label': `${action.label}, change`,
      'aria-haspopup': 'menu',
      on: { click: (e) => (e.stopPropagation(), openActionMenu(e.currentTarget as HTMLElement, i)) },
    },
    icon(action.icon),
  );
  const check = h('input', {
    type: 'checkbox',
    'aria-label': `Select ${i.rel}`,
    checked: selected.has(i.id),
    on: { click: (e) => e.stopPropagation(), change: () => (selected.has(i.id) ? selected.delete(i.id) : selected.add(i.id), (anchor = cursor = i.id), render()) },
  });
  return h(
    'tr',
    {
      class: `item state-${i.state} ${selected.has(i.id) ? 'selected' : ''} ${cursor === i.id ? 'cursor' : ''} ${i.action === 'skip' ? 'skipped' : ''}`,
      'data-id': String(i.id),
      'aria-selected': String(selected.has(i.id)),
      on: { click: (e) => select(i.id, e as MouseEvent), dblclick: () => post({ type: 'diff', id: i.id }) },
    },
    h('td', { class: 'chk' }, check),
    h(
      'td',
      { class: 'name' },
      h(
        'div',
        { class: 'name-cell' },
        h('span', { class: `state-icon state-${i.state}`, title: stateLabel(i) }, icon(STATE_ICONS[i.state])),
      h('span', { class: 'fname', title: i.remotePath }, nameOf(i.rel)),
      i.wasSynced && (i.state === 'localOnly' || i.state === 'remoteOnly') ? h('span', { class: 'tag' }, stateLabel(i)) : null,
        i.state === 'conflict' ? h('span', { class: 'tag conflict' }, 'changed on both sides') : null,
      ),
    ),
    side(i, 'local'),
    h('td', { class: 'act' }, actionBtn),
    side(i, 'remote'),
    statusCell(i),
  );
};

const table = (): HTMLElement => {
  const gs = groups();
  if (gs.length === 0) {
    const hidden = items.length - visible().length;
    return h(
      'div',
      { class: 'empty' },
      h('span', { class: 'empty-art' }, icon(items.length ? 'pass' : 'folder')),
      h('h2', {}, items.length ? 'Everything is in sync' : 'No files found'),
      h('p', {}, items.length ? `${hidden} identical or hidden file${hidden === 1 ? '' : 's'}.` : 'The mapped folders are empty on both sides.'),
      items.length && !filters.same ? h('button', { class: 'button', on: { click: () => ((filters.same = true), render()) } }, 'Show identical files') : null,
    );
  }
  const list = visible();
  const allSelected = list.length > 0 && list.every((i) => selected.has(i.id));
  const body: HTMLElement[] = [];
  for (const [dir, rows] of gs) {
    const open = !collapsed.has(dir);
    if (dir || gs.length > 1) {
      const changes = pending(rows).length;
      body.push(
        h(
          'tr',
          { class: 'group', on: { click: () => (open ? collapsed.add(dir) : collapsed.delete(dir), render()) } },
          h(
            'td',
            { colspan: '6' },
            h('span', { class: `twist ${open ? 'open' : ''}` }, icon('chevron-right')),
            icon(open ? 'folder-opened' : 'folder'),
            h('span', { class: 'dir' }, dir || '(project root)'),
            h('span', { class: 'muted' }, `${rows.length} file${rows.length === 1 ? '' : 's'}${changes ? ` · ${changes} to sync` : ''}`),
          ),
        ),
      );
    }
    if (open) body.push(...rows.map(row));
  }
  return h(
    'table',
    { class: 'sync-table' },
    h(
      'thead',
      {},
      h(
        'tr',
        {},
        h('th', { class: 'chk' }, h('input', { type: 'checkbox', 'aria-label': 'Select all', checked: allSelected, on: { change: () => (allSelected ? selected.clear() : list.forEach((i) => selected.add(i.id)), render()) } })),
        h('th', { class: 'name' }, 'File'),
        h('th', { class: 'side' }, 'Local'),
        h('th', { class: 'act' }, 'Action'),
        h('th', { class: 'side' }, serverName),
        h('th', { class: 'st' }, ''),
      ),
    ),
    h('tbody', {}, ...body),
  );
};

// ---- Footer -------------------------------------------------------------------------------------------

const footer = (): HTMLElement => {
  const todo = pending(visible());
  const selTodo = pending(items.filter((i) => selected.has(i.id)));
  const by = (a: SyncAction[]) => todo.filter((i) => a.includes(i.action)).length;
  const parts = [
    [by(['upload']), 'upload', 'arrow-right'],
    [by(['download']), 'download', 'arrow-left'],
    [by(['deleteRemote', 'deleteLocal']), 'delete', 'trash'],
  ].filter(([n]) => n) as [number, string, string][];
  const done = items.filter((i) => i.status === 'done' || i.status === 'failed').length;
  const total = done + items.filter((i) => i.status === 'running').length + (running ? todo.filter((i) => !i.status).length : 0);
  const progress = running && total ? h('div', { class: 'progress' }, h('div', { class: 'bar' })) : null;
  if (progress) (progress.firstElementChild as HTMLElement).style.width = `${Math.round((done / total) * 100)}%`;
  return h(
    'footer',
    { class: 'footer' },
    h(
      'div',
      { class: 'summary' },
      summary
        ? h('span', { class: summary.includes('failed') ? 'failed-text' : 'ok-text' }, summary)
        : running
          ? h('span', {}, `Synchronizing… ${done} of ${total}`)
          : parts.length
            ? h('span', { class: 'parts' }, ...parts.map(([n, label, ic]) => h('span', { class: `part part-${label}` }, icon(ic), `${n} ${label}${n === 1 ? '' : label === 'download' ? 's' : 's'}`)))
            : h('span', { class: 'muted' }, 'Nothing to synchronize.'),
      progress,
      !running && !summary ? h('span', { class: 'hint muted' }, 'Double-click a file to compare · → ← S Del set the action') : null,
    ),
    h(
      'div',
      { class: 'buttons' },
      h('button', { class: 'button', disabled: running || !selTodo.length, on: { click: () => run(true) } }, `Synchronize Selected${selTodo.length ? ` (${selTodo.length})` : ''}`),
      h('button', { class: 'button primary', disabled: running || !todo.length, on: { click: () => run(false) } }, `Synchronize All${todo.length ? ` (${todo.length})` : ''}`),
    ),
  );
};

// ---- Layout -------------------------------------------------------------------------------------------

let bodyEl: HTMLElement | undefined;

/** Table, selection bar and footer only: typing in the path filter keeps its focus. */
const renderBody = () => {
  if (!bodyEl) return render();
  const wrap = h('div', { class: 'table-wrap', tabindex: '0', 'aria-label': 'Files' }, table());
  const scrollTop = bodyEl.querySelector('.table-wrap')?.scrollTop ?? 0;
  const hadFocus = bodyEl.querySelector('.table-wrap') === document.activeElement;
  bodyEl.replaceChildren(...[selectionBar(), wrap, footer()].filter((n): n is HTMLElement => !!n));
  wrap.scrollTop = scrollTop;
  if (hadFocus) wrap.focus({ preventScroll: true });
};

const render = () => {
  closeMenu();
  if (error) {
    bodyEl = undefined;
    root.replaceChildren(
      h('div', { class: 'layout' }, header(), h('div', { class: 'message error' }, icon('error'), h('span', {}, error), h('button', { class: 'button', on: { click: () => ((error = undefined), post({ type: 'refresh', compareContents })) } }, 'Retry'))),
    );
    return;
  }
  if (loading) {
    bodyEl = undefined;
    root.replaceChildren(h('div', { class: 'layout' }, header(), h('div', { class: 'message' }, icon('loading codicon-modifier-spin'), loading)));
    return;
  }
  const search = root.querySelector<HTMLInputElement>('.search input');
  const searchFocused = search === document.activeElement;
  const caret = search?.selectionStart ?? null;
  if (!bodyEl || !bodyEl.isConnected) {
    bodyEl = h('div', { class: 'body' });
    root.replaceChildren(h('div', { class: 'layout' }, header(), chips(), bodyEl));
  } else {
    root.querySelector('.chips')?.replaceWith(chips());
    root.querySelector('.header')?.replaceWith(header());
  }
  renderBody();
  if (searchFocused) {
    const fresh = root.querySelector<HTMLInputElement>('.search input');
    fresh?.focus();
    if (caret !== null) fresh?.setSelectionRange(caret, caret);
  }
};

window.addEventListener('message', (event: MessageEvent<SyncToWebview>) => {
  const m = event.data;
  switch (m.type) {
    case 'init':
      serverName = m.serverName;
      scope = m.scope;
      canCompareContents = m.canCompareContents;
      break;
    case 'loading':
      loading = m.message;
      error = undefined;
      break;
    case 'items':
      items = m.items;
      loading = '';
      selected.clear();
      collapsed.clear();
      cursor = anchor = undefined;
      summary = undefined;
      break;
    case 'error':
      error = m.message;
      loading = '';
      break;
    case 'itemStatus': {
      const item = items.find((i) => i.id === m.id);
      if (item) {
        item.status = m.status;
        item.error = m.error;
      }
      break;
    }
    case 'finished':
      running = false;
      summary = `Finished: ${m.transferred} succeeded${m.failed ? `, ${m.failed} failed (hover the red icons for details)` : ''}.`;
      break;
  }
  render();
});

document.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).closest('input, .popup-menu') || running || loading || error) return;
  const list = ordered();
  const at = list.findIndex((i) => i.id === cursor);
  const ids = selected.size ? [...selected] : cursor !== undefined ? [cursor] : [];
  if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
    e.preventDefault();
    visible().forEach((i) => selected.add(i.id));
    render();
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = list[Math.max(0, Math.min(list.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) {
      select(next.id, { shiftKey: e.shiftKey, metaKey: false, ctrlKey: false });
      root.querySelector(`tr[data-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  } else if (e.key === 'ArrowRight') setAction(ids, 'upload');
  else if (e.key === 'ArrowLeft') setAction(ids, 'download');
  else if (e.key === 's' || e.key === 'S') setAction(ids, 'skip');
  else if (e.key === 'Delete' || e.key === 'Backspace') setAction(ids, 'delete');
  else if (e.key === 'Enter' && cursor !== undefined) post({ type: 'diff', id: cursor });
  else if (e.key === ' ' && cursor !== undefined) {
    e.preventDefault();
    if (selected.has(cursor)) selected.delete(cursor);
    else selected.add(cursor);
    render();
  } else return;
  e.preventDefault();
});

render();
post({ type: 'ready' });
