// Read Freefall's published files from a full clone, at an exact commit. Nothing from upstream is copied into this
// repository: a commit id names its content exactly, so reading `<commit>:<path>` out of a clone is the pin.
//
//   --upstream <dir>    a full clone of the upstream repository (git clone, not shallow); or FREEFALL_UPSTREAM.
//   Without either, the kit clones it into a temporary folder.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const UPSTREAM = 'https://github.com/walidboulanouar/freefall.git';

/** The clone to read from: the given folder, FREEFALL_UPSTREAM, or a fresh full clone. */
export function upstreamClone(given = process.env.FREEFALL_UPSTREAM) {
  if (given) return given;
  const dir = mkdtempSync(join(tmpdir(), 'freefall-upstream-'));
  const r = spawnSync('git', ['clone', '--quiet', UPSTREAM, dir], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git clone ${UPSTREAM} failed: ${r.stderr}`);
  return dir;
}

/** The exact commit, refused unless the clone holds it under that full id. */
export function checkCommit(clone, commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a full commit id: ${commit}`);
  const resolved = execFileSync('git', ['-C', clone, 'rev-parse', '--verify', `${commit}^{commit}`], { encoding: 'utf8' }).trim();
  if (resolved !== commit) throw new Error(`commit ${commit} resolved to ${resolved}`);
  return commit;
}

/** One file's bytes at that commit, as text. */
export function upstreamFile(clone, commit, path) {
  checkCommit(clone, commit);
  return execFileSync('git', ['-C', clone, 'cat-file', '-p', `${commit}:${path}`], { encoding: 'utf8', maxBuffer: 1 << 28 });
}

/** True when `path` exists at `commit` and not at its first parent: the commit added it. */
export function addedIn(clone, commit, path) {
  checkCommit(clone, commit);
  const at = spawnSync('git', ['-C', clone, 'cat-file', '-e', `${commit}:${path}`]).status === 0;
  const before = spawnSync('git', ['-C', clone, 'cat-file', '-e', `${commit}^:${path}`]).status === 0;
  return at && !before;
}
