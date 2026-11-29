import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { laneCites, list } from './lab-waiting.mjs';

const COMMIT = 'd02ee74b96a997095950185a20afa05a908a2ff0';
const BASE = 'aa35e6dbf07d5e61d5d836389daa214bd9c5e49a';
const laneCite = (over = {}) => ({ onMain: false, commit: COMMIT, lane: 'lane/x', baseMain: BASE, checkedAt: '2026-10-28', ...over });

test('laneCites finds a laneCite at the root and reports its pointer', () => {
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
  const root = mkdtempSync(join(tmpdir(), 'lab-waiting-'));
  try {
    return fn(root, join(root, 'site', 'data', 'labs'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// bytes + mtime + ctime + inode. mtime alone is not enough: it can be put back deliberately (utimesSync, or a
// `touch -r` of a saved reference) after a write-then-restore, which is exactly the "write, then make it look
// untouched" shape a reviewer asked this to catch. ctime (the inode's own change time) moves on a metadata or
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
  assert.equal(after.mtimeNs, before.mtimeNs, `${label}: mtime changed -- a write happened even though the bytes ended up the same (a write-then-restore is exactly what a bytes-only comparison cannot catch)`);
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

test('list() fails loudly on a record it cannot read, never as "nothing is waiting for main"', () => {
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

test('list() still follows a symlink whose target stays inside the lab tree', () => {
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

test('list() still follows an in-tree symlink even when the lab root itself is reached through a symlink (the root is realpath\'d once, not compared as literally passed)', () => {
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

test('list() fails loudly on a symlink loop, never as "nothing to walk" -- only a dangling target (ENOENT) is swallowed', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    const a = join(labsDir, 'agent-space', 'loop-a.json');
    const b = join(labsDir, 'agent-space', 'loop-b.json');
    symlinkSync(b, a);
    symlinkSync(a, b);
    assert.throws(() => list(labsDir), e => e.code === 'ELOOP', 'a symlink loop must propagate (ELOOP), not be swallowed like a dangling target');
  });
});

test('list() reports one row per cite and sorts by file then pointer', () => {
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

// A specific item's exact shape is asserted only against a fixture (above); the live registry can change the day
// the lane actually flips, and this test must not break the day it does. It only checks the shared contract every
// item must meet, over whatever the real tree holds right now.
test('list() against this repository\'s own committed records: every item meets the shared contract, whatever it holds today', () => {
  const registry = list();
  assert.equal(registry.format, 'odin-lab-waiting');
  assert.equal(registry.version, 1);
  // The same contract odin-labs' lane_watch.py enforces (ITEM_KEYS, HEX40, DAY), mirrored here so this registry can
  // never commit an item the daily check would refuse.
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
// codes exactly as a real invocation would). The three `list` tests and the second `flip` test (against a
// disposable fixture) set LAB_WAITING_LABS_DIR so they never touch this repository's own live, mutable records --
// a test tied to "today's" live cite would break the day the lane actually flips. The first `flip` test is the
// deliberate exception: it runs against the live record with the default root, exactly to prove the default path
// is safe too. The missing-argument and unknown-command tests read no record at all, fixture or live.
test('CLI: list --json prints the odin-lab-waiting registry, against a fixture', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    writeFileSync(join(labsDir, 'agent-space', 'outage.json'), JSON.stringify({ source: laneCite() }));
    const out = execFileSync('node', ['scripts/lab-waiting.mjs', 'list', '--json'], { encoding: 'utf8', env: { ...process.env, LAB_WAITING_LABS_DIR: labsDir } });
    const registry = JSON.parse(out);
    assert.equal(registry.format, 'odin-lab-waiting');
    assert.ok(registry.items.some(i => i.file === 'data/labs/agent-space/outage.json' && i.commit === COMMIT));
  });
});

test('CLI: list without --json prints a human line per item, against a fixture', () => {
  withFixture((root, labsDir) => {
    mkdirSync(join(labsDir, 'agent-space'), { recursive: true });
    writeFileSync(join(labsDir, 'agent-space', 'outage.json'), JSON.stringify({ source: laneCite() }));
    const out = execFileSync('node', ['scripts/lab-waiting.mjs', 'list'], { encoding: 'utf8', env: { ...process.env, LAB_WAITING_LABS_DIR: labsDir } });
    assert.match(out, new RegExp(`${COMMIT.slice(0, 12)} agent-space data/labs/agent-space/outage\\.json/source`));
  });
});

test('CLI: list says nothing is waiting when the fixture has no cite', () => {
  withFixture((root, labsDir) => {
    mkdirSync(labsDir, { recursive: true });
    const out = execFileSync('node', ['scripts/lab-waiting.mjs', 'list'], { encoding: 'utf8', env: { ...process.env, LAB_WAITING_LABS_DIR: labsDir } });
    assert.match(out, /nothing is waiting for main/);
  });
});

// Both flip tests below run flip() TWICE: once plain (a real write, if the code ever made one, would land and the
// fingerprint below would see it) and once under Node's own permission model with only --allow-fs-read granted.
// Under the flag, an ordinary node:fs write or a spawned child process fails outright with ERR_ACCESS_DENIED --
// a seat belt for those two paths, not a proof: Node's own docs name node:sqlite and an already-open file
// descriptor as ways around it (nothing here exercises either), and a write the code itself swallows (its own
// try/catch, or one made before it prints the refusal) would still exit however the code says to, flag or no
// flag. assertUntouched() (bytes/mtime/ctime/inode) is the independent, code-behavior-agnostic signal underneath
// both runs; the fixture test also snapshots each record-holding folder's own entries + ctime, so a write that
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
  return execFileSync('node', [...nodeArgs, 'scripts/lab-waiting.mjs', 'flip', ...args], { stdio: 'pipe', env });
}

test('CLI: flip refuses (not yet built) and leaves site/data/labs/agent-space/outage.json, the record holding today\'s one live cite, untouched -- bytes, mtime, ctime AND inode, not bytes alone -- with every argument present, run both plain and under the permission flag', () => {
  const RECORD = 'site/data/labs/agent-space/outage.json';
  const ARGS = ['--commit', COMMIT, '--main', '1'.repeat(40), '--checked', '2026-11-28', '--compare', 'diverged'];

  let before = fingerprint(RECORD);
  try {
    assert.throws(() => runFlip(false, ARGS), refusedCleanly);
  } finally {
    assertUntouched(RECORD, before, 'the live record, plain run');
  }

  before = fingerprint(RECORD);
  try {
    assert.throws(() => runFlip(true, ARGS), refusedCleanly);
  } finally {
    assertUntouched(RECORD, before, 'the live record, under the permission flag');
  }
});

test('CLI: flip, pointed at a disposable fixture via LAB_WAITING_LABS_DIR, refuses and leaves EVERY record in that fixture untouched -- bytes, mtime, ctime AND inode, not just this repository\'s own one real cite -- run both plain and under the permission flag', () => {
  withFixture((root, labsDir) => {
    const agentSpace = join(labsDir, 'agent-space');
    const rogue = join(labsDir, 'rogue');
    mkdirSync(agentSpace, { recursive: true });
    mkdirSync(rogue, { recursive: true });
    const citeFile = join(agentSpace, 'outage.json');
    const otherFile = join(rogue, 'record.json');
    // The fixture's cite names the exact --commit value flip is asked to flip, so a refusal that touched anything
    // would be touching precisely the record this call targets, not some unrelated file.
    writeFileSync(citeFile, JSON.stringify({ source: laneCite({ commit: COMMIT }) }));
    writeFileSync(otherFile, JSON.stringify({ runs: [{ onMain: true, commit: BASE }] }));
    const env = { ...process.env, LAB_WAITING_LABS_DIR: labsDir };
    const ARGS = ['--commit', COMMIT, '--main', '1'.repeat(40), '--checked', '2026-11-28', '--compare', 'diverged'];
    const dirs = [labsDir, agentSpace, rogue];
    const snapshotDirs = () => Object.fromEntries(dirs.map(d => [d, snapshotDir(d)]));

    let before = { cite: fingerprint(citeFile), other: fingerprint(otherFile), dirs: snapshotDirs() };
    assert.throws(() => runFlip(false, ARGS, env), refusedCleanly);
    assertUntouched(citeFile, before.cite, 'the record holding the exact --commit value, plain run');
    assertUntouched(otherFile, before.other, 'every other record in the fixture, plain run');
    assertDirsUntouched(dirs, before.dirs, 'plain run');

    before = { cite: fingerprint(citeFile), other: fingerprint(otherFile), dirs: snapshotDirs() };
    assert.throws(() => runFlip(true, ARGS, env), refusedCleanly);
    assertUntouched(citeFile, before.cite, 'the record holding the exact --commit value, under the permission flag');
    assertUntouched(otherFile, before.other, 'every other record in the fixture, under the permission flag');
    assertDirsUntouched(dirs, before.dirs, 'under the permission flag');
  });
});

test('CLI: flip with a missing argument refuses before trying anything', () => {
  assert.throws(
    () => execFileSync('node', ['scripts/lab-waiting.mjs', 'flip', '--commit', COMMIT], { stdio: 'pipe' }),
    e => e.status === 2 && /--main is required/.test(e.stderr.toString()),
  );
});

test('CLI: an unknown command prints usage and refuses', () => {
  assert.throws(() => execFileSync('node', ['scripts/lab-waiting.mjs', 'nonsense'], { stdio: 'pipe' }), e => e.status === 2 && /usage: lab-waiting\.mjs/.test(e.stderr.toString()));
});
