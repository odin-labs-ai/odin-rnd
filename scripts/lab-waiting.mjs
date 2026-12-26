#!/usr/bin/env node
// scripts/lab-waiting.mjs — the registry of every lane-cited commit still open across the public labs.
//
// A public lab record may cite a private
// commit that is only on a pushed lane, through the lab kit's laneCite (`onMain: false`, the lane, the main it is
// built on, and the date it was checked -- lab-kit.mjs). This is the registry a scheduled daily check reads once
// a day: every such cite, found by walking the committed records under site/data/labs/, never typed by hand.
//
//   node scripts/lab-waiting.mjs list [--json]
//       Every laneCite the lab kit's own contract accepts (laneCiteProblems: []), reported as one item per cite per file path that holds it
//       (an in-tree link to a record FILE is reported under its own path too):
//       { lab, file, at, commit, lane, baseMain, checkedAt } (odin-lab-waiting v1). `lab` is the first folder under the
//       lab root (for a record directly under it, its file name without .json). `at` is the JSON pointer within the
//       record the cite was found at (e.g. "/source"; "" when the record itself is the cite). A record this script cannot parse cites nothing -- it is
//       never read as a crash, since an unrelated malformed file must not stop the registry.
//   node scripts/lab-waiting.mjs flip --commit <sha> --main <sha> --checked <date> --compare <word>
//       The re-cite writer: once the daily check shows a cited commit is now part of the private main,
//       this re-cites it in every record that laneCite'd it, as a cite() instead. NOT YET BUILT -- refusing loudly is
//       the safe outcome here: the job that opens re-cite PRs treats any non-zero exit as a refusal and opens no PR
//       (its own REFUSED path), never a silent no-op and never a corrupted record. Build
//       this before the first real flip is due.
//
// Runs wherever the records are checked out (locally, or in the hosted daily check); it never touches a
// private repository or a credential.
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { laneCiteProblems, realInstant } from './lab-kit.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'site');
const LABS_DIR = join(ROOT, 'data', 'labs');

/** `real` (an already-resolved, symlink-free path) is `root` itself or strictly inside it. */
function withinRoot(root, real) {
  const rel = relative(root, real);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

// A symlink under site/data/labs/ is attacker-controlled on this public repo (anyone can open a PR adding one). A
// dangling symlink is skipped (nothing to walk); one whose real target escapes `root` is never followed or read --
// this registry must not become a way to read an arbitrary path elsewhere on the checkout or the filesystem. A
// FILE symlink whose real target stays inside the lab tree is read like any other record; a DIRECTORY symlink is
// never entered (its real directory is walked under its own path, so nothing is lost; entering it would report
// every record twice, multiply the walk per level, and let a link back to an ancestor loop). `root` must already be
// realpath'd by the caller (list() does this once, before the walk starts): comparing a realpath'd link target
// against a non-realpath'd root would wrongly judge an in-tree link as escaping whenever the root itself sits
// under a symlink (macOS, for example, where /tmp and /var are links into /private).
function* walkJson(dir, root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      let real;
      // Only a target that does not exist (ENOENT, or ENOTDIR when a parent of it is a file) is "nothing to walk". Any other failure resolving the link (permissions,
      // a symlink loop) is a real problem with this registry's own completeness, the same class as an unreadable
      // file: "could not check" must never silently read as "nothing there".
      try { real = realpathSync(path); }
      catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; throw error; }
      if (!withinRoot(root, real)) continue;
      const info = statSync(real);
      if (info.isDirectory()) continue; // a directory link is never entered (see above)
      if (info.isFile() && entry.name.endsWith('.json')) yield path;
      continue;
    }
    if (entry.isDirectory()) { yield* walkJson(path, root); continue; }
    if (entry.isFile() && entry.name.endsWith('.json')) yield path;
  }
}

/** A JSON Pointer reference token (RFC 6901 §3): '~' and '/' are not legal inside one unescaped, so a record whose
 * own object key contains either (unusual, but syntactically valid JSON) must not be allowed to corrupt the
 * pointers this registry reports. Order matters: escape '~' to '~0' before '/' to '~1', or a literal '/' would be
 * mis-escaped as '~01' instead of '~1'. */
const escapeToken = key => String(key).replaceAll('~', '~0').replaceAll('/', '~1');

/** Every laneCite-shaped object in a record's tree (onMain === false, accepted by the kit's own laneCiteProblems),
 * with the JSON pointer it was found at. A near-miss (onMain false but malformed) is not a cite: it is the
 * record's own publish-time validation that must catch it, never this registry. */
const FIELDS = ['commit', 'lane', 'baseMain', 'checkedAt'];
export function laneCites(root, rootAt = '') {
  // An explicit stack, no recursion and no spread: a deep or wide record must not overflow the call stack.
  const out = [];
  const stack = [[root, rootAt]];
  while (stack.length) {
    const [value, at] = stack.pop();
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) stack.push([value[i], `${at}/${i}`]);
      continue;
    }
    if (value && typeof value === 'object') {
      // The four fields must be strings before the kit is asked: the kit stringifies an array.
      if (value.onMain === false && FIELDS.every(k => typeof value[k] === 'string') && laneCiteProblems(value).length === 0) out.push({ at, cite: value });
      const entries = Object.entries(value);
      for (let i = entries.length - 1; i >= 0; i--) stack.push([entries[i][1], `${at}/${escapeToken(entries[i][0])}`]);
    }
  }
  return out;
}

/** The registry (odin-lab-waiting v1): every laneCite under site/data/labs/, sorted for a stable diff.
 * `labsDir` defaults to this repository's own site/data/labs, overridable for a test by LAB_WAITING_LABS_DIR (the
 * CLI's own env, so a subprocess test can run the real binary against a fixture instead of the live records) or by
 * calling list() directly with a path (the "site" root is then two levels up, so for a path that ends in data/labs,
 * `file` still comes out as "data/labs/<lab>/..."). */
export function list(labsDir = process.env.LAB_WAITING_LABS_DIR || LABS_DIR) {
  // Every component from the checkout root down to the lab root (site, site/data, or site/data/labs itself --
  // absolute or relative, a committed git tree can carry either) is attacker-controlled on a public repo: a PR can
  // replace any one of them with a symlink to anywhere, and a check on the lab root's own last component alone
  // would miss a symlink one or two levels higher, which still redirects the whole walk and reports the outside
  // content as genuine "data/labs/..." records. Anchored instead at real-path equality against the checkout:
  // resolve labsDir for real, and separately reconstruct where it SHOULD be by joining the checkout's own real
  // path with labsDir's literal, unresolved relative offset from the checkout. If a symlink anywhere in between
  // redirected the walk, the two will differ. The checkout folder itself being reached through a symlink (macOS's
  // /tmp, say -- tested in lab-waiting.test.mjs) is unaffected: both sides resolve through the SAME real checkout,
  // so they move together and still match.
  labsDir = resolve(labsDir);
  const siteRoot = dirname(dirname(labsDir));
  const checkout = dirname(siteRoot);
  const realLabs = realpathSync(labsDir);
  const expected = join(realpathSync(checkout), relative(checkout, labsDir));
  if (realLabs !== expected) {
    throw new Error(`lab-waiting: ${labsDir} is reached through a symlink between the checkout (${checkout}) and the lab root (it resolves to ${realLabs}, expected ${expected}) -- refusing to treat it as the lab tree root`);
  }
  const items = [];
  for (const path of walkJson(labsDir, realLabs)) {
    // Convert only the platform's own path separator to '/': on POSIX a backslash is a legal filename character,
    // and replacing it would collide two distinct files onto one reported `file`/`at`.
    const file = sep === '\\' ? relative(siteRoot, path).split('\\').join('/') : relative(siteRoot, path);
    const parts = file.split('/');
    const lab = parts.length > 3 ? parts[2] : parts[2].replace(/\.json$/, ''); // a record directly under the root: its stem
    // A record present in the tree but unreadable (permissions, I/O, vanished mid-walk) is a real problem with this
    // registry's own completeness, not a malformed record -- it must never read as "nothing is waiting for main".
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      throw new Error(`lab-waiting: could not check ${file}: ${error.message}`);
    }
    // Not JSON: cites nothing, never a crash for the whole registry. The record's own publish-time validation is
    // what must catch a malformed record -- never this registry, and never loudly (unlike an unreadable file above).
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      continue;
    }
    for (const { at, cite } of laneCites(record)) {
      items.push({ lab, file, at, commit: cite.commit, lane: cite.lane, baseMain: cite.baseMain, checkedAt: cite.checkedAt });
    }
  }
  const byCodeUnit = (x, y) => (x < y ? -1 : x > y ? 1 : 0); // code-unit order, the same under every locale
  items.sort((a, b) => byCodeUnit(a.file, b.file) || byCodeUnit(a.at, b.at));
  return { format: 'odin-lab-waiting', version: 1, items };
}

function flip(labsDir) {
  console.error(`lab-waiting.mjs flip: not yet implemented (a planned follow-on); no record changed under ${labsDir}`);
  return 1;
}

export function main(argv) {
  const [cmd] = argv;
  // An omitted value immediately before another flag (e.g. `--commit --main ...`) must not be read as `--commit`'s
  // own value -- that would pass the required-argument check below and reach `flip()`'s stub refusal (status 1)
  // instead of the usage refusal (status 2) the missing value actually calls for.
  const arg = (n, f) => {
    const i = argv.indexOf(`--${n}`);
    if (i <= 0) return f;
    const v = argv[i + 1];
    return v !== undefined && !v.startsWith('--') ? v : f;
  };
  const USAGE = 'usage: lab-waiting.mjs list [--json] | flip --commit <sha> --main <sha> --checked <date> --compare <word>';
  // Refuse anything the usage line does not name.
  if (cmd === 'list' && !(argv.length === 1 || (argv.length === 2 && argv[1] === '--json'))) { console.error(USAGE); return 2; }
  if (cmd === 'flip') {
    const rest = argv.slice(1);
    const seen = new Set();
    for (let i = 0; i < rest.length;) {
      const name = rest[i].startsWith('--') ? rest[i].slice(2) : '';
      if (!['commit', 'main', 'checked', 'compare'].includes(name) || seen.has(name)) { console.error(USAGE); return 2; }
      seen.add(name);
      i += rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') ? 2 : 1; // a missing value is the required-check's job
    }
  }
  if (cmd === 'list') {
    const registry = list();
    if (argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify(registry)}\n`);
    } else {
      for (const item of registry.items) console.log(`${item.commit.slice(0, 12)} ${item.lab} ${item.file}${item.at} (cited ${item.checkedAt}, lane ${item.lane})`);
      if (!registry.items.length) console.log('nothing is waiting for main');
    }
    return 0;
  }
  if (cmd === 'flip') {
    for (const name of ['commit', 'main', 'checked', 'compare']) {
      if (!arg(name)) { console.error(`lab-waiting.mjs flip: --${name} is required`); return 2; }
    }
    const SHAPE = { commit: /^[0-9a-f]{40}$/, main: /^[0-9a-f]{40}$/, checked: /^\d{4}-\d{2}-\d{2}$/ };
    for (const [name, shape] of Object.entries(SHAPE)) {
      if (!shape.test(arg(name))) { console.error(`lab-waiting.mjs flip: --${name} has the wrong shape`); return 2; }
    }
    // The same date contract the kit applies to a cite's checkedAt: 2026-02-30 has the shape but is no date.
    if (!realInstant(`${arg('checked')}T00:00:00Z`)) { console.error('lab-waiting.mjs flip: --checked is not a real date'); return 2; }
    return flip(process.env.LAB_WAITING_LABS_DIR || LABS_DIR);
  }
  console.error('usage: lab-waiting.mjs list [--json] | flip --commit <sha> --main <sha> --checked <date> --compare <word>');
  return 2;
}

// process.exitCode, not process.exit(): the latter can terminate the process before a large stdout write (the
// `list --json` registry, piped to a consumer) has fully drained, truncating output while still reporting success.
// Setting the exit code and letting the event loop finish naturally waits for the write to complete first.
// Compare REAL paths on both sides, explicitly -- import.meta.url is not guaranteed to already be the real path
// (under `--preserve-symlinks-main`, for one, it keeps the symlinked spelling), so comparing it as-is against a
// resolved argv[1] can wrongly disagree when the script is reached through a symlinked checkout: main() would
// then never run, and the CLI would exit 0 silently instead of refusing. Never throw when argv[1] is not a file.
const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) process.exitCode = main(process.argv.slice(2));
