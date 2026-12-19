// Read Freefall's published files from a full clone, at an exact commit. Nothing from upstream is copied into this
// repository: a commit id names its content exactly, so reading `<commit>:<path>` out of a clone is the pin.
//
//   --upstream <dir>    a full clone of the upstream repository (git clone, not shallow); or FREEFALL_UPSTREAM.
//   Without either, the kit clones it into a temporary folder.

import { execFileSync as exec, spawnSync as spawn } from 'node:child_process';

// Every git call here ignores replace refs (git --no-replace-objects), the system config and the system attributes
// file, and runs with an empty global config, so neither a clone nor the host can swap a commit's content under its id
// or change what an export holds (core.attributesFile lives in those configs).
const NO_REPLACE = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };
const execFileSync = (cmd, args, opts = {}) => exec(cmd, args, { env: NO_REPLACE, ...opts });
const spawnSync = (cmd, args, opts = {}) => spawn(cmd, args, { env: NO_REPLACE, ...opts });
export const gitEnv = NO_REPLACE;
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const UPSTREAM = 'https://github.com/walidboulanouar/freefall.git';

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

/** True when `path` exists at `commit` and not at its first parent, which must be readable: the commit added it. */
export function addedIn(clone, commit, path) {
  checkCommit(clone, commit);
  if (spawnSync('git', ['-C', clone, 'cat-file', '-e', `${commit}^^{tree}`]).status !== 0) throw new Error(`${commit}: its parent's tree is not in the clone`);
  const at = spawnSync('git', ['-C', clone, 'cat-file', '-e', `${commit}:${path}`]).status === 0;
  const before = spawnSync('git', ['-C', clone, 'cat-file', '-e', `${commit}^:${path}`]).status === 0;
  return at && !before;
}

/** Every attributes file that could change what `git archive` exports at `commit` under the environment above: any
 *  .gitattributes in its tree, the clone's own info/attributes, and a core.attributesFile set in the clone's config.
 *  (The system and global files are switched off for every call.) Empty when there is none. */
export function attributesFiles(clone, commit) {
  checkCommit(clone, commit);
  const tree = execFileSync('git', ['-C', clone, 'ls-tree', '-r', '--name-only', commit], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n');
  const found = tree.filter((f) => /(^|\/)\.gitattributes$/.test(f));
  const info = execFileSync('git', ['-C', clone, 'rev-parse', '--git-path', 'info/attributes'], { encoding: 'utf8' }).trim();
  const infoPath = isAbsolute(info) ? info : join(clone, info);
  if (existsSync(infoPath) && readFileSync(infoPath, 'utf8').trim()) found.push(infoPath);
  const configured = spawnSync('git', ['-C', clone, 'config', '--get', 'core.attributesFile'], { encoding: 'utf8' }).stdout.trim();
  if (configured) found.push(`core.attributesFile=${configured}`);
  return found;
}
