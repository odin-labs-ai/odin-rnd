// The probe's one way to write a file: claim the path with an exclusive create ('wx') BEFORE any database work,
// refuse a target that is one of the run's inputs (the connection file) by path, through a symlink or as a hard
// link, and write through the claimed descriptor. An existing file is never overwritten. Messages name the
// setting, never a path.
import { closeSync, openSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

// Where a path really points: its realpath when it exists, else its directory's realpath plus its name.
function where(p) {
  const abs = resolve(p);
  try { return realpathSync(abs); } catch { /* not there yet */ }
  try { return resolve(realpathSync(dirname(abs)), basename(abs)); } catch { return abs; }
}
// device + inode of an existing file (statSync follows symlinks), so a hard link to an input is caught too
const ident = (p) => { try { const s = statSync(p); return `${s.dev}:${s.ino}`; } catch { return null; } };

// inputs: [{ path, role }], e.g. { path: <connection file>, role: 'the connection file' }
export function claimOutput(target, { setting, inputs = [] }) {
  const t = where(target);
  const ti = ident(target);
  for (const input of inputs) {
    if (where(input.path) === t || (ti !== null && ti === ident(input.path))) {
      throw new Error(`refused: ${setting} names ${input.role} of this run; choose another file`);
    }
  }
  let fd;
  try {
    fd = openSync(target, 'wx');
  } catch (e) {
    if (e.code === 'EEXIST') throw new Error(`refused: ${setting} names a file that already exists; the probe never overwrites a file, choose a new name`);
    throw new Error(`could not create the file named by ${setting}${/^E[A-Z]+$/.test(e.code ?? '') ? ` (${e.code})` : ''}`);
  }
  return {
    write(text) { try { writeFileSync(fd, text); } finally { this.close(); } },
    close() { if (fd !== null) { closeSync(fd); fd = null; } },
  };
}
