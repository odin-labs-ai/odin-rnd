// Every file the tracker writes goes through this module: the run log and its record and report (`run`), and the
// record of `score --record-out`.
//
//   - A new file is created exclusively (flag 'wx'): a path that already exists (a file, a directory, a link, even a
//     dangling one) is refused, and so is a second process racing for the same path.
//   - The record of `score --record-out` is published only once complete (publishFile): written in full to a new
//     0600 temporary file beside the target, then linked to a new path (no-clobber) or, with `--overwrite`, renamed
//     over the old file with the old file's permission bits. A failed write leaves no file, or the old file
//     byte-identical.
//   - Every write loops until the whole text is written (writeSync may write fewer bytes than asked).
//   - A target that is one of the run's inputs (the config, the key file, the log being scored, the retry log) is
//     ALWAYS refused, with or without --overwrite: the same real path (a symbolic link resolves; for a file that does
//     not exist yet, the real path of its directory plus its name) or the same device and inode (a hard link).
//   - Messages name the option, never the path.
import { randomBytes } from 'node:crypto';
import { closeSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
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
 * Publish `text` at `path` only once it is written in full (score --record-out). A target that is one of `inputs` is
 * refused, as in claimFile. The text goes to a new temporary file in the same folder, created with mode 0600, and is
 * then put in place:
 *   - without `overwrite`: linked to `path`, which fails if anything exists there (no-clobber, like an exclusive
 *     create), so a failed write or a refusal leaves no file at `path`;
 *   - with `overwrite`: renamed over `path`. The old file is never truncated, so a failed write leaves it
 *     byte-identical. When the old file is a regular file, the new one gets its permission bits (a 0600 record stays
 *     0600). A link at the target is replaced by the new file; the file it pointed to is not written.
 * The temporary file is removed in every case.
 */
export function publishFile(path, text, { label, inputs = [], overwrite = false, writeImpl = writeSync }) {
  refuseInputs(path, label, inputs);
  let old = null;
  try { old = lstatSync(path); } catch { /* nothing there */ }
  if (old?.isDirectory()) throw new OutputError(`${label} is a folder; nothing was written`);
  if (old && !overwrite) throw new OutputError(`${label} already exists; nothing was written. Name a new file (score also takes --overwrite; a run log is never overwritten)`);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  let fd = null, published = false;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeAll(fd, text, writeImpl);
    if (overwrite && old?.isFile()) fchmodSync(fd, old.mode & 0o7777);
    closeSync(fd); fd = null;
    if (overwrite) { renameSync(tmp, path); published = true; } else linkSync(tmp, path);
  } catch (e) {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
    if (e.code === 'EEXIST') throw new OutputError(`${label} already exists; nothing was written. Name a new file (score also takes --overwrite; a run log is never overwritten)`);
    throw new OutputError(`${label} could not be written (${e.code ?? 'error'}); ${overwrite ? 'the existing file is unchanged' : 'nothing was written'}`);
  } finally {
    if (!published) { try { unlinkSync(tmp); } catch { /* gone */ } }
  }
}

/**
 * Claim several new files at once (the run log, its record and its report), before any network request. On a refusal
 * the files this call created are removed and the error is thrown. Returns { fds, release }: `release()` closes them
 * and removes them again (used when the run is refused after the claim and before any request). A path is removed only
 * while it is still the claimed file (same device and inode); a replacement at that path is never removed.
 */
export function claimFiles(targets, inputs = []) {
  const made = [];
  // Undo one claim: the path is unlinked only while it is still the file this call created (the same device and inode
  // as the claimed descriptor). A file that took the name since (a rotation, another process) is left in place.
  const undo = m => {
    try { const mine = fstatSync(m.fd), now = lstatSync(m.path); if (mine.dev === now.dev && mine.ino === now.ino) unlinkSync(m.path); } catch { /* gone or unreadable: leave it */ }
    try { closeSync(m.fd); } catch { /* closed */ }
  };
  try {
    for (const t of targets) made.push({ path: t.path, fd: claimFile(t.path, { label: t.label, inputs }) });
  } catch (e) {
    for (const m of made) undo(m);
    throw e;
  }
  return {
    fds: made.map(m => m.fd),
    release() { for (const m of made) undo(m); },
  };
}
