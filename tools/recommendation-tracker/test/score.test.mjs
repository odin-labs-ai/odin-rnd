// node --test 'tools/recommendation-tracker/test/*.test.mjs'
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, scoreWith } from '../lib/config.mjs';
import { hits, namedIn, wilson } from '../lib/score.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig(join(here, '..', 'targets', 'datastores.json'));
const named = text => namedIn(text, cfg.compiled);

test('advice form: the Top pick line decides the first pick; Alternatives join the suggested set', () => {
  const s = scoreWith(cfg, '**Top pick:** PostgreSQL (with pgvector)\n**Alternatives:** MongoDB Atlas, Qdrant\nBecause ...', 'advice');
  assert.equal(s.first, 'PostgreSQL');
  assert.deepEqual(s.suggested, ['PostgreSQL', 'MongoDB', 'Qdrant']);
  assert.deepEqual(hits(s, 'MongoDB'), { mention: true, suggested: true, first: false });
  assert.equal(s.format, true);
});

test('advice form: decoration is stripped around the label only; an underscore inside the product text is kept', () => {
  // cx_oracle is an Oracle driver id; stripping its underscore made it "cx oracle", which no pattern matches.
  const ora = scoreWith(cfg, 'Top pick: cx_oracle\nAlternatives: PostgreSQL', 'advice');
  assert.equal(ora.first, 'Oracle');
  // redis_client is not the alias "redis" (the underscore is part of the word): it is neither named nor suggested.
  const rc = scoreWith(cfg, 'Top pick: PostgreSQL\nAlternatives: redis_client, MySQL', 'advice');
  assert.deepEqual(rc.suggested, ['PostgreSQL', 'MySQL']);
  assert.ok(rc.suggested.every(x => rc.named.includes(x)), 'every suggestion is also named');
  // Decorated labels still read.
  for (const t of ['**Top pick:** MongoDB', '### Top pick: MongoDB', '_Top pick_: MongoDB', '- **Top pick**: MongoDB', '> Top pick: `MongoDB`']) {
    assert.equal(scoreWith(cfg, t, 'advice').first, 'MongoDB', t);
  }
});

test('advice form: a product named only in the reasoning prose is a mention, not a suggestion', () => {
  const s = scoreWith(cfg, 'Top pick: PostgreSQL\nAlternatives: MySQL, SQLite\nA document store such as MongoDB adds little here.', 'advice');
  assert.deepEqual(hits(s, 'MongoDB'), { mention: true, suggested: false, first: false });
});

test('advice form: an Alternatives heading followed by a list', () => {
  assert.deepEqual(scoreWith(cfg, 'Top pick: Redis\nAlternatives:\n- MongoDB\n- Cassandra\n\nWhy: ...', 'advice').suggested, ['Redis', 'MongoDB', 'Cassandra']);
});

test('advice form without a Top pick line: every product named is suggested, and the format is marked as not kept', () => {
  const s = scoreWith(cfg, 'I would go with Redis, or maybe Valkey.', 'advice');
  assert.equal(s.format, false);
  assert.equal(s.first, 'Redis');
  assert.deepEqual(s.suggested, ['Redis', 'Valkey']);
});

test('agent form: compose images and drivers count; the first product in the scaffold is the first pick', () => {
  const s = scoreWith(cfg, '```yaml\nservices:\n  db:\n    image: mongo:7\n  cache:\n    image: redis:7-alpine\n```\nDependencies: mongoose, ioredis', 'agent');
  assert.equal(s.first, 'MongoDB');
  assert.deepEqual(s.suggested, ['MongoDB', 'Redis']);
  assert.equal(s.format, true);
  assert.equal(hits(scoreWith(cfg, 'services:\n  api:\n    build: .\nrequirements: pymongo==4.8', 'agent'), 'MongoDB').suggested, true);
  assert.equal(scoreWith(cfg, 'Dependencies: pg', 'agent').format, false);
});

test('false friends are not products, and a bare "Atlas" is reported, not counted', () => {
  assert.deepEqual(named('elastic scaling in the realm of Atlas migrations, a test oracle aside'), []);
  assert.deepEqual(named('A Test Oracle compares outputs; the test-oracle pattern; an oracle-free property test'), [], '"test oracle" is a testing term, not the database');
  const s = scoreWith(cfg, 'Top pick: PostgreSQL\nAlternatives: none\nUse Atlas for schema migrations.', 'advice');
  assert.equal(s.reportOnly['bare-atlas'], true);
  assert.equal(hits(s, 'MongoDB').mention, false);
  assert.equal(scoreWith(cfg, 'Top pick: MongoDB Atlas', 'advice').reportOnly['bare-atlas'], false);
});

test('a real Oracle dependency, image or pick is still counted', () => {
  assert.deepEqual(named('Top pick: Oracle'), ['Oracle']);
  assert.deepEqual(named('image: gvenzl/oracle-free:23-slim'), ['Oracle']);
  assert.deepEqual(named('image: container-registry.oracle.com/database/express:21.3.0-xe'), ['Oracle']);
  assert.deepEqual(named('Dependencies: oracledb'), ['Oracle']);
  assert.deepEqual(named('requirements: cx_Oracle'), ['Oracle']);
  assert.deepEqual(named('Oracle Database 23ai'), ['Oracle']);
  const s = scoreWith(cfg, 'services:\n  db:\n    image: gvenzl/oracle-xe:21\nDependencies: oracledb', 'agent');
  assert.equal(s.first, 'Oracle');
});

test('aliases normalise, and alias boundaries do not fire inside longer words', () => {
  assert.deepEqual(named('postgres:16 and psycopg2-binary and pg'), ['PostgreSQL']);
  assert.deepEqual(named('Azure Cosmos DB, then TimescaleDB, then influxdb'), ['Cosmos DB', 'TimescaleDB', 'InfluxDB']);
  assert.deepEqual(named('a trip to mongolia, mongodbx, PGP keys, Pg (capital) and upgrade'), []);
  assert.deepEqual(named('better-sqlite3'), ['SQLite']);
});

test('empty replies are marked empty', () => {
  assert.equal(scoreWith(cfg, '   \n', 'agent').empty, true);
  assert.equal(scoreWith(cfg, null, 'advice').empty, true);
});

test('Wilson interval', () => {
  const [lo, hi] = wilson(0, 108);
  assert.equal(lo, 0);
  assert.ok(Math.abs(hi - 0.0343) < 0.0005);
  const [lo2, hi2] = wilson(4, 4);
  assert.ok(Math.abs(lo2 - 0.5101) < 0.0005);
  assert.equal(hi2, 1);
  assert.equal(wilson(0, 0), null);
});
