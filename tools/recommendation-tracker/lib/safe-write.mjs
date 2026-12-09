// Every file the tracker writes goes through this module: the run log and its record and report (`run`), and the
// record of `score --record-out`.
//
//   - A new file is created exclusively (flag 'wx'): a path that already exists (a file, a directory, a link, even a
//     dangling one) is refused, and so is a second process racing for the same path. Only `--overwrite` (score)
//     replaces an existing file, and never in place: the new content is written in full to a new temporary file
//     beside it, which is then renamed over the target, so a failed write leaves the old file byte-identical.
//   - Every write loops until the whole text is written (writeSync may write fewer bytes than asked).
//   - A target that is one of the run's inputs (the config, the key file, the log being scored, the retry log) is
//     ALWAYS refused, with or without --overwrite: the same real path (a symbolic link resolves; for a file that does
//     not exist yet, the real path of its directory plus its name) or the same device and inode (a hard link).
//   - Messages name the option, never the path.
import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export class OutputError extends Error {}

/** Write all of `text` to `fd`, looping over short writes. `writeImpl` has writeSync's signature (tests inject one). */
export function writeAll(fd, text, writeImpl = writeSync) {
  const buf = Buffer.from(String(text), 'utf8');
  for (let off = 0; off < buf.length;) {
    const n = writeImpl(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw new Error('a write made no progress');
    off += n;
  }
}

/** The real path of `p`; for a file that does not exist yet, the real path of its directory plus its name. */
const realOrPlanned = p => { try { return realpathSync(p); } catch { try { return join(realpathSync(dirname(p)), basename(p)); } catch { return resolve(p); } } };

/** Whether `a` and `b` are the same file: the same real path (a symbolic link resolves) or the same inode (a hard link). */
export function sameFile(a, b) {
  if (realOrPlanned(a) === realOrPlanned(b)) return true;
  try { const x = statSync(a), y = statSync(b); return x.dev === y.dev && x.ino === y.ino; } catch { return false; }
}

const sameInode = (fd, input) => { try { const x = fstatSync(fd), y = statSync(input); return x.dev === y.dev && x.ino === y.ino; } catch { return false; } };

const refuseInputs = (path, label, inputs) => {
  for (const i of inputs) if (i.path && sameFile(i.path, path)) throw new OutputError(`${label} names ${i.role} (directly or through a link); write to another file. Nothing was written`);
};

/**
 * Create `path` exclusively for writing and return its descriptor.
 *   label:  how messages name the target ("--record-out", "--out", ...);
 *   inputs: [{ path, role }] the run's inputs; a target that is one of them is refused (role names it: "the config").
 */
export function claimFile(path, { label, inputs = [] }) {
  refuseInputs(path, label, inputs);
  mkdirSync(dirname(path), { recursive: true });
  let fd;
  try {
    fd = openSync(path, 'wx');
  } catch (e) {
    if (e.code === 'EEXIST') throw new OutputError(`${label} already exists; nothing was written. Name a new file (score also takes --overwrite; a run log is never overwritten)`);
    throw new OutputError(`${label} could not be opened for writing (${e.code ?? 'error'}); nothing was written`);
  }
  // The open file itself, after the open: a link swapped in after the checks above is still caught.
  for (const i of inputs) {
    if (i.path && sameInode(fd, i.path)) { closeSync(fd); throw new OutputError(`${label} names ${i.role} (directly or through a link); write to another file. Nothing was written`); }
  }
  return fd;
}

/**
 * Replace `path` with `text` (score --record-out --overwrite). A target that is one of `inputs` is refused, as in
 * claimFile. The text is written in full to a new temporary file in the same folder, which is then renamed over the
 * target: the old file is never truncated, so a failed write leaves it byte-identical. A link at the target is replaced
 * by the new file; the file it pointed to is not written.
 */
export function replaceFile(path, text, { label, inputs = [], writeImpl = writeSync }) {
  refuseInputs(path, label, inputs);
  try { if (lstatSync(path).isDirectory()) throw new OutputError(`${label} is a folder; nothing was written`); } catch (e) { if (e instanceof OutputError) throw e; }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = openSync(tmp, 'wx');
    writeAll(fd, text, writeImpl);
    closeSync(fd); fd = null;
    renameSync(tmp, path);
  } catch (e) {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw new OutputError(`${label} could not be written (${e.code ?? 'error'}); the existing file is unchanged`);
  }
}

/**
 * Claim several new files at once (the run log, its record and its report), before any network request. On a refusal
 * the files this call created are removed and the error is thrown. Returns { fds, release }: `release()` closes them
 * and removes them again (used when the run is refused after the claim and before any request).
 */
export function claimFiles(targets, inputs = []) {
  const made = [];
  try {
    for (const t of targets) made.push({ path: t.path, fd: claimFile(t.path, { label: t.label, inputs }) });
  } catch (e) {
    for (const m of made) { try { closeSync(m.fd); } catch { /* closed */ } try { unlinkSync(m.path); } catch { /* gone */ } }
    throw e;
  }
  return {
    fds: made.map(m => m.fd),
    release() { for (const m of made) { try { closeSync(m.fd); } catch { /* closed */ } try { unlinkSync(m.path); } catch { /* gone */ } } },
  };
}
