// The one way this tool writes a file. The output path is claimed before any database work: created exclusively
// (flag 'wx', so an existing file is never replaced) unless the caller passed --overwrite, and ALWAYS refused, even
// with --overwrite, when it is the same file as one the run reads (a connection file). "Same" is checked twice:
// first on the resolved path (through symlinks; for a file that does not exist yet, the resolved directory plus the
// name), which gives the clear message early; then, authoritatively, on the device and inode of the descriptor that
// was actually opened. A path can be read differently by the two: `resolve()` folds `dir/..` by text, while the
// kernel follows `dir` first, so through a symlinked directory `link/../conn.env` opens a different file than the
// text says. With --overwrite the file is therefore opened WITHOUT truncation, compared, and only then truncated.
// Messages name the option, never the path.
import { closeSync, constants, fstatSync, ftruncateSync, openSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

function identity(p) {
  const abs = resolve(p);
  try {
    const st = statSync(abs);
    return { real: realpathSync(abs), dev: st.dev, ino: st.ino };
  } catch {
    try { return { real: join(realpathSync(dirname(abs)), basename(abs)) }; } catch { return { real: abs }; }
  }
}

function sameFile(a, b) {
  if (a.real === b.real) return true;
  return a.ino !== undefined && b.ino !== undefined && a.dev === b.dev && a.ino === b.ino;
}

// protect: connection-file paths; protectIds: { dev, ino } of the connection file the run actually read (taken from
// the descriptor it was read through), so a pathname replaced in between cannot hide it.
export function claimOutput(path, { overwrite = false, protect = [], protectIds = [], role = '--json' } = {}) {
  const refuse = () => new Error(`refused: ${role} names a connection file of this run; choose another report file`);
  const out = identity(path);
  for (const p of protect) {
    if (sameFile(out, identity(p))) throw refuse();
  }
  let fd;
  try {
    // overwrite: create when missing, but never truncate before the descriptor has been checked below. Non-blocking,
    // so an existing named pipe with no reader fails at once instead of waiting forever.
    fd = openSync(path, overwrite ? constants.O_WRONLY | constants.O_CREAT | constants.O_NONBLOCK : 'wx', 0o666);
  } catch (e) {
    if (e?.code === 'EEXIST') throw new Error(`refused: the file named by ${role} already exists; choose a new file or pass --overwrite`);
    throw new Error(`could not create the file named by ${role}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`refused: the file named by ${role} is not a regular file`);
    const ids = [...protectIds];
    for (const p of protect) {
      try { const ps = statSync(p); ids.push({ dev: ps.dev, ino: ps.ino }); } catch { /* a missing connection file cannot be the opened one */ }
    }
    if (ids.some((id) => id.dev === st.dev && id.ino === st.ino)) throw refuse();
    if (overwrite) ftruncateSync(fd, 0);
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  let open = true;
  return {
    write(text) {
      try { writeFileSync(fd, text); } finally { this.close(); }
    },
    close() {
      if (open) { open = false; closeSync(fd); }
    },
  };
}
