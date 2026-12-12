// Every file the tracker writes goes through this module: the run log and its record and report (`run`), and the
// record of `score --record-out`.
//
//   - A new file is created exclusively (flag 'wx'): a path that already exists (a file, a directory, a link, even a
//     dangling one) is refused, and so is a second process racing for the same path.
//   - The tool NEVER deletes a file. A claimed file is left in place even when the run is refused, and named.
//   - The record of `score --record-out` (publishFile): without `--overwrite` the target itself is created with 'wx'
//     (mode 0600) and written directly; a failed write leaves it, incomplete, and names it. With `--overwrite` the
//     record is written to a new random-suffix temporary file ('wx', 0600) beside the target, which is then renamed
//     over the old file with the old file's permission bits; a failure before the rename leaves the old file
//     byte-identical and the temporary file in place, named.
//   - Every write loops until the whole text is written (writeSync may write fewer bytes than asked).
//   - A target that is one of the run's inputs (the config, the key file, the log being scored, the retry log) is
//     ALWAYS refused, with or without --overwrite: the same real path (a symbolic link resolves; for a file that does
//     not exist yet, the real path of its directory plus its name) or the same device and inode (a hard link).
//   - Messages name the option; a path is printed only to name a file this run created and left in place.
import { randomBytes } from 'node:crypto';
import { closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, statSync, writeSync } from 'node:fs';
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
export function claimFile(path, { label, inputs = [], mode = 0o666 }) {
  refuseInputs(path, label, inputs);
  mkdirSync(dirname(path), { recursive: true });
  let fd;
  try {
    fd = openSync(path, 'wx', mode);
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
 * Write `text` as the record at `path` (score --record-out). A target that is one of `inputs` is refused, as in
 * claimFile. Nothing is ever deleted:
 *   - without `overwrite`: the target itself is created with 'wx' (mode 0600) and written directly. A failed write or
 *     a failed close leaves it, incomplete, and the error names it: "incomplete, created by this run: <path>";
 *   - with `overwrite`: the text goes to a new random-suffix temporary file beside the target ('wx', mode 0600, then
 *     the old file's permission bits when it is a regular file), which is renamed over `path`. The old file is never
 *     truncated: a failure before the rename leaves it byte-identical, leaves the temporary file, and names it. A link
 *     at the target is replaced by the new file; the file it pointed to is not written.
 */
export function publishFile(path, text, { label, inputs = [], overwrite = false, writeImpl = writeSync }) {
  refuseInputs(path, label, inputs);
  let old = null;
  try { old = lstatSync(path); } catch { /* nothing there */ }
  if (old?.isDirectory()) throw new OutputError(`${label} is a folder; nothing was written`);
  if (!overwrite) {
    const fd = claimFile(path, { label, inputs, mode: 0o600 });
    // The close is part of the write: some filesystems (NFS, a quota) report a write error only at close. A close
    // error therefore fails the record like a write error, and `closing` makes sure a failed close is never retried.
    let closing = false;
    try {
      writeAll(fd, text, writeImpl);
      closing = true;
      closeSync(fd);
    } catch (e) {
      if (!closing) { try { closeSync(fd); } catch { /* the write error is the one reported */ } }
      throw new OutputError(`${label} could not be written (${e.code ?? 'error'}); incomplete, created by this run: ${path}`);
    }
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  let fd = null, opened = false;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    opened = true;
    writeAll(fd, text, writeImpl);
    if (old?.isFile()) fchmodSync(fd, old.mode & 0o7777);
    // Cleared before the close, so a failed close is reported and never retried.
    const closing = fd; fd = null;
    closeSync(closing);
    renameSync(tmp, path);
  } catch (e) {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
    throw new OutputError(`${label} could not be written (${e.code ?? 'error'}); the existing file is unchanged${opened ? `; incomplete temporary file, created by this run: ${tmp}` : ''}`);
  }
}

/**
 * Claim several new files at once (the run log, its record and its report), before any network request. A claimed
 * path is NEVER removed: between checking that a path is still the claimed file and removing it, another file can
 * take the name, and POSIX offers no way to remove a path only if it is a given file. So on a refusal the descriptors
 * are closed, the files this call created stay where they are, and their paths are attached to the error as
 * `createdFiles`. Returns { fds, release }: `release()` closes the descriptors and returns the paths of the files this
 * call created, which stay in place (used when the run is refused after the claim and before any request). The caller
 * names them as claimed, without advice to remove them: "claimed by this run (another file may have taken the name
 * since; check before removing it): <path>".
 */
export function claimFiles(targets, inputs = []) {
  const made = [];
  const leave = () => { for (const m of made) { try { closeSync(m.fd); } catch { /* closed */ } } return made.map(m => m.path); };
  try {
    for (const t of targets) made.push({ path: t.path, fd: claimFile(t.path, { label: t.label, inputs }) });
  } catch (e) {
    const created = leave();
    if (created.length && e && typeof e === 'object') e.createdFiles = created;
    throw e;
  }
  return { fds: made.map(m => m.fd), release: leave };
}
