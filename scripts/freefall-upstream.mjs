// Read Freefall's published files from a full clone, at an exact commit. Nothing from upstream is copied into this
// repository: a commit id names its content exactly, so reading `<commit>:<path>` out of a clone is the pin.
//
//   --upstream <dir>    a full clone of the upstream repository (git clone, not shallow); or FREEFALL_UPSTREAM.
//   Without either, the kit clones it into a temporary folder.

import { execFileSync as exec, spawnSync as spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// Every git call here runs with an environment built from an ALLOWLIST, never from the inherited one: PATH, a private
// empty HOME and XDG_CONFIG_HOME (so no user config and no default user attributes file), GIT_CONFIG_NOSYSTEM=1,
// GIT_CONFIG_GLOBAL pointing at an empty file, GIT_ATTR_NOSYSTEM=1, and GIT_NO_REPLACE_OBJECTS=1 (replace refs
// ignored). No inherited GIT_* variable of any name (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/KEY/VALUE, GIT_DIR, ...)
// reaches git, so neither a clone nor the host can change what is read or exported at a commit.
let privateHome = null;
function home() {
  if (!privateHome) {
    privateHome = mkdtempSync(join(tmpdir(), 'freefall-git-home-'));
    mkdirSync(join(privateHome, 'xdg'));
    writeFileSync(join(privateHome, 'empty-gitconfig'), '');
  }
  return privateHome;
}
export const gitEnv = () => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: home(),
  XDG_CONFIG_HOME: join(home(), 'xdg'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: join(home(), 'empty-gitconfig'),
  GIT_ATTR_NOSYSTEM: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
});
const execFileSync = (cmd, args, opts = {}) => exec(cmd, args, { env: gitEnv(), ...opts });
const spawnSync = (cmd, args, opts = {}) => spawn(cmd, args, { env: gitEnv(), ...opts });

export const UPSTREAM = 'https://github.com/walidboulanouar/freefall.git';
export const IMAGE = 'python:3.11.11-slim-bookworm@sha256:081075da77b2b55c23c088251026fb69a7b2bf92471e491ff5fd75c192fd38e5';

/** The clone to read from: the given folder, FREEFALL_UPSTREAM, or a fresh full clone. */
export function upstreamClone(given = process.env.FREEFALL_UPSTREAM) {
  if (given) return given;
  const dir = mkdtempSync(join(tmpdir(), 'freefall-upstream-'));
  const r = spawnSync('git', ['clone', '--quiet', UPSTREAM, dir], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git clone ${UPSTREAM} failed: ${r.stderr}`);
  return dir;
}

/** The exact commit, refused unless the clone holds it under that full id and the clone is not shallow. */
export function checkCommit(clone, commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a full commit id: ${commit}`);
  if (execFileSync('git', ['-C', clone, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim() !== 'false') throw new Error(`${clone}: a shallow clone; the kit needs a full one`);
  const resolved = execFileSync('git', ['-C', clone, 'rev-parse', '--verify', `${commit}^{commit}`], { encoding: 'utf8' }).trim();
  if (resolved !== commit) throw new Error(`commit ${commit} resolved to ${resolved}`);
  return commit;
}

/** One file's bytes at that commit, as text. */
export function upstreamFile(clone, commit, path) {
  checkCommit(clone, commit);
  return execFileSync('git', ['-C', clone, 'cat-file', '-p', `${commit}:${path}`], { encoding: 'utf8', maxBuffer: 1 << 28 });
}

/** Whether `path` is in the tree of `rev`: a listing that succeeds says yes or no; a listing that fails (a missing
 *  object, an unreadable tree, a failed git) throws, so a failed read never counts as "absent". */
export function inTree(clone, rev, path) {
  const r = spawnSync('git', ['-C', clone, 'ls-tree', '-z', '--full-tree', rev, '--', path], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ls-tree ${rev} -- ${path} failed: ${(r.stderr || '').trim()}`);
  return r.stdout.split('\0').some((entry) => entry.split('\t')[1] === path);
}

/** True when `path` exists at `commit` and not at its first parent: the commit added it. Both trees must be read. */
export function addedIn(clone, commit, path) {
  checkCommit(clone, commit);
  return inTree(clone, commit, path) && !inTree(clone, `${commit}^`, path);
}

/** The commit's files as a tar archive (under the environment above, so no attributes file changes it). */
export function archiveCommit(clone, commit) {
  checkCommit(clone, commit);
  // A command-line setting outranks every config scope (local, worktree, ...), so no configured attributes file
  // applies in the common case. It is not the proof: verifyExport below checks the exported files themselves.
  return execFileSync('git', ['-c', `core.attributesFile=${join(home(), 'empty-gitconfig')}`, '-C', clone, 'archive', '--format=tar', commit], { maxBuffer: 1 << 30 });
}

/** The git blob id of some bytes: sha1 of "blob <length>\0" and the bytes, computed here, not by git. */
export const blobId = (bytes) => createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');

/**
 * Prove an exported directory is exactly the pinned commit's tree, trusting no git configuration: the entries git
 * lists for the commit (path, mode, blob id) against the files on disk, with every blob id computed here. The same
 * path set (nothing missing, nothing extra), the same blob id per path, the executable bit matching the mode, a
 * symlink where the tree has one. A submodule entry is refused by name. Throws, naming the first differing path;
 * returns { entries, tree } when the export holds.
 */
export function verifyExport(clone, commit, dir) {
  checkCommit(clone, commit);
  const listing = execFileSync('git', ['-C', clone, 'ls-tree', '-r', '-z', '--full-tree', commit], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const expected = new Map();
  for (const line of listing.split('\0').filter(Boolean)) {
    const [meta, path] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
    const [mode, type, oid] = meta.split(' ');
    if (mode === '160000' || type === 'commit') throw new Error(`export of ${commit}: ${path} is a submodule; refusing`);
    expected.set(path, { mode, oid });
  }
  const found = new Map();
  (function walk(rel) {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(dir, path));
      if (st.isDirectory()) {
        // A git tree holds no empty directory, so one in the export is not the commit's.
        if (!readdirSync(join(dir, path)).length) throw new Error(`export of ${commit}: ${path}/ is an empty directory the commit's tree does not have`);
        walk(path);
      }
      else found.set(path, st);
    }
  })('');
  for (const path of [...new Set([...expected.keys(), ...found.keys()])].sort()) {
    const want = expected.get(path);
    const st = found.get(path);
    if (!want) throw new Error(`export of ${commit}: ${path} is not in the commit's tree`);
    if (!st) throw new Error(`export of ${commit}: ${path} is missing from the export`);
    if (want.mode === '120000') {
      if (!st.isSymbolicLink() || blobId(readlinkSync(join(dir, path), { encoding: 'buffer' })) !== want.oid) throw new Error(`export of ${commit}: ${path} is not the commit's symlink`);
      continue;
    }
    if (!st.isFile()) throw new Error(`export of ${commit}: ${path} is not a regular file`);
    if (blobId(readFileSync(join(dir, path))) !== want.oid) throw new Error(`export of ${commit}: ${path} differs from the commit's blob`);
    if ((want.mode === '100755') !== ((st.mode & 0o100) !== 0)) throw new Error(`export of ${commit}: ${path} has the wrong executable bit for mode ${want.mode}`);
  }
  const tree = execFileSync('git', ['-C', clone, 'rev-parse', `${commit}^{tree}`], { encoding: 'utf8' }).trim();
  return { entries: expected.size, tree };
}

/** A `git config --get` result: exit 0 is the value, exit 1 is "not set" (null), any other exit throws with git's
 *  message, so a failed lookup is never read as "not set". */
export function configValue(result, key) {
  if (result.status === 0) return result.stdout.trim();
  if (result.status === 1) return null;
  throw new Error(`git config --get ${key} failed (exit ${result.status}): ${(result.stderr || '').trim()}`);
}

/** Every attributes file that could change what `git archive` exports at `commit` under the environment above: any
 *  .gitattributes in its tree, the clone's own info/attributes, and a core.attributesFile set in the clone's config.
 *  (The system and global files are switched off for every call.) Empty when there is none. */
export function attributesFiles(clone, commit) {
  checkCommit(clone, commit);
  const tree = execFileSync('git', ['-C', clone, 'ls-tree', '-r', '--name-only', commit], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n');
  const found = tree.filter((f) => /(^|\/)\.gitattributes$/.test(f));
  const gitPath = spawnSync('git', ['-C', clone, 'rev-parse', '--git-path', 'info/attributes'], { encoding: 'utf8' });
  if (gitPath.status !== 0) throw new Error(`git rev-parse --git-path info/attributes failed: ${(gitPath.stderr || '').trim()}`);
  const info = gitPath.stdout.trim();
  const infoPath = isAbsolute(info) ? info : join(clone, info);
  if (existsSync(infoPath) && readFileSync(infoPath, 'utf8').trim()) found.push(infoPath);
  // The EFFECTIVE value, every enabled scope (under the allowlisted environment: local and worktree; system and global
  // are empty). Exit 0 = set, 1 = not set, anything else = a failed lookup, which throws rather than reading as unset.
  const configured = configValue(spawnSync('git', ['-C', clone, 'config', '--get', 'core.attributesFile'], { encoding: 'utf8' }), 'core.attributesFile');
  if (configured !== null) found.push(`core.attributesFile=${configured}`);
  return found;
}
