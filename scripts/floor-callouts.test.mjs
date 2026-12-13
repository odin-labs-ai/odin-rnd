// The factory floor's callouts (scripts/floor.mjs): every station of the contract has its own coordinates, and a station
// without them stops the build with its id named, even when the id is a name Object.prototype carries (review be20adea
// item 15). The second test drives the real factoryFloor() from a disposable copy whose station contract adds one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { calloutFor, factoryFloor } from './floor.mjs';
import { stations } from './station-contract.mjs';

test('every contract station has its own callout, and an id only Object.prototype answers to has none', () => {
  for (const station of stations) assert.equal(calloutFor(station.id).length, 2, station.id);
  for (const id of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf', 'missing'])
    assert.throws(() => calloutFor(id), new RegExp(`^Error: floor\\.mjs: no callout coordinates for station ${id}$`), id);
  assert.match(factoryFloor(), /data-floor-pick="floor"/);
});

test('factoryFloor() itself stops with the station named when the contract gains an inherited-name station', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rnd-floor-'));
  try {
    copyFileSync('scripts/floor.mjs', join(dir, 'floor.mjs'));
    for (const id of ['constructor', 'toString']) {
      // The real contract plus one station with an inherited name (its id is a JSON literal, never interpolated code).
      writeFileSync(join(dir, 'station-contract.mjs'), `import { stations as real } from ${JSON.stringify(pathToFileURL(resolve('scripts/station-contract.mjs')).href)};\n`
        + `export const stations = [...real, ${JSON.stringify({ id, number: '08', label: 'New', href: 'x/' })}];\n`);
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', 'const { factoryFloor } = await import(process.argv[1]); factoryFloor();', pathToFileURL(join(dir, 'floor.mjs')).href], { encoding: 'utf8' });
      assert.notEqual(r.status, 0, `${id}: the build stops`);
      assert.match(r.stderr, new RegExp(`Error: floor\\.mjs: no callout coordinates for station ${id}`), `${id}: named, not a destructuring TypeError: ${r.stderr}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
