import './style.css';
import { h, icon, vscode } from '../shared/dom';
import type { PermissionsToHost, PermissionsToWebview } from '../shared/protocol';
import { bit, parseOctal, toOctal, toggleLine } from './mode';

const post = (m: PermissionsToHost) => vscode.postMessage(m);

const ROWS: [string, string][] = [
  ['Owner', 'account'],
  ['Group', 'organization'],
  ['Others', 'globe'],
];
const COLS = ['Read', 'Write', 'Execute'];
/** Common modes, files first (PhpStorm users mostly pick one of these). */
const PRESETS: [string, string][] = [
  ['644', 'Files'],
  ['664', 'Group-writable files'],
  ['600', 'Private files'],
  ['755', 'Folders, scripts'],
  ['775', 'Group-writable folders'],
  ['700', 'Private folders'],
];

let mode = 0o644;
let recursive = false;
const app = document.getElementById('app') as HTMLElement;
const cells: HTMLButtonElement[][] = [];
let octal: HTMLInputElement;
let okButton: HTMLButtonElement;
let symbolic: HTMLElement;
let presetButtons: HTMLButtonElement[] = [];

const symbolicOf = (m: number) =>
  [0, 1, 2].map((r) => ['r', 'w', 'x'].map((ch, c) => ((m & bit(r, c)) !== 0 ? ch : '-')).join('')).join('');

/** Updates the toggles, the preview and (unless the user is typing in it) the Octal field from `mode`. */
function sync(fromOctalField = false): void {
  ROWS.forEach((_, r) =>
    COLS.forEach((_, c) => {
      const on = (mode & bit(r, c)) !== 0;
      cells[r][c].classList.toggle('on', on);
      cells[r][c].setAttribute('aria-pressed', String(on));
    }),
  );
  symbolic.textContent = `${symbolicOf(mode)}  ·  ${toOctal(mode)}`;
  for (const b of presetButtons) b.classList.toggle('on', parseOctal(b.dataset.mode ?? '') === (mode & 0o777) && mode <= 0o777);
  if (!fromOctalField) {
    octal.value = toOctal(mode);
    octal.classList.remove('invalid');
    okButton.disabled = false;
  }
}

const ok = () => {
  if (parseOctal(octal.value) === undefined) return octal.focus();
  post({ type: 'ok', mode, recursive });
};
const cancel = () => post({ type: 'cancel' });

function render(title: string, hasDirs: boolean): void {
  const colHeader = (label: string, c: number) =>
    h('button', { class: 'col-head', title: `Toggle ${label.toLowerCase()} for everyone`, on: { click: () => ((mode = toggleLine(mode, ROWS.map((_, r) => bit(r, c)))), sync()) } }, label);

  const grid = h('div', { class: 'grid', role: 'group', 'aria-label': 'Permissions' }, h('span'), ...COLS.map(colHeader));
  ROWS.forEach(([label, ic], r) => {
    grid.append(
      h(
        'button',
        { class: 'row-head', title: `Toggle all permissions for ${label.toLowerCase()}`, on: { click: () => ((mode = toggleLine(mode, COLS.map((_, c) => bit(r, c)))), sync()) } },
        icon(ic),
        label,
      ),
    );
    cells[r] = COLS.map((col, c) => {
      const cell = h(
        'button',
        {
          class: 'cell',
          'aria-label': `${label} ${col.toLowerCase()}`,
          'aria-pressed': 'false',
          on: { click: () => ((mode ^= bit(r, c)), sync()) },
        },
        icon('check'),
        col,
      );
      grid.append(cell);
      return cell;
    });
  });

  octal = h('input', {
    type: 'text',
    id: 'octal',
    maxlength: '4',
    spellcheck: 'false',
    'aria-label': 'Octal mode',
    on: {
      input: () => {
        const m = parseOctal(octal.value);
        octal.classList.toggle('invalid', m === undefined);
        okButton.disabled = m === undefined;
        if (m !== undefined) {
          mode = m;
          sync(true);
        }
      },
    },
  });
  okButton = h('button', { class: 'button primary', on: { click: ok } }, 'OK');
  symbolic = h('span', { class: 'symbolic', 'aria-live': 'polite' });
  presetButtons = PRESETS.map(([m, hint]) =>
    h('button', { class: 'preset', 'data-mode': m, title: hint, on: { click: () => ((mode = parseOctal(m)!), sync()) } }, m),
  );

  const recursiveSwitch = hasDirs
    ? h(
        'label',
        { class: 'switch-row' },
        h('span', { class: 'txt' }, h('span', {}, 'Apply to everything inside'), h('span', { class: 'hint' }, 'Files and folders in the selected folders get the same mode.')),
        h('span', { class: 'switch' }, h('input', { type: 'checkbox', role: 'switch', on: { change: (e) => (recursive = (e.target as HTMLInputElement).checked) } }), h('span', { class: 'track' })),
      )
    : null;

  app.replaceChildren(
    h(
      'div',
      { class: 'dialog', role: 'dialog', 'aria-label': title },
      h('div', { class: 'head' }, h('span', { class: 'tile' }, icon('key')), h('div', {}, h('h1', {}, title), symbolic)),
      grid,
      h('div', { class: 'octal-row' }, h('label', { for: 'octal' }, 'Octal'), octal, h('div', { class: 'presets', role: 'group', 'aria-label': 'Common modes' }, ...presetButtons)),
      recursiveSwitch,
      h('div', { class: 'actions' }, h('button', { class: 'button', on: { click: cancel } }, 'Cancel'), okButton),
    ),
  );
  sync();
  octal.focus();
  octal.select();
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    cancel();
  } else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
    e.preventDefault();
    ok();
  }
});

window.addEventListener('message', (e: MessageEvent<PermissionsToWebview>) => {
  const m = e.data;
  if (m.type !== 'init') return;
  mode = (m.mode ?? 0o644) & 0o7777;
  document.title = m.title;
  render(m.title, m.hasDirs);
});

post({ type: 'ready' });
