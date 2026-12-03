import { test } from 'node:test';
import assert from 'node:assert/strict';
import { entryDescription, formatDate, formatPermissions, formatSize } from '../../src/views/entryDetails';
import { bit, parseOctal, toOctal, toggleLine } from '../../webview/permissions/mode';

test('formatSize uses binary units with one decimal above bytes', () => {
  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(1023), '1023 B');
  assert.equal(formatSize(1024), '1.0 KB');
  assert.equal(formatSize(12_595), '12.3 KB');
  assert.equal(formatSize(5 * 1024 * 1024), '5.0 MB');
});

test('formatDate is local "YYYY-MM-DD HH:MM" and empty for unknown times', () => {
  const t = new Date(2026, 10, 8, 14, 2, 59).getTime();
  assert.equal(formatDate(t), '2026-11-08 14:02');
  assert.equal(formatDate(0), '');
});

test('formatPermissions renders PhpStorm-style rwx strings', () => {
  assert.equal(formatPermissions({ mode: 0o644 }), 'rw-r--r--');
  assert.equal(formatPermissions({ mode: 0o755 }), 'rwxr-xr-x');
  assert.equal(formatPermissions({ mode: 0o4755 }), 'rwsr-xr-x');
  assert.equal(formatPermissions({ mode: 0o1777 }), 'rwxrwxrwt');
  assert.equal(formatPermissions({ mode: 0o2644 }), 'rw-r-Sr--');
  // Full st_mode values (with file-type bits) are fine: only the low 12 bits are read.
  assert.equal(formatPermissions({ mode: 0o100600 }), 'rw-------');
  assert.equal(formatPermissions({}), '');
});

test('entryDescription shows only the enabled columns, size only for files', () => {
  const t = new Date(2026, 0, 2, 3, 4).getTime();
  const file = { type: 'file' as const, size: 2048, mtime: t, mode: 0o644 };
  const all = { size: true, date: true, permissions: true };
  assert.equal(entryDescription(file, false, all), '2.0 KB  2026-01-02 03:04  rw-r--r--');
  assert.equal(entryDescription(file, false, { size: false, date: false, permissions: false }), '');
  assert.equal(entryDescription(file, false, { size: false, date: true, permissions: false }), '2026-01-02 03:04');
  const dir = { type: 'dir' as const, size: 4096, mtime: 0, mode: 0o755 };
  assert.equal(entryDescription(dir, true, all), 'rwxr-xr-x');
  const link = { type: 'symlink' as const, targetType: 'dir' as const, size: 0, mtime: 0 };
  assert.equal(entryDescription(link, true, all), '→ link');
});

test('permissions dialog: octal parsing, formatting and row/column toggles', () => {
  assert.equal(parseOctal('600'), 0o600);
  assert.equal(parseOctal(' 0755 '), 0o755);
  assert.equal(parseOctal('1777'), 0o1777);
  assert.equal(parseOctal('68'), undefined);
  assert.equal(parseOctal('12345'), undefined);
  assert.equal(toOctal(0o600), '600');
  assert.equal(toOctal(0o7), '007');
  assert.equal(toOctal(0o1777), '1777');
  assert.equal(bit(0, 0), 0o400);
  assert.equal(bit(2, 2), 0o001);
  const owner = [0, 1, 2].map((c) => bit(0, c));
  assert.equal(toggleLine(0o600, owner), 0o700);
  assert.equal(toggleLine(0o700, owner), 0o000);
  const exec = [0, 1, 2].map((r) => bit(r, 2));
  assert.equal(toggleLine(0o644, exec), 0o755);
  assert.equal(toggleLine(0o4755, exec), 0o4644);
});
