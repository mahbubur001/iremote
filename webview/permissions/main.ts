import './style.css';
import { h, vscode } from '../shared/dom';
import type { PermissionsToHost, PermissionsToWebview } from '../shared/protocol';
import { bit, parseOctal, toOctal, toggleLine } from './mode';

const post = (m: PermissionsToHost) => vscode.postMessage(m);

const ROWS = ['Owner', 'Group', 'Others'];
const COLS = ['R', 'W', 'X'];
const COL_TITLES = ['Read', 'Write', 'Execute'];

let mode = 0o644;
let recursive = false;
const app = document.getElementById('app') as HTMLElement;
const boxes: HTMLInputElement[][] = [];
let octal: HTMLInputElement;
let okButton: HTMLButtonElement;

/** Updates the checkboxes (and, unless the user is typing in it, the Octal field) from `mode`. */
function sync(fromOctalField = false): void {
  ROWS.forEach((_, r) => COLS.forEach((_, c) => (boxes[r][c].checked = (mode & bit(r, c)) !== 0)));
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
  const headerButton = (label: string, cells: number[], titleText: string) =>
    h('button', { class: 'button header', title: titleText, on: { click: () => ((mode = toggleLine(mode, cells)), sync()) } }, label);

  const grid = h('div', { class: 'grid', role: 'grid' }, h('span'));
  COLS.forEach((label, c) => grid.append(headerButton(label, ROWS.map((_, r) => bit(r, c)), `Toggle ${COL_TITLES[c].toLowerCase()} for everyone`)));
  ROWS.forEach((label, r) => {
    grid.append(headerButton(label, COLS.map((_, c) => bit(r, c)), `Toggle all permissions for ${label.toLowerCase()}`));
    boxes[r] = COLS.map((_, c) => {
      const box = h('input', {
        type: 'checkbox',
        'aria-label': `${label} ${COL_TITLES[c].toLowerCase()}`,
        on: { change: (e) => ((mode = (e.target as HTMLInputElement).checked ? mode | bit(r, c) : mode & ~bit(r, c)), sync()) },
      });
      grid.append(h('span', { class: 'cell' }, box));
      return box;
    });
  });

  octal = h('input', {
    type: 'text',
    id: 'octal',
    maxlength: '4',
    spellcheck: 'false',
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

  app.replaceChildren(
    h(
      'div',
      { class: 'dialog', role: 'dialog', 'aria-label': title },
      h('h1', {}, title),
      grid,
      h('div', { class: 'octal' }, h('label', { for: 'octal' }, 'Octal:'), octal),
      hasDirs &&
        h(
          'label',
          { class: 'recursive' },
          h('input', { type: 'checkbox', on: { change: (e) => (recursive = (e.target as HTMLInputElement).checked) } }),
          'Apply to everything inside folders',
        ),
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
