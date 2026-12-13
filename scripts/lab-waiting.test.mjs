import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { laneCites, list } from './lab-waiting.mjs';

const COMMIT = 'd02ee74b96a997095950185a20afa05a908a2ff0';
const BASE = 'aa35e6dbf07d5e61d5d836389daa214bd9c5e49a';
// Mode 000 stops a read only for a non-root user on a POSIX system: root, and Windows, read the file anyway.
const MODE_000_DOES_NOT_BLOCK = process.platform === 'win32' || process.getuid?.() === 0;
const laneCite = (over = {}) => ({ onMain: false, commit: COMMIT, lane: 'lane/x', baseMain: BASE, checkedAt: '2026-10-28', ...over });

test('laneCites finds a laneCite under a top-level key and reports its pointer', () => {
  const found = laneCites({ source: laneCite() });
  assert.equal(found.length, 1);
  assert.equal(found[0].at, '/source');
  assert.equal(found[0].cite.commit, COMMIT);
});

test('laneCites finds a cite nested inside arrays and objects', () => {
  const found = laneCites({ a: [{ b: laneCite() }, { c: { d: laneCite({ commit: '1'.repeat(40) }) } }] });
  assert.deepEqual(found.map(f => f.at).sort(), ['/a/0/b', '/a/1/c/d']);
});

test('laneCites skips onMain: true (already cited as main, not waiting)', () => {
  assert.deepEqual(laneCites({ source: { onMain: true, commit: COMMIT } }), []);
});

test('laneCites skips an onMain that is a commit-hash string, not the boolean false (engine-history.json shape)', () => {
  assert.deepEqual(laneCites({ points: [{ onMain: COMMIT, commit: BASE }] }), []);
});

test('laneCites skips a near-miss: onMain false but missing the laneCite fields', () => {
  assert.deepEqual(laneCites({ source: { onMain: false, commit: COMMIT } }), []);
  assert.deepEqual(laneCites({ source: { onMain: false, commit: 'not-hex', lane: 'x', baseMain: BASE, checkedAt: '2026-10-28' } }), []);
});

test('laneCites never descends into a string or a number', () => {
  assert.deepEqual(laneCites('onMain'), []);
  assert.deepEqual(laneCites(42), []);
  assert.deepEqual(laneCites(null), []);
});

test('laneCites escapes ~ and / in an object key per RFC 6901 (a literal / or ~ in a key must not corrupt the pointer)', () => {
  const found = laneCites({ 'weird/key~x': laneCite() });
  assert.equal(found.length, 1);
  assert.equal(found[0].at, '/weird~1key~0x');
  // Order matters: escaping '/' before '~' would turn a literal '/' into '~01' instead of '~1'.
  assert.equal(laneCites({ 'a/~/b': laneCite() })[0].at, '/a~1~0~1b');
});

test('a literal "a/b" key and a nested a -> b object get two DIFFERENT pointers, and unescaping each one (RFC 6901) resolves back to its own cite, never the other', () => {
  const flatCite = laneCite({ commit: '1'.repeat(40) });
  const nestedCite = laneCite({ commit: '2'.repeat(40) });
  const record = { 'a/b': flatCite, a: { b: nestedCite } };
  const found = laneCites(record);
  assert.equal(found.length, 2);
  const byCommit = new Map(found.map(f => [f.cite.commit, f.at]));
  assert.notEqual(byCommit.get(flatCite.commit), byCommit.get(nestedCite.commit), 'the flat key and the nested path must not collide on the same pointer string');
  // RFC 6901 §4's own decode order: '~1' -> '/' first, then '~0' -> '~' -- the reverse of escapeToken's own order.
  const resolve = (obj, pointer) => {
    if (pointer === '') return obj;
    const segments = pointer.slice(1).split('/').map(s => s.replaceAll('~1', '/').replaceAll('~0', '~'));
    return segments.reduce((o, seg) => o[seg], obj);
  };
  assert.equal(resolve(record, byCommit.get(flatCite.commit)), flatCite, "the flat key's own pointer must resolve back to the flat-key cite");
  assert.equal(resolve(record, byCommit.get(nestedCite.commit)), nestedCite, "the nested path's own pointer must resolve back to the nested cite");
});

function withFixture(fn) {
  const root = mkdtempSync(join(resolve(tmpdir()), 'lab-waiting-'));
  try {
    return fn(root, join(root, 'site', 'data', 'labs'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// bytes + mtime + ctime + inode. mtime alone is not enough: it can be put back deliberately (utimesSync, or a
// `touch -r` of a saved reference) after a write-then-restore. ctime (the inode's own change time) moves on a metadata or
// content change and -- unlike mtime -- userland code cannot set it back to an earlier value, so it survives a
// deliberate mtime restore. This still does not prove NO write occurred (a write under coarse-grained filesystem
// timestamps, or a write that touches a file never read back here, can still slip through); the flip CLI is also
// run under Node's --permission flag below, which stops an ordinary node:fs write or a spawned child process (not
// a proof either -- see the comment there), with this fingerprint as a second, independent signal.
function fingerprint(path) {
  const s = statSync(path, { bigint: true });
  return { bytes: readFileSync(path), mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs, ino: s.ino };
}

function assertUntouched(path, before, label) {
  const after = fingerprint(path);
  assert.deepEqual(after.bytes, before.bytes, `${label}: bytes changed`);
  assert.equal(after.mtimeNs, before.mtimeNs, `${label}: mtime changed -- a write happened even though the bytes ended up the same`);
  assert.equal(after.ctimeNs, before.ctimeNs, `${label}: ctime changed -- the file's content or metadata was touched, even though mtime was restored too (ctime cannot be set back by userland code)`);
  assert.equal(after.ino, before.ino, `${label}: inode changed -- the file was replaced (e.g. write-to-temp-then-rename), not left alone`);
}

function snapshotDir(dir) {
  return { entries: readdirSync(dir).sort(), ctimeNs: statSync(dir, { bigint: true }).ctimeNs };
}

function assertDirsUntouched(dirs, before, label) {
  for (const dir of dirs) {
    const after = snapshotDir(dir);
    assert.deepEqual(after.entries, before[dir].entries, `${label}: ${dir}'s own entries changed`);
    assert.equal(after.ctimeNs, before[dir].ctimeNs, `${label}: ${dir}'s own ctime changed -- something was added, removed or renamed in it even if no existing file's bytes moved`);
  }
}

test('list() walks a fixture tree and reports exactly the valid laneCite, by file and pointer', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    mkdirSync(join(labsDir, 'rogue'), { recursive: true });
    writeFileSync(join(labsDir, 'agent-space', 'outage.json'), JSON.stringify({ source: laneCite() }));
    writeFileSync(join(labsDir, 'rogue', 'record.json'), JSON.stringify({ runs: [{ commit: { onMain: true, commit: BASE } }] }));
    writeFileSync(join(labsDir, 'rogue', 'broken.json'), '{ not json');
    const registry = list(labsDir);
    assert.equal(registry.format, 'odin-lab-waiting');
    assert.equal(registry.version, 1);
    assert.equal(registry.items.length, 1);
    assert.deepEqual(registry.items[0], {
      lab: 'agent-space', file: 'data/labs/agent-space/outage.json', at: '/source',
      commit: COMMIT, lane: 'lane/x', baseMain: BASE, checkedAt: '2026-10-28',
    });
  });
});

test('list() fails loudly on a record it cannot read, never as "nothing is waiting for main"', { skip: MODE_000_DOES_NOT_BLOCK }, () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'locked'), { recursive: true });
    const file = join(labsDir, 'locked', 'secret.json');
    writeFileSync(file, JSON.stringify({ source: laneCite() }));
    chmodSync(file, 0o000);
    try {
      assert.throws(() => list(labsDir), /could not check.*locked\/secret\.json/);
    } finally {
      chmodSync(file, 0o600); // restore before withFixture's rmSync cleans up
    }
  });
});

test('list() still skips a record it can read but cannot parse, rather than throwing (the two failures are not the same)', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'rogue'), { recursive: true });
    writeFileSync(join(labsDir, 'rogue', 'broken.json'), '{ not json');
    assert.deepEqual(list(labsDir).items, []);
  });
});

test('list() never follows a symlink that escapes the lab tree, even one that points at a valid laneCite', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.json'), JSON.stringify({ source: laneCite() }));
    symlinkSync(join(outside, 'secret.json'), join(labsDir, 'agent-space', 'escape.json'));
    assert.deepEqual(list(labsDir).items, [], 'the escaping symlink must never be read, let alone cited');
  });
});

test('list() still reads a FILE symlink whose target stays inside the lab tree', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    writeFileSync(join(labsDir, 'agent-space', 'real.json'), JSON.stringify({ source: laneCite() }));
    symlinkSync(join(labsDir, 'agent-space', 'real.json'), join(labsDir, 'agent-space', 'alias.json'));
    assert.equal(list(labsDir).items.length, 2, 'both the real file and the in-tree alias are read');
  });
});

test('list() skips a dangling symlink (its target does not exist) instead of throwing', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    symlinkSync(join(labsDir, 'agent-space', 'does-not-exist.json'), join(labsDir, 'agent-space', 'dangling.json'));
    assert.deepEqual(list(labsDir).items, []);
  });
});

test('list() still reads an in-tree FILE symlink even when the lab root itself is reached through a symlink (the root is realpath\'d once, not compared as literally passed)', () => {
  withFixture(root => {
    const realBase = join(root, 'real');
    mkdirSync(join(realBase, 'site', 'data', 'labs', 'agent-space'), { recursive: true });
    const linkedBase = join(root, 'link');
    symlinkSync(realBase, linkedBase, 'junction');
    const labsDirViaLink = join(linkedBase, 'site', 'data', 'labs');
    const realFile = join(realBase, 'site', 'data', 'labs', 'agent-space', 'real.json');
    writeFileSync(realFile, JSON.stringify({ source: laneCite() }));
    symlinkSync(realFile, join(realBase, 'site', 'data', 'labs', 'agent-space', 'alias.json'));
    assert.equal(list(labsDirViaLink).items.length, 2, 'both the real file and its in-tree alias must be found, even though the walk reaches them through the root-level symlink too');
  });
});

// A forged lab tree outside site/ but still inside the fixture checkout itself (`root`), found at
// <elsewhere>/<innerPath>/attacker-lab/forged.json -- `innerPath` lets the same forged content sit at the right
// depth whichever component becomes the symlink below (labs itself needs the content directly under the target;
// site/data needs it under <target>/labs; site needs it under <target>/data/labs).
function withForgedTarget(root, innerPath = '') {
  const elsewhere = join(root, 'elsewhere');
  const forgedDir = join(elsewhere, innerPath, 'attacker-lab');
  mkdirSync(forgedDir, { recursive: true });
  writeFileSync(join(forgedDir, 'forged.json'), JSON.stringify({ source: laneCite() }));
  return elsewhere;
}

const ESCAPES_CHECKOUT = /is reached through a symlink between the checkout/;

test('list() refuses when the lab root itself (not an ancestor) is a symlink, instead of silently adopting its target as the trusted boundary', () => {
  withFixture((root, labsDir) => {
    const elsewhere = withForgedTarget(root);
    mkdirSync(dirname(labsDir), { recursive: true }); // site/data/, so site/data/labs can be the symlink itself
    symlinkSync(elsewhere, labsDir, 'junction');
    assert.throws(() => list(labsDir), ESCAPES_CHECKOUT, 'the lab root entry itself being a symlink must refuse, never walk and report its target as "data/labs/..." content');
  });
});

test('list() refuses when site/data (between the checkout and the lab root, not the lab root itself) is a symlink', () => {
  withFixture((root, labsDir) => {
    const elsewhere = withForgedTarget(root, 'labs');
    const site = dirname(dirname(labsDir)); // root/site
    mkdirSync(site, { recursive: true });
    symlinkSync(elsewhere, join(site, 'data'), 'junction');
    assert.throws(() => list(labsDir), ESCAPES_CHECKOUT, 'a symlink one level above the lab root must refuse too, not just the lab root\'s own entry');
  });
});

test('list() refuses when site itself (the first folder below the checkout) is a symlink', () => {
  withFixture((root, labsDir) => {
    const elsewhere = withForgedTarget(root, join('data', 'labs'));
    symlinkSync(elsewhere, dirname(dirname(labsDir)), 'junction'); // root/site
    assert.throws(() => list(labsDir), ESCAPES_CHECKOUT, 'a symlink two levels above the lab root must refuse too');
  });
});

test('list() refuses a relative symlink the same way as an absolute one (the form a link committed to this repo would usually have)', () => {
  withFixture((root, labsDir) => {
    withForgedTarget(root, 'labs');
    const site = dirname(dirname(labsDir));
    mkdirSync(site, { recursive: true });
    symlinkSync(join('..', 'elsewhere'), join(site, 'data'), 'junction');
    assert.throws(() => list(labsDir), ESCAPES_CHECKOUT, 'a relative symlink must be caught the same as an absolute one');
  });
});

test('list() refuses even when the caller-supplied root carries a trailing separator or a "/." segment (pins the resolve() call itself, not just the symlink check)', () => {
  withFixture((root, labsDir) => {
    const elsewhere = withForgedTarget(root, join('data', 'labs'));
    const site = dirname(dirname(labsDir)); // root/site
    symlinkSync(elsewhere, site, 'junction');
    assert.throws(() => list(labsDir + '/'), ESCAPES_CHECKOUT, 'a trailing separator must not let the symlink through unresolved');
    // String concatenation, not path.join(labsDir, '.') -- join() normalises a trailing "/." segment straight back
    // to labsDir itself, which would make this assertion a silent no-op duplicate of the plain labsDir case.
    assert.throws(() => list(labsDir + '/.'), ESCAPES_CHECKOUT, 'a trailing "/." segment must not let the symlink through unresolved either');
  });
});

test('list() fails loudly on a symlink loop, never as "nothing to walk" -- only a target that does not exist (ENOENT, ENOTDIR) is swallowed', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    const a = join(labsDir, 'agent-space', 'loop-a.json');
    const b = join(labsDir, 'agent-space', 'loop-b.json');
    symlinkSync(b, a);
    symlinkSync(a, b);
    assert.throws(() => list(labsDir), e => e.code === 'ELOOP', 'a symlink loop must propagate (ELOOP), not be swallowed like a dangling target');
  });
});

test('list() never enters an in-tree directory link, so a link back to its own ancestor cannot loop', () => {
  withFixture((root, labsDir) => {
    const sub = join(labsDir, 'lab1', 'sub');
    mkdirSync(sub, { recursive: true });
    symlinkSync('..', join(sub, 'back'), 'junction'); // sub/back -> sub/.. = labsDir/lab1, an ancestor already on the walk
    writeFileSync(join(sub, 'r.json'), JSON.stringify({ source: laneCite() }));
    assert.deepEqual(list(labsDir).items.map(i => i.file), ['data/labs/lab1/sub/r.json'], 'a directory link is never entered, so a link back to an ancestor cannot loop');
  });
});

test('list() sorts by file then pointer', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'b-lab'), { recursive: true });
    mkdirSync(join(labsDir, 'a-lab'), { recursive: true });
    writeFileSync(join(labsDir, 'b-lab', 'x.json'), JSON.stringify({ z: laneCite(), a: laneCite() }));
    writeFileSync(join(labsDir, 'a-lab', 'y.json'), JSON.stringify({ source: laneCite() }));
    const registry = list(labsDir);
    assert.deepEqual(registry.items.map(i => `${i.file}${i.at}`), [
      'data/labs/a-lab/y.json/source',
      'data/labs/b-lab/x.json/a',
      'data/labs/b-lab/x.json/z',
    ]);
  });
});

// On POSIX, '\' is a legal filename character, not a path separator -- unlike Windows, where it is the real
// separator and a filename cannot contain one at all. Converting every backslash to '/' regardless of platform
// would collide a record whose own name has one onto a different, usually nonexistent path.
test('list() resolves the emitted file path back to its own real source file, even one whose name contains a literal backslash (legal on POSIX only)', { skip: process.platform === 'win32' ? 'a filename cannot contain \\ on Windows, where it is the path separator -- nothing to test with there' : false }, () => {
  withFixture((root, labsDir) => {
    const dir = join(labsDir, 'agent-space');
    mkdirSync(dir, { recursive: true });
    const name = 'weird\\name.json';
    writeFileSync(join(dir, name), JSON.stringify({ source: laneCite() }));
    const registry = list(labsDir);
    assert.equal(registry.items.length, 1);
    const siteRoot = dirname(dirname(labsDir));
    const resolved = join(siteRoot, registry.items[0].file);
    assert.equal(statSync(resolved).ino, statSync(join(dir, name)).ino, 'the emitted file path must resolve to the exact real source file, backslash and all');
  });
});

// A specific item's exact shape is asserted only against a fixture (above); the live registry can change the day
// the lane actually flips, and this test must not break the day it does. It only checks the shared contract every
// item must meet, over whatever the real tree holds right now.
test('list() against this repository\'s own committed records: every item meets the shared contract, whatever it holds today', () => {
  const savedLabsDirEnv = process.env.LAB_WAITING_LABS_DIR;
  delete process.env.LAB_WAITING_LABS_DIR;
  let registry;
  try {
    registry = list();
  } finally {
    if (savedLabsDirEnv !== undefined) process.env.LAB_WAITING_LABS_DIR = savedLabsDirEnv;
  }
  assert.equal(registry.format, 'odin-lab-waiting');
  assert.equal(registry.version, 1);
  const HEX40 = /^[0-9a-f]{40}$/, DAY = /^\d{4}-\d{2}-\d{2}$/, FILE = /^data\/labs\/[a-z0-9][a-z0-9._/-]*\.json$/;
  for (const item of registry.items) {
    for (const k of ['lab', 'file', 'at', 'commit', 'lane', 'baseMain', 'checkedAt']) assert.ok(k in item, `${item.file}${item.at}: no ${k}`);
    assert.match(item.commit, HEX40, item.file);
    assert.match(item.baseMain, HEX40, item.file);
    assert.match(item.checkedAt, DAY, item.file);
    assert.match(item.file, FILE);
    assert.notEqual(item.commit, item.baseMain);
    assert.ok(item.lab && item.lane, item.file);
  }
});

// The CLI tests below run the real binary as a subprocess (exercising argv parsing, stdout formatting and exit
// codes exactly as a real invocation would). Every `list` test, and every `flip` test that reaches flip() except
// the first, sets LAB_WAITING_LABS_DIR to a disposable fixture so it never touches this repository's own live,
// mutable records. The first `flip` test runs at the live default root, to check that the default path leaves the
// live record untouched too. The `flip` argument tests that run at the live default root are refused before flip() runs, and
// check that the live record is left untouched.
// process.exit() can terminate the process before a large stdout write -- piped to the parent, exactly this
// subprocess's own setup -- has fully drained, truncating the JSON mid-item while the process still reports
// success. A registry well past any common pipe buffer size (commonly 64 KiB) makes that race observable.
test('CLI: list --json does not truncate a registry larger than a pipe buffer -- process.exitCode, not process.exit(), lets stdout drain first', () => {
  withFixture((root, labsDir) => {
    const N = 3000;
    for (let i = 0; i < N; i++) {
      const dir = join(labsDir, `lab${String(i).padStart(4, '0')}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'record.json'), JSON.stringify({ source: laneCite({ commit: i.toString(16).padStart(40, '0') }) }));
    }
    const out = execFileSync(process.execPath, ['scripts/lab-waiting.mjs', 'list', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, LAB_WAITING_LABS_DIR: labsDir },
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.ok(out.length > 65536, `fixture is only ${out.length} bytes, not reliably past a 64 KiB pipe buffer`);
    const registry = JSON.parse(out);
    assert.equal(registry.items.length, N, 'the full registry must be present, not truncated mid-write');
    const last = registry.items[registry.items.length - 1];
    assert.ok(last && /^[0-9a-f]{40}$/.test(last.commit), 'the last item must be a complete, parseable record, not cut off');
  });
});

test('CLI: list --json prints the odin-lab-waiting registry, against a fixture', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    writeFileSync(join(labsDir, 'agent-space', 'outage.json'), JSON.stringify({ source: laneCite() }));
    const out = execFileSync(process.execPath, ['scripts/lab-waiting.mjs', 'list', '--json'], { encoding: 'utf8', env: { ...process.env, LAB_WAITING_LABS_DIR: labsDir } });
    const registry = JSON.parse(out);
    assert.equal(registry.format, 'odin-lab-waiting');
    assert.ok(registry.items.some(i => i.file === 'data/labs/agent-space/outage.json' && i.commit === COMMIT));
  });
});

test('CLI: list without --json prints a human line per item, against a fixture', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    writeFileSync(join(labsDir, 'agent-space', 'outage.json'), JSON.stringify({ source: laneCite() }));
    const out = execFileSync(process.execPath, ['scripts/lab-waiting.mjs', 'list'], { encoding: 'utf8', env: { ...process.env, LAB_WAITING_LABS_DIR: labsDir } });
    assert.match(out, new RegExp(`${COMMIT.slice(0, 12)} agent-space data/labs/agent-space/outage\\.json/source`));
  });
});

test('CLI: list says nothing is waiting when the fixture has no cite', () => {
  withFixture((root, labsDir) => {
    mkdirSync(labsDir, { recursive: true });
    const out = execFileSync(process.execPath, ['scripts/lab-waiting.mjs', 'list'], { encoding: 'utf8', env: { ...process.env, LAB_WAITING_LABS_DIR: labsDir } });
    assert.match(out, /nothing is waiting for main/);
  });
});

// The flip tests below that reach flip() run it TWICE: once plain (a real write, if the code ever made one, would land and the
// fingerprint below would see it) and once under Node's own permission model with only --allow-fs-read granted.
// Under the flag, an ordinary node:fs write or a spawned child process fails outright with ERR_ACCESS_DENIED --
// a seat belt for those two paths, not a proof: Node's own docs name node:sqlite and an already-open file
// descriptor as ways around it (nothing here exercises either), and a write the code itself swallows (its own
// try/catch, or one made before it prints the refusal) would still exit however the code says to, flag or no
// flag. assertUntouched() (bytes/mtime/ctime/inode) is the independent, code-behavior-agnostic signal underneath
// both runs; the fixture tests also snapshot each folder of the fixture (entries + ctime), so a write that
// lands as a new or removed file (not just a changed one) is caught too. The flag's own spelling differs by Node
// minor -- stable `--permission` from 22.13, experimental `--experimental-permission` for 22.0-22.12, both
// admitted by this repo's own engines field ('>=22 <23') -- so it is picked at runtime, not hardcoded.
const PERMISSION_FLAG = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';

// Status 1 plus the stub's own refusal text, and -- since a real permission denial would instead surface
// ERR_ACCESS_DENIED from inside node:fs -- that string's absence too. Not an exact-stderr match: the older,
// experimental flag spelling (22.0-22.12) prints its own ExperimentalWarning lines ahead of the refusal.
const refusedCleanly = e => e.status === 1
  && /not yet implemented/.test(e.stderr.toString())
  && !/ERR_ACCESS_DENIED/.test(e.stderr.toString());

function runFlip(flagged, args, env) {
  const nodeArgs = flagged ? [PERMISSION_FLAG, '--allow-fs-read=*'] : [];
  return execFileSync(process.execPath, [...nodeArgs, 'scripts/lab-waiting.mjs', 'flip', ...args], { stdio: 'pipe', env });
}

test('CLI: flip refuses (not yet built) and leaves site/data/labs/agent-space/outage.json untouched -- bytes, mtime, ctime AND inode -- with every argument present, run both plain and under the permission flag', () => {
  const RECORD = 'site/data/labs/agent-space/outage.json';
  const ARGS = ['--commit', COMMIT, '--main', '1'.repeat(40), '--checked', '2026-11-28', '--compare', 'diverged'];
  const liveEnv = { ...process.env };
  delete liveEnv.LAB_WAITING_LABS_DIR;

  let before = fingerprint(RECORD);
  try {
    assert.throws(() => runFlip(false, ARGS, liveEnv), e => refusedCleanly(e) && e.stderr.toString().includes(`no record changed under ${resolve('site', 'data', 'labs')}`));
  } finally {
    assertUntouched(RECORD, before, 'the live record, plain run');
  }

  before = fingerprint(RECORD);
  try {
    assert.throws(() => runFlip(true, ARGS, liveEnv), refusedCleanly);
  } finally {
    assertUntouched(RECORD, before, 'the live record, under the permission flag');
  }
});

// Each compare word gets the full assertion body, so a writer that acts on only one of them is caught. Every
// word a compare can return is covered here, not only the ones a specific caller is known to pass. For
// "identical", --main equals --commit: that is what identical means for a commit that is the main head.
for (const compare of ['diverged', 'identical', 'ahead', 'behind']) {
  test(`CLI: flip --compare ${compare}, pointed at a disposable fixture via LAB_WAITING_LABS_DIR, refuses and leaves EVERY record and folder in that fixture untouched, plain and under the permission flag`, () => {
    withFixture((root, labsDir) => {
      const agentSpace = join(labsDir, 'agent-space');
      const rogue = join(labsDir, 'rogue');
      mkdirSync(agentSpace, { recursive: true });
      mkdirSync(rogue, { recursive: true });
      const citeFile = join(agentSpace, 'outage.json');
      const otherFile = join(rogue, 'record.json');
      writeFileSync(citeFile, JSON.stringify({ source: laneCite({ commit: COMMIT }) }));
      writeFileSync(otherFile, JSON.stringify({ runs: [{ onMain: true, commit: BASE }] }));
      const env = { ...process.env, LAB_WAITING_LABS_DIR: labsDir };
      const ARGS = ['--commit', COMMIT, '--main', compare === 'identical' ? COMMIT : '1'.repeat(40), '--checked', '2026-11-28', '--compare', compare];
      const dirs = [root, join(root, 'site'), dirname(labsDir), labsDir, agentSpace, rogue];
      const snapshotDirs = () => Object.fromEntries(dirs.map(d => [d, snapshotDir(d)]));
      const named = e => refusedCleanly(e) && e.stderr.toString().includes(`no record changed under ${labsDir}`);
      for (const flagged of [false, true]) {
        const label = flagged ? 'under the permission flag' : 'plain run';
        const before = { cite: fingerprint(citeFile), other: fingerprint(otherFile), dirs: snapshotDirs() };
        assert.throws(() => runFlip(flagged, ARGS, env), named);
        assertUntouched(citeFile, before.cite, `the record holding --commit, ${label}`);
        assertUntouched(otherFile, before.other, `every other record, ${label}`);
        assertDirsUntouched(dirs, before.dirs, label);
      }
    });
  });
}

const LIVE_RECORD = 'site/data/labs/agent-space/outage.json';
function refusesWithUsage(args, message) {
  const before = fingerprint(LIVE_RECORD);
  const liveEnv = { ...process.env };
  delete liveEnv.LAB_WAITING_LABS_DIR;
  assert.throws(() => execFileSync(process.execPath, ['scripts/lab-waiting.mjs', ...args], { stdio: 'pipe', env: liveEnv }), e => e.status === 2 && message.test(e.stderr.toString()) && e.stdout.toString() === '');
  assertUntouched(LIVE_RECORD, before, args.join(' '));
}

test('CLI: flip with a missing argument refuses before trying anything', () => {
  refusesWithUsage(['flip', '--commit', COMMIT], /--main is required/);
});

// `--commit` immediately followed by another flag, `--main`, with no value of its own in between: the value an
// unguarded `argv[i + 1]` read would take for `--commit` is the literal string `--main`, which would pass the
// required-argument check and reach the stub's refusal (status 1) instead of this usage refusal (status 2).
test('CLI: flip rejects a following option name standing in for a missing value, the same as the value being wholly absent', () => {
  refusesWithUsage(['flip', '--commit', '--main', COMMIT, '--checked', '2026-11-28', '--compare', 'diverged'], /--commit is required/);
  refusesWithUsage(['flip', '--commit', COMMIT, '--main', '--checked', '2026-11-28', '--compare', 'ahead'], /--main is required/);
  refusesWithUsage(['flip', '--commit', COMMIT, '--main', BASE, '--checked', '--compare', 'ahead'], /--checked is required/);
});

test('CLI: an unknown command prints usage and refuses', () => {
  assert.throws(() => execFileSync(process.execPath, ['scripts/lab-waiting.mjs', 'nonsense'], { stdio: 'pipe' }), e => e.status === 2 && /usage: lab-waiting\.mjs/.test(e.stderr.toString()));
});

const cliIn = (labsDir, args, extra = {}) => execFileSync(process.execPath, ['scripts/lab-waiting.mjs', ...args], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, LAB_WAITING_LABS_DIR: labsDir }, ...extra });
const usageRefusal = e => e.status === 2 && /usage: lab-waiting\.mjs/.test(e.stderr.toString()) && e.stdout.toString() === '';

test('CLI: run through a symlinked path to the checkout, the script still runs (never a silent exit 0)', { skip: process.platform === 'win32' }, () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'a-lab'), { recursive: true });
    writeFileSync(join(labsDir, 'a-lab', 'r.json'), JSON.stringify({ source: laneCite() }));
    const link = join(root, 'checkout-link');
    symlinkSync(process.cwd(), link);
    assert.throws(() => execFileSync(process.execPath, [join(link, 'scripts', 'lab-waiting.mjs'), 'nonsense'], { stdio: 'pipe' }), usageRefusal);
    const out = execFileSync(process.execPath, [join(link, 'scripts', 'lab-waiting.mjs'), 'list', '--json'], { encoding: 'utf8', env: { ...process.env, LAB_WAITING_LABS_DIR: labsDir } });
    assert.equal(JSON.parse(out).items.length, 1);
  });
});

// Under `--preserve-symlinks-main`, Node keeps import.meta.url at the symlinked spelling instead of resolving it
// to the real file -- comparing it as-is against a resolved argv[1] would then wrongly disagree, skip main(),
// and exit 0 silently instead of refusing. It runs against a disposable fixture (LAB_WAITING_LABS_DIR), plain and
// under the permission flag, and checks the fixture's record and every folder of the fixture after each run.
test('CLI: run through a symlinked checkout with --preserve-symlinks-main, the script still runs (never a silent exit 0) and leaves the fixture untouched', { skip: process.platform === 'win32' }, () => {
  withFixture((root, labsDir) => {
    const agentSpace = join(labsDir, 'agent-space');
    mkdirSync(agentSpace, { recursive: true });
    const citeFile = join(agentSpace, 'outage.json');
    writeFileSync(citeFile, JSON.stringify({ source: laneCite({ commit: COMMIT }) }));
    const link = join(root, 'checkout-link-preserve');
    symlinkSync(process.cwd(), link);
    const env = { ...process.env, LAB_WAITING_LABS_DIR: labsDir };
    const args = ['--preserve-symlinks-main', join(link, 'scripts', 'lab-waiting.mjs'), 'flip', '--commit', COMMIT, '--main', BASE, '--checked', '2026-11-28', '--compare', 'diverged'];
    const dirs = [root, join(root, 'site'), dirname(labsDir), labsDir, agentSpace];
    for (const flagged of [false, true]) {
      const label = `run through a symlinked checkout with --preserve-symlinks-main, ${flagged ? 'under the permission flag' : 'plain run'}`;
      const before = { cite: fingerprint(citeFile), dirs: Object.fromEntries(dirs.map(d => [d, snapshotDir(d)])) };
      assert.throws(
        () => execFileSync(process.execPath, [...(flagged ? [PERMISSION_FLAG, '--allow-fs-read=*'] : []), ...args], { stdio: 'pipe', encoding: 'utf8', env }),
        e => refusedCleanly(e) && e.stderr.toString().includes(`no record changed under ${labsDir}`),
        'main() must still run under --preserve-symlinks-main, not be silently skipped',
      );
      assertUntouched(citeFile, before.cite, `the record, ${label}`);
      assertDirsUntouched(dirs, before.dirs, label);
    }
  });
});

test('list(): a record directly under labs/ gets its stem as lab, never a name ending in .json', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    writeFileSync(join(labsDir, 'agent-space.json'), JSON.stringify({ source: laneCite() }));
    writeFileSync(join(labsDir, 'agent-space', 'outage.json'), JSON.stringify({ source: laneCite() }));
    assert.deepEqual(list(labsDir).items.map(i => i.lab), ['agent-space', 'agent-space']);
  });
});

test('list(): the order is code-unit order, the same under every locale (a-lab before a_lab, /B before /a)', () => {
  withFixture((root, labsDir) => {
    for (const lab of ['a_lab', 'a-lab']) { mkdirSync(join(labsDir, lab), { recursive: true }); writeFileSync(join(labsDir, lab, 'r.json'), JSON.stringify({ a: laneCite(), B: laneCite() })); }
    assert.deepEqual(list(labsDir).items.map(i => `${i.file}${i.at}`), [
      'data/labs/a-lab/r.json/B', 'data/labs/a-lab/r.json/a', 'data/labs/a_lab/r.json/B', 'data/labs/a_lab/r.json/a',
    ]);
  });
});

test('list(): a deeply nested but valid record does not stop the registry', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'a-lab'), { recursive: true });
    writeFileSync(join(labsDir, 'a-lab', 'good.json'), JSON.stringify({ source: laneCite() }));
    writeFileSync(join(labsDir, 'a-lab', 'deep.json'), '['.repeat(10000) + ']'.repeat(10000));
    assert.equal(list(labsDir).items.length, 1);
  });
});

test('list(): directory links without a cycle do not multiply the walk (12 levels of two links each, one record)', { skip: process.platform === 'win32' }, () => {
  withFixture((root, labsDir) => {
    const levels = 12;
    for (let i = 0; i <= levels; i++) mkdirSync(join(labsDir, `L${i}`), { recursive: true });
    for (let i = 0; i < levels; i++) for (const n of ['x', 'y']) symlinkSync(join('..', `L${i + 1}`), join(labsDir, `L${i}`, n));
    writeFileSync(join(labsDir, `L${levels}`, 'r.json'), JSON.stringify({ source: laneCite() }));
    assert.equal(list(labsDir).items.length, 1);
  });
});

test('laneCites: a cite whose commit, baseMain or checkedAt is an array is not a cite', () => {
  assert.deepEqual(laneCites({ source: laneCite({ commit: [COMMIT] }) }), []);
  assert.deepEqual(laneCites({ source: laneCite({ baseMain: [BASE] }) }), []);
  assert.deepEqual(laneCites({ source: laneCite({ checkedAt: ['2026-10-28'] }) }), []);
  assert.deepEqual(laneCites({ source: laneCite({ commit: [BASE] }) }), []);
});

test('CLI: arguments the usage line does not name are refused with status 2 and nothing on stdout', () => {
  withFixture((root, labsDir) => {
    mkdirSync(labsDir, { recursive: true });
    const four = ['--commit', COMMIT, '--main', BASE, '--checked', '2026-11-28', '--compare', 'ahead'];
    for (const args of [['list', '--jsno'], ['list', '--JSON'], ['list', 'extra'], ['list', '--json', 'extra'], ['flip', ...four, '--dry-run'], ['flip', '--commit', BASE, ...four]]) {
      assert.throws(() => cliIn(labsDir, args), usageRefusal, args.join(' '));
    }
  });
});

test('list(): only regular files and file links named *.json are read', { skip: process.platform === 'win32' }, () => {
  withFixture((root, labsDir) => {
    const dir = join(labsDir, 'a-lab');
    mkdirSync(dir, { recursive: true });
    for (const name of ['r.json', 'notes.txt', 'r.json.sha256']) writeFileSync(join(dir, name), JSON.stringify({ source: laneCite() }));
    symlinkSync('r.json', join(dir, 'alias.txt'));
    assert.deepEqual(list(labsDir).items.map(i => i.file), ['data/labs/a-lab/r.json']);
  });
});

test('list(): a link to the lab root\'s own parent is never walked', { skip: process.platform === 'win32' }, () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'a-lab'), { recursive: true });
    mkdirSync(join(labsDir, '..', 'other'), { recursive: true });
    writeFileSync(join(labsDir, 'a-lab', 'r.json'), JSON.stringify({ source: laneCite() }));
    writeFileSync(join(labsDir, '..', 'other', 'outside.json'), JSON.stringify({ source: laneCite() }));
    symlinkSync(join('..', '..'), join(labsDir, 'a-lab', 'up'));
    assert.deepEqual(list(labsDir).items.map(i => i.file), ['data/labs/a-lab/r.json']);
  });
});

for (const missing of ['commit', 'main', 'checked', 'compare']) {
  test(`CLI: flip without --${missing} refuses with status 2`, () => {
    const all = { commit: COMMIT, main: BASE, checked: '2026-11-28', compare: 'ahead' };
    const args = Object.entries(all).filter(([k]) => k !== missing).flatMap(([k, v]) => [`--${k}`, v]);
    refusesWithUsage(['flip', ...args], new RegExp(`--${missing} is required`));
  });
}

test('CLI: a named pipe called *.json, and a link to one, never hang the registry', { skip: process.platform === 'win32' }, () => {
  withFixture((root, labsDir) => {
    const dir = join(labsDir, 'a-lab');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'r.json'), JSON.stringify({ source: laneCite() }));
    execFileSync('mkfifo', [join(dir, 'pipe.json'), join(dir, 'pipe')]);
    symlinkSync('pipe', join(dir, 'alias.json'));
    const out = cliIn(labsDir, ['list', '--json'], { timeout: 15000 });
    assert.deepEqual(JSON.parse(out).items.map(i => i.file), ['data/labs/a-lab/r.json']);
  });
});

test('list(): a dangling link whose path passes through a regular file (ENOTDIR) is skipped like any dangling link', { skip: process.platform === 'win32' }, () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'a-lab'), { recursive: true });
    writeFileSync(join(labsDir, 'a-lab', 'real.json'), JSON.stringify({ source: laneCite() }));
    symlinkSync(join('real.json', 'child.json'), join(labsDir, 'a-lab', 'gone.json'));
    assert.deepEqual(list(labsDir).items.map(i => i.file), ['data/labs/a-lab/real.json']);
  });
});

test('the human line and the registry keys are exact', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    writeFileSync(join(labsDir, 'agent-space', 'outage.json'), JSON.stringify({ source: laneCite() }));
    const human = cliIn(labsDir, ['list']);
    assert.equal(human, `${COMMIT.slice(0, 12)} agent-space data/labs/agent-space/outage.json/source (cited 2026-10-28, lane lane/x)\n`);
    assert.deepEqual(Object.keys(list(labsDir)), ['format', 'version', 'items']);
  });
});

test('the could-not-check message names the unreadable record exactly', { skip: MODE_000_DOES_NOT_BLOCK }, () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    writeFileSync(join(labsDir, 'agent-space', 'outage.json'), JSON.stringify({ source: laneCite() }));
    const file = join(labsDir, 'agent-space', 'outage.json');
    chmodSync(file, 0o000);
    try {
      assert.throws(() => list(labsDir), /could not check data\/labs\/agent-space\/outage\.json:/);
    } finally {
      chmodSync(file, 0o600);
    }
  });
});

test('list(): an in-tree directory alias (no cycle) is not refused as a cycle', { skip: process.platform === 'win32' }, () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'a-lab'), { recursive: true });
    writeFileSync(join(labsDir, 'a-lab', 'r.json'), JSON.stringify({ source: laneCite() }));
    symlinkSync('a-lab', join(labsDir, 'b-alias'));
    assert.deepEqual(list(labsDir).items.map(i => i.file), ['data/labs/a-lab/r.json']);
  });
});

test('list(): a directory alias whose name sorts BEFORE its target still reports the real path only', { skip: process.platform === 'win32' }, () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'b-lab'), { recursive: true });
    writeFileSync(join(labsDir, 'b-lab', 'r.json'), JSON.stringify({ source: laneCite() }));
    symlinkSync('b-lab', join(labsDir, 'a-alias'));
    assert.deepEqual(list(labsDir).items.map(i => `${i.lab} ${i.file}`), ['b-lab data/labs/b-lab/r.json']);
  });
});

const put = (labs, rel, value) => {
  const p = join(labs, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value));
  return p;
};
const items = labs => list(labs).items.map(i => `${i.lab} ${i.file}${i.at}`);
const runCli = (args, env = {}) => spawnSync(process.execPath, ['scripts/lab-waiting.mjs', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

// Pointer keys chosen so that every requested locale collates them differently from code-unit order AND from each
// other: Danish puts 'ø' after 'z', 'aa' last and upper case first; Czech puts 'ch' after 'h'; the default (C maps
// to en-US) folds case and puts 'é' and 'ø' among the ASCII letters. Code-unit order is fixed below as a literal.
const LOCALE_KEYS = ['z', 'ø', 'Z', 'é', 'h', 'ch', 'aa', 'a', 'B'];
const CODE_UNIT_POINTERS = ['/B', '/Z', '/a', '/aa', '/ch', '/h', '/z', '/é', '/ø'];
const SORT_LOCALES = ['C', 'da_DK.UTF-8', 'cs_CZ.UTF-8'];
// Fixed source; the strings reach it through argv only.
const COLLATION_PROBE = `const s = process.argv.slice(1);
const ok = typeof Intl === 'object' && Intl.Collator.supportedLocalesOf(['da', 'cs']).length === 2;
const locale = ok ? new Intl.Collator().resolvedOptions().locale : null;
process.stdout.write(JSON.stringify({ ok, locale, collated: [...s].sort((a, b) => a.localeCompare(b)) }));`;

test('sort: list --json gives the same bytes, and pointers in one file keep code-unit order, under C, da_DK and cs_CZ', t => {
  withFixture((root, labs) => {
    for (const l of ['z-lab', 'h-lab', 'ch-lab', 'aa-lab', 'a-lab', 'B-lab']) put(labs, `${l}/r.json`, { source: laneCite() });
    put(labs, 'mixed/r.json', Object.fromEntries(LOCALE_KEYS.map(k => [k, laneCite()])));
    // First prove each requested locale really reaches the runtime's collation and orders these pointers differently
    // from code-unit order -- otherwise a localeCompare regression would pass here unnoticed.
    const probes = SORT_LOCALES.map(l => {
      const env = { ...process.env, LC_ALL: l, LANG: l };
      const r = spawnSync(process.execPath, ['-e', COLLATION_PROBE, ...CODE_UNIT_POINTERS], { encoding: 'utf8', env });
      assert.equal(r.status, 0, `${l}: ${r.stderr}`);
      return { l, env, ...JSON.parse(r.stdout) };
    });
    if (probes.some(p => !p.ok)) {
      t.skip('this Node runtime has no ICU collation data for da and cs, so no locale can be shown to collate differently');
      return;
    }
    assert.match(probes[1].locale, /^da\b/, 'da_DK must resolve to a Danish collator');
    assert.match(probes[2].locale, /^cs\b/, 'cs_CZ must resolve to a Czech collator');
    for (const p of probes) assert.notDeepEqual(p.collated, CODE_UNIT_POINTERS, `${p.l} (${p.locale}) collates exactly like code units`);
    const distinct = new Set(probes.map(p => JSON.stringify(p.collated)));
    assert.equal(distinct.size, SORT_LOCALES.length, `the requested locales do not collate differently: ${probes.map(p => `${p.l}=${p.locale}`).join(', ')}`);
    const outs = probes.map(({ l, env }) => {
      const r = spawnSync(process.execPath, ['scripts/lab-waiting.mjs', 'list', '--json'], { encoding: 'utf8', env: { ...env, LAB_WAITING_LABS_DIR: labs } });
      // Three failed runs all print '' and would compare equal: each run must succeed and hold every item first.
      assert.equal(r.status, 0, `${l}: ${r.stderr}`);
      const got = JSON.parse(r.stdout).items;
      assert.equal(got.length, 6 + LOCALE_KEYS.length, l);
      assert.deepEqual(got.filter(i => i.lab === 'mixed').map(i => i.at), CODE_UNIT_POINTERS, l);
      return r.stdout;
    });
    assert.equal(outs[1], outs[0]);
    assert.equal(outs[2], outs[0]);
  });
});

test('sort: the order across files is the sort, not the directory listing', () => {
  withFixture((root, labs) => {
    for (const p of ['d/z.json', 'c/z.json', 'b/z.json', 'a/z.json', 'd0.json', 'c-d.json', 'b0.json', 'a-b.json']) put(labs, p, { source: laneCite() });
    assert.deepEqual(list(labs).items.map(i => i.file), [
      'data/labs/a-b.json', 'data/labs/a/z.json', 'data/labs/b/z.json', 'data/labs/b0.json',
      'data/labs/c-d.json', 'data/labs/c/z.json', 'data/labs/d/z.json', 'data/labs/d0.json',
    ]);
  });
});

test('CLI: a tree that cannot be checked never prints an empty registry with status 0', () => {
  withFixture((root, labs) => {
    mkdirSync(join(labs, 'a'), { recursive: true });
    symlinkSync(join(labs, 'a', 'loop-b.json'), join(labs, 'a', 'loop-a.json'));
    symlinkSync(join(labs, 'a', 'loop-a.json'), join(labs, 'a', 'loop-b.json'));
    for (const args of [['list', '--json'], ['list']]) {
      const r = runCli(args, { LAB_WAITING_LABS_DIR: labs });
      assert.notEqual(r.status, 0, args.join(' '));
      assert.equal(r.stdout, '', args.join(' '));
    }
  });
});

test('list(): a malformed record ends nothing; every later cite is still found', () => {
  withFixture((root, labs) => {
    for (const l of ['a-lab', 'b-lab']) { put(labs, `${l}/broken.json`, '{ nope'); put(labs, `${l}/ok.json`, { source: laneCite() }); }
    assert.deepEqual(items(labs), ['a-lab data/labs/a-lab/ok.json/source', 'b-lab data/labs/b-lab/ok.json/source']);
  });
});

test('list(): a file link is reported under its own path, never under its target', () => {
  withFixture((root, labs) => {
    const real = put(labs, 'agent-space/real.json', { source: laneCite() });
    symlinkSync(real, join(labs, 'agent-space', 'alias.json'));
    assert.deepEqual(items(labs), ['agent-space data/labs/agent-space/alias.json/source', 'agent-space data/labs/agent-space/real.json/source']);
  });
});

test('list(): with the checkout reached through a link, file is still data/labs/...', () => {
  withFixture(root => {
    const realLabs = join(root, 'real', 'site', 'data', 'labs');
    const f = put(realLabs, 'agent-space/real.json', { source: laneCite() });
    symlinkSync(f, join(realLabs, 'agent-space', 'alias.json'));
    symlinkSync(join(root, 'real'), join(root, 'link'));
    assert.deepEqual(items(join(root, 'link', 'site', 'data', 'labs')), ['agent-space data/labs/agent-space/alias.json/source', 'agent-space data/labs/agent-space/real.json/source']);
  });
});

test('list(): a link into a sibling folder whose name starts with the root name is never read', () => {
  withFixture((root, labs) => {
    put(labs, 'a-lab/ok.json', { source: laneCite() });
    const evil = join(root, 'site', 'data', 'labs-evil');
    mkdirSync(evil, { recursive: true });
    writeFileSync(join(evil, 'secret.json'), JSON.stringify({ source: laneCite({ commit: 'e'.repeat(40) }) }));
    symlinkSync(join(evil, 'secret.json'), join(labs, 'a-lab', 'leak.json'));
    assert.deepEqual(items(labs), ['a-lab data/labs/a-lab/ok.json/source']);
  });
});

test('list(): an in-tree name that starts with two dots is inside the tree', () => {
  withFixture((root, labs) => {
    const odd = put(labs, '..odd.json', { source: laneCite() });
    mkdirSync(join(labs, 'a-lab'), { recursive: true });
    symlinkSync(odd, join(labs, 'a-lab', 'alias.json'));
    assert.equal(list(labs).items.length, 2);
  });
});

test('list(): site as a link to another folder named site still refuses', () => {
  withFixture(root => {
    put(join(root, 'other', 'site', 'data', 'labs'), 'attacker-lab/forged.json', { source: laneCite() });
    symlinkSync(join(root, 'other', 'site'), join(root, 'site'));
    assert.throws(() => list(join(root, 'site', 'data', 'labs')), ESCAPES_CHECKOUT);
  });
});

test('list(): a link that cannot be resolved for want of permission (EACCES) is loud', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  withFixture((root, labs) => {
    put(labs, 'a/real.json', { source: laneCite() });
    const shut = join(root, 'shut'); // outside the lab tree, so the walk itself never lists it
    mkdirSync(shut);
    writeFileSync(join(shut, 'x.json'), '{}');
    symlinkSync(join(shut, 'x.json'), join(labs, 'a', 'through-shut.json'));
    chmodSync(shut, 0o000);
    try { assert.throws(() => list(labs), e => e.code === 'EACCES'); } finally { chmodSync(shut, 0o700); }
  });
});

test('list(): an unreadable lab folder is loud, never an empty one', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  withFixture((root, labs) => {
    put(labs, 'locked/r.json', { source: laneCite() });
    chmodSync(join(labs, 'locked'), 0o000);
    try { assert.throws(() => list(labs), e => e.code === 'EACCES'); } finally { chmodSync(join(labs, 'locked'), 0o700); }
  });
});

test('laneCites: every ~ in a key is escaped, not only the first', () => {
  assert.equal(laneCites({ 'a~b~c': laneCite() })[0].at, '/a~0b~0c');
});

test('laneCites: a record that IS a laneCite is reported at pointer ""', () => {
  assert.deepEqual(laneCites(laneCite()).map(f => f.at), ['']);
});

test('list(): a nested record keeps its lab folder as lab', () => {
  withFixture((root, labs) => {
    put(labs, 'agent-space/dispatches/s.json', { source: laneCite() });
    assert.deepEqual(items(labs), ['agent-space data/labs/agent-space/dispatches/s.json/source']);
  });
});

test('CLI: the human list prints exactly one line per item of a fixture the live tree cannot hold', () => {
  withFixture((root, labs) => {
    put(labs, 'fixture-lab/r.json', {
      a: laneCite({ commit: 'c'.repeat(40), lane: 'lane/c', checkedAt: '2026-01-02' }),
      b: laneCite({ commit: 'e'.repeat(40), lane: 'lane/e', checkedAt: '2026-03-04' }),
    });
    const r = runCli(['list'], { LAB_WAITING_LABS_DIR: labs });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, `${'c'.repeat(12)} fixture-lab data/labs/fixture-lab/r.json/a (cited 2026-01-02, lane lane/c)\n${'e'.repeat(12)} fixture-lab data/labs/fixture-lab/r.json/b (cited 2026-03-04, lane lane/e)\n`);
  });
});

test('CLI: no command at all prints usage and refuses', () => {
  const r = runCli([]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: lab-waiting\.mjs/);
});

test('CLI: flip refuses a value of the wrong shape with status 2 and leaves the live record untouched', () => {
  for (const [name, bad] of [['commit', 'not-a-sha'], ['main', 'also-not'], ['checked', 'tomorrow']]) {
    const all = { commit: COMMIT, main: BASE, checked: '2026-11-28', compare: 'ahead', [name]: bad };
    refusesWithUsage(['flip', ...Object.entries(all).flatMap(([k, v]) => [`--${k}`, v])], new RegExp(`--${name} has the wrong shape`));
  }
});

test('CLI: flip refuses a --checked that has the date shape but is no real date, with status 2', () => {
  for (const bad of ['2026-02-30', '2026-13-45', '2026-00-10']) {
    refusesWithUsage(['flip', '--commit', COMMIT, '--main', BASE, '--checked', bad, '--compare', 'ahead'], /--checked is not a real date/);
  }
});

test('list(): a record that is itself a laneCite is reported at the root pointer ""', () => {
  withFixture((root, labs) => {
    put(labs, 'a-lab/whole.json', laneCite());
    assert.deepEqual(list(labs).items.map(i => [i.file, i.at]), [['data/labs/a-lab/whole.json', '']]);
  });
});

test('list(): two directory aliases of one folder: one record, reported once, by its real path', { skip: process.platform === 'win32' }, () => {
  withFixture((root, labs) => {
    put(labs, 'real-lab/r.json', { source: laneCite() });
    mkdirSync(join(labs, 'x'), { recursive: true });
    symlinkSync(join(labs, 'real-lab'), join(labs, 'x', 'alias-1'));
    symlinkSync(join(labs, 'real-lab'), join(labs, 'x', 'alias-2'));
    assert.deepEqual(items(labs), ['real-lab data/labs/real-lab/r.json/source']);
  });
});
