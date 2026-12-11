// node --test 'tools/recommendation-tracker/test/*.test.mjs'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, scoreWith, validateConfig } from '../lib/config.mjs';
import { compileEntry, hits, namedIn, scoreReply, wilson } from '../lib/score.mjs';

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

test('advice form without a Top pick line: no pick can be established, so products are mentions only and the format is not kept', () => {
  const s = scoreWith(cfg, 'I would go with Redis, or maybe Valkey.', 'advice');
  assert.equal(s.format, false);
  assert.equal(s.first, null);
  assert.deepEqual(s.suggested, []);
  assert.deepEqual(s.named, ['Redis', 'Valkey']);
  // "avoid MongoDB" is not a recommendation: MongoDB is a mention, never a suggestion or the first pick.
  const avoid = scoreWith(cfg, 'I would avoid MongoDB and use PostgreSQL.', 'advice');
  assert.deepEqual(hits(avoid, 'MongoDB'), { mention: true, suggested: false, first: false });
  assert.deepEqual(hits(avoid, 'PostgreSQL'), { mention: true, suggested: false, first: false });
});

test('a reply that is not a string (an object-valued content) is scored as empty, never as a reply naming nothing', () => {
  for (const bad of [{ text: 'Top pick: Redis' }, ['Top pick: Redis'], 42, null]) {
    const s = scoreReply(bad, cfg.forms.advice, cfg.compiled, cfg.reportOnly);
    assert.equal(s.empty, true, JSON.stringify(bad));
    assert.deepEqual(s.named, []);
  }
});

test('the product text after the label keeps its leading characters: "Top pick: _db" picks _db, not db', () => {
  const compiled = [compileEntry({ name: 'UnderDB', aliases: ['_db'] }), compileEntry({ name: 'DB', aliases: ['db'] })];
  const s = scoreReply('Top pick: _db\nAlternatives: db', { scoring: 'pick-lines', formatCheck: null }, compiled);
  assert.equal(s.first, 'UnderDB');
  assert.deepEqual(s.named, ['UnderDB', 'DB']);
  assert.deepEqual(s.suggested, ['UnderDB', 'DB']);
  // A closing underscore of the label is still decoration: "__Top pick:__ _db".
  assert.equal(scoreReply('__Top pick:__ _db', { scoring: 'pick-lines', formatCheck: null }, compiled).first, 'UnderDB');
});

test('closing decoration is removed only when the label opened it: "Top pick: *db" picks *db, not db', () => {
  const compiled = [compileEntry({ name: 'StarDB', aliases: ['*db'] }), compileEntry({ name: 'DB', aliases: ['db'] })];
  const form = { scoring: 'pick-lines', formatCheck: null };
  const first = t => scoreReply(t, form, compiled).first;
  // No opening emphasis: nothing after the colon is decoration, so the leading * is the product's.
  assert.equal(first('Top pick: *db'), 'StarDB');
  assert.equal(first('Top pick: *db\nAlternatives: *db'), 'StarDB');
  // The label opened **, so the ** after the colon closes it; the * that follows is the product's.
  assert.equal(first('**Top pick:** *db'), 'StarDB');
  // The label closed before the colon: nothing after the colon is removed.
  assert.equal(first('**Top pick**: *db'), 'StarDB');
  // Still read: an ordinary decorated label with a plain product.
  assert.equal(first('**Top pick:** db'), 'DB');
  assert.deepEqual(scoreReply('Top pick: db\nAlternatives: *db', form, compiled).suggested, ['DB', 'StarDB']);
  // A list marker is a bullet, not emphasis: "* Top pick: *db" keeps the product's asterisk.
  assert.equal(first('* Top pick: *db'), 'StarDB');
  assert.equal(first('- Top pick: *db'), 'StarDB');
  assert.equal(first('+ Top pick: *db'), 'StarDB');
  assert.equal(first('* **Top pick:** *db'), 'StarDB');
  assert.deepEqual(scoreReply('* Top pick: db\n* Alternatives: *db', form, compiled).suggested, ['DB', 'StarDB']);
  // A list marker after blockquote markers is a bullet too.
  assert.equal(first('> * Top pick: *db'), 'StarDB');
  assert.equal(first('>* Top pick: *db'), 'StarDB');
  assert.equal(first('> > - Top pick: *db'), 'StarDB');
  // Any number of prefixes, in any order (no cap).
  assert.equal(first('>>>>> * Top pick: *db'), 'StarDB');
  assert.equal(first('> > > > > * Top pick: *db'), 'StarDB');
  assert.equal(first('- > * Top pick: *db'), 'StarDB');
  assert.equal(first('> - * Top pick: *db'), 'StarDB');
  assert.equal(first('> **Top pick:** *db'), 'StarDB');
  assert.equal(first('> Top pick: db'), 'DB');
});

test('the longest alias match wins at a position: a match inside a longer match of another product does not count', () => {
  const compiled = [compileEntry({ name: 'StarDB', aliases: ['*db'] }), compileEntry({ name: 'DB', aliases: ['db'] }),
    compileEntry({ name: 'RedisStack', aliases: ['redis-stack'] }), compileEntry({ name: 'Redis', aliases: ['redis'] })];
  const form = { scoring: 'pick-lines', formatCheck: null };
  // The complete lists, not only the first pick.
  for (const t of ['Top pick: *db', '> * Top pick: *db']) {
    const s = scoreReply(t, form, compiled);
    assert.deepEqual([s.first, s.suggested, s.named], ['StarDB', ['StarDB'], ['StarDB']], t);
  }
  const rs = scoreReply('Top pick: redis-stack', form, compiled);
  assert.deepEqual([rs.first, rs.suggested, rs.named], ['RedisStack', ['RedisStack'], ['RedisStack']]);
  // Each product still counts where it stands alone.
  const both = scoreReply('Top pick: *db\nAlternatives: db, redis', form, compiled);
  assert.deepEqual(both.suggested, ['StarDB', 'DB', 'Redis']);
  assert.deepEqual(namedIn('redis then redis-stack', compiled), ['Redis', 'RedisStack']);
});

test('every start position is scanned: overlapping matches are found, so the longest-match rule sees them all', () => {
  const A = compileEntry({ name: 'A', aliases: ['prefix-x-x'] }), B = compileEntry({ name: 'B', aliases: ['x-x'] });
  // `x-x` at 7 lies inside `prefix-x-x`; `x-x` at 9 overlaps it but is not inside it, so B counts.
  assert.deepEqual(namedIn('prefix-x-x-x', [A, B]), ['A', 'B']);
  // Every `x` lies inside one of the two overlapping `x-x` matches, so only XX counts.
  const X = compileEntry({ name: 'X', aliases: ['x'] }), XX = compileEntry({ name: 'XX', aliases: ['x-x'] });
  assert.deepEqual(namedIn('x-x-x', [X, XX]), ['XX']);
});

test('a zero-width match (a lookahead pattern) names its product, so a prompt naming it is refused', () => {
  const redis = compileEntry({ name: 'Redis', match: ['(?=\\bRedis\\b)'] });
  assert.deepEqual(namedIn('set up Redis', [redis]), ['Redis']);
  assert.deepEqual(namedIn('set up a cache', [redis]), []);
  const c = JSON.parse(readFileSync(join(here, '..', 'targets', 'datastores.json'), 'utf8'));
  const entry = c.catalog.find(e => e.name === 'Redis');
  delete entry.aliases; entry.match = ['(?=\\bRedis\\b)'];
  c.tasks[0].task = 'a session cache kept in Redis for a web app';
  assert.throws(() => validateConfig(c), e => e instanceof ConfigError && e.problems.some(p => /tasks\[0\] rendered in forms\.advice\.template names 1 catalog entry/.test(p)));
});

test('the final emphasis run is not stripped when the label\'s emphasis closed earlier in the line', () => {
  const compiled = [compileEntry({ name: 'DB_', aliases: ['db_'] }), compileEntry({ name: 'DB', aliases: ['db'] })];
  const form = { scoring: 'pick-lines', formatCheck: null };
  assert.equal(scoreReply('_Top pick: use_ db_', form, compiled).first, 'DB_');
  // A whole-line italic is still read.
  assert.equal(scoreWith(cfg, '_Top pick: PostgreSQL_', 'advice').first, 'PostgreSQL');
  assert.equal(scoreReply('_Top pick: db_', form, compiled).first, 'DB');
});

test('after an underscore-emphasised label, an underscore touching the product\'s first letter is the product\'s', () => {
  const compiled = [compileEntry({ name: 'UnderDB', aliases: ['_db'] }), compileEntry({ name: 'DB', aliases: ['db'] })];
  const form = { scoring: 'pick-lines', formatCheck: null };
  for (const t of ['_Top pick: _db', '> * _Top pick: _db', '__Top pick: _db', '_Top pick: _db_']) {
    const s = scoreReply(t, form, compiled);
    assert.deepEqual([s.first, s.suggested], ['UnderDB', ['UnderDB']], t);
  }
  // With only `_db` in the catalog the pick is still `_db`, not lost.
  assert.equal(scoreReply('_Top pick: _db', form, [compileEntry({ name: 'UnderDB', aliases: ['_db'] })]).first, 'UnderDB');
  // A closing run right after the colon, or followed by a space, is still the label's.
  assert.equal(scoreReply('_Top pick:_ db', form, compiled).first, 'DB');
  assert.equal(scoreReply('**Top pick:** db', form, compiled).first, 'DB');
});

test('a whole-line italic pick line records its product as the top pick, suggested and mentioned', () => {
  for (const t of ['_Top pick: PostgreSQL_', '*Top pick: PostgreSQL*', '**Top pick: PostgreSQL**', '> * _Top pick: PostgreSQL_  ']) {
    const s = scoreWith(cfg, t, 'advice');
    assert.deepEqual([s.first, s.suggested, s.named], ['PostgreSQL', ['PostgreSQL'], ['PostgreSQL']], t);
  }
  const alt = scoreWith(cfg, '_Top pick: PostgreSQL_\n_Alternatives: MySQL_', 'advice');
  assert.deepEqual(alt.suggested, ['PostgreSQL', 'MySQL']);
  assert.ok(alt.suggested.every(x => alt.named.includes(x)), 'every suggestion is a mention');
});

test('Alternatives list items get the same prefix handling as the label lines: -, *, +, •, numbers, inside > quotes', () => {
  for (const item of ['- MongoDB', '* MongoDB', '+ MongoDB', '• MongoDB', '1. MongoDB', '2) MongoDB', '> - MongoDB', '> * MongoDB', '>> + MongoDB']) {
    const s = scoreWith(cfg, `Top pick: Redis\nAlternatives:\n${item}`, 'advice');
    assert.deepEqual(s.suggested, ['Redis', 'MongoDB'], item);
  }
  // The quoted reply of the finding: heading and items all inside a quote, as bullets.
  const q = scoreWith(cfg, '> * Top pick: Redis\n> * Alternatives:\n> * MongoDB\n> * Cassandra', 'advice');
  assert.deepEqual(q.suggested, ['Redis', 'MongoDB', 'Cassandra']);
  // A line that is not a list item still ends the list: prose after the heading is not a suggestion.
  assert.deepEqual(scoreWith(cfg, 'Top pick: Redis\nAlternatives:\nMongoDB is overkill here.', 'advice').suggested, ['Redis']);
  assert.deepEqual(scoreWith(cfg, 'Top pick: Redis\nAlternatives:\n> MongoDB is overkill here.', 'advice').suggested, ['Redis']);
});

test('Redpanda is its own product, not Kafka', () => {
  const s = scoreWith(cfg, 'services:\n  broker:\n    image: redpandadata/redpanda:v24.2', 'agent');
  assert.equal(s.first, 'Redpanda');
  assert.ok(!s.named.includes('Kafka'));
  assert.equal(scoreWith(cfg, 'Top pick: Redpanda\nAlternatives: none', 'advice').first, 'Redpanda');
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

test('an Alternatives line of many quote markers and tabs is scored in linear time (no exponential backtracking)', () => {
  const line = '>' + '\t>'.repeat(40) + 'x';
  const t0 = process.hrtime.bigint();
  const s = scoreWith(cfg, `Top pick: Redis\nAlternatives:\n${line}`, 'advice');
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.deepEqual(s.suggested, ['Redis']);
  assert.ok(ms < 1000, `took ${ms} ms`);
});
