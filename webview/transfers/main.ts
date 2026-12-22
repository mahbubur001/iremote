import './style.css';
import { formatSize, h, icon, vscode } from '../shared/dom';
import type { TransfersToHost, TransfersToWebview, UiTransfer } from '../shared/protocol';

const post = (m: TransfersToHost) => vscode.postMessage(m);

type Filter = 'all' | 'active' | 'failed' | 'done';

let tasks: UiTransfer[] = [];
let filter: Filter = 'all';
/** Bytes seen per running task at the previous update, for the transfer speed. */
const lastBytes = new Map<number, { bytes: number; at: number }>();
let speed = 0;

const KIND: Record<UiTransfer['kind'], { icon: string; label: string; cls: string }> = {
  upload: { icon: 'arrow-up', label: 'Upload', cls: 'up' },
  download: { icon: 'arrow-down', label: 'Download', cls: 'down' },
  delete: { icon: 'trash', label: 'Delete', cls: 'del' },
  mkdir: { icon: 'new-folder', label: 'Create folder', cls: 'misc' },
  rename: { icon: 'arrow-swap', label: 'Move', cls: 'misc' },
  chmod: { icon: 'key', label: 'Permissions', cls: 'misc' },
  copy: { icon: 'copy', label: 'Copy', cls: 'misc' },
};

const active = (t: UiTransfer) => t.status === 'queued' || t.status === 'running';
const shown = (): UiTransfer[] =>
  tasks.filter((t) => (filter === 'all' ? true : filter === 'active' ? active(t) : filter === 'failed' ? t.status === 'failed' || t.status === 'cancelled' : t.status === 'done'));

/** The file the operation is about, and the folder it went to (or came from). */
const describe = (t: UiTransfer): { name: string; where: string } => {
  const path = t.kind === 'download' ? t.source : t.kind === 'upload' ? t.target : t.target || t.source;
  const clean = path.replace(/\s*\(rsync\)$/, '');
  const cut = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return { name: (cut >= 0 ? clean.slice(cut + 1) : clean) + (path.endsWith('(rsync)') ? ' (rsync)' : ''), where: cut > 0 ? clean.slice(0, cut) : '/' };
};

const clock = (ms?: number) => (ms ? new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
const duration = (t: UiTransfer) => (t.startedAt && t.finishedAt ? `${((t.finishedAt - t.startedAt) / 1000).toFixed(t.finishedAt - t.startedAt < 10_000 ? 2 : 0)} s` : '');

const root = document.getElementById('app')!;

const summary = (): HTMLElement => {
  const running = tasks.filter((t) => t.status === 'running');
  const queued = tasks.filter((t) => t.status === 'queued').length;
  const failed = tasks.filter((t) => t.status === 'failed').length;
  const done = tasks.filter((t) => t.status === 'done').length;
  const servers = [...new Map(tasks.filter(active).map((t) => [t.serverId, t.serverName])).entries()];
  const totals = running.reduce((acc, t) => ({ bytes: acc.bytes + t.bytes, total: acc.total + (t.total || 0) }), { bytes: 0, total: 0 });
  const pct = totals.total ? Math.round((totals.bytes / totals.total) * 100) : undefined;
  const bar = h('div', { class: 'bar' });
  if (pct !== undefined) bar.style.width = `${pct}%`;
  const busy = running.length + queued;
  return h(
    'div',
    { class: `summary ${busy ? 'busy' : ''}` },
    h(
      'div',
      { class: 'line' },
      busy
        ? h('span', { class: 'state' }, icon('loading codicon-modifier-spin'), `${running.length} running`, queued ? h('span', { class: 'muted' }, ` · ${queued} queued`) : null)
        : h('span', { class: 'state idle' }, icon(failed ? 'warning' : 'pass'), failed ? `${failed} failed` : done ? 'All transfers finished' : 'No transfers yet'),
      busy && speed > 0 ? h('span', { class: 'muted' }, `${formatSize(speed)}/s`) : null,
      h('span', { class: 'grow' }),
      ...(busy
        ? servers.length > 1
          ? servers.map(([id, name]) => h('button', { class: 'link-button', on: { click: () => post({ type: 'cancel', serverId: id }) } }, `Cancel ${name}`))
          : [h('button', { class: 'link-button', on: { click: () => post({ type: 'cancel' }) } }, 'Cancel all')]
        : [done || failed ? h('button', { class: 'link-button', on: { click: () => post({ type: 'clear' }) } }, 'Clear finished') : null]),
    ),
    busy ? h('div', { class: `progress ${pct === undefined ? 'indeterminate' : ''}` }, bar) : null,
  );
};

const chips = (): HTMLElement => {
  const count = (f: Filter) => (f === 'all' ? tasks.length : tasks.filter((t) => (f === 'active' ? active(t) : f === 'failed' ? t.status === 'failed' || t.status === 'cancelled' : t.status === 'done')).length);
  const chip = (f: Filter, label: string) =>
    h('button', { class: `chip ${filter === f ? 'on' : ''} chip-${f}`, 'aria-pressed': String(filter === f), on: { click: () => ((filter = f), render()) } }, label, h('span', { class: 'count' }, String(count(f))));
  return h('div', { class: 'chips', role: 'group', 'aria-label': 'Show' }, chip('all', 'All'), chip('active', 'Active'), chip('failed', 'Failed'), chip('done', 'Done'));
};

const row = (t: UiTransfer): HTMLElement => {
  const k = KIND[t.kind];
  const { name, where } = describe(t);
  let status: HTMLElement;
  if (t.status === 'running') {
    const bar = h('div', { class: 'bar' });
    const pct = t.total ? Math.round((t.bytes / t.total) * 100) : undefined;
    if (pct !== undefined) bar.style.width = `${pct}%`;
    status = h(
      'div',
      { class: 'status running' },
      h('div', { class: `progress ${pct === undefined ? 'indeterminate' : ''}` }, bar),
      h('span', { class: 'pct' }, pct === undefined ? '' : `${pct}%`),
    );
  } else if (t.status === 'failed') {
    status = h(
      'div',
      { class: 'status failed', title: t.error ?? 'Failed' },
      icon('error'),
      h('span', { class: 'err' }, t.error ?? 'Failed'),
      h('button', { class: 'icon-btn', title: 'Copy error', 'aria-label': 'Copy error', on: { click: (e) => (e.stopPropagation(), post({ type: 'copy', text: `${t.kind} ${t.source} → ${t.target}: ${t.error ?? ''}` })) } }, icon('copy')),
    );
  } else if (t.status === 'queued') status = h('div', { class: 'status queued' }, icon('clock'), 'Queued');
  else if (t.status === 'cancelled') status = h('div', { class: 'status cancelled' }, icon('circle-slash'), 'Cancelled');
  else status = h('div', { class: 'status done' }, icon('check'), h('span', {}, [t.total ? formatSize(t.total) : '', duration(t)].filter(Boolean).join(' · ') || clock(t.finishedAt)));
  return h(
    'div',
    {
      class: `row status-${t.status} ${t.openable ? 'openable' : ''}`,
      role: 'listitem',
      title: `${k.label} — ${t.status}\nFrom: ${t.source}\nTo: ${t.target}\nServer: ${t.serverName}${t.error ? `\nError: ${t.error}` : ''}`,
      on: { click: () => t.openable && post({ type: 'open', id: t.id }) },
    },
    h('span', { class: `kind ${k.cls}`, title: k.label }, icon(k.icon)),
    h('div', { class: 'what' }, h('div', { class: 'name' }, name), h('div', { class: 'where' }, `${where} · ${t.serverName} · ${clock(t.finishedAt ?? t.startedAt ?? t.queuedAt)}`)),
    status,
  );
};

const render = () => {
  const list = shown();
  const scroll = root.querySelector('.list')?.scrollTop ?? 0;
  root.replaceChildren(
    h(
      'div',
      { class: 'layout' },
      summary(),
      tasks.length ? chips() : null,
      list.length
        ? h('div', { class: 'list', role: 'list' }, ...list.map(row))
        : h(
            'div',
            { class: 'empty' },
            icon(tasks.length ? 'filter' : 'cloud-upload'),
            h('p', {}, tasks.length ? 'Nothing matches this filter.' : 'Uploads, downloads and other server operations appear here.'),
          ),
    ),
  );
  const fresh = root.querySelector('.list');
  if (fresh) fresh.scrollTop = scroll;
};

window.addEventListener('message', (event: MessageEvent<TransfersToWebview>) => {
  const m = event.data;
  if (m.type !== 'tasks') return;
  const now = Date.now();
  let delta = 0;
  let span = 0;
  for (const t of m.tasks) {
    if (t.status !== 'running') {
      lastBytes.delete(t.id);
      continue;
    }
    const prev = lastBytes.get(t.id);
    if (prev && t.bytes >= prev.bytes) {
      delta += t.bytes - prev.bytes;
      span = Math.max(span, now - prev.at);
    }
    lastBytes.set(t.id, { bytes: t.bytes, at: now });
  }
  // Smoothed bytes per second across the running transfers.
  if (span > 0) speed = speed ? speed * 0.6 + (delta / span) * 1000 * 0.4 : (delta / span) * 1000;
  if (!m.tasks.some((t) => t.status === 'running')) speed = 0;
  tasks = m.tasks;
  render();
});

render();
post({ type: 'ready' });
