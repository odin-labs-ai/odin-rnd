// Text rendering of a probe report: one line per cell, the across-build spread first.
import { forcedWithoutHnsw } from './metrics.mjs';
const f3 = (x) => (x === null || x === undefined ? 'n/a' : x.toFixed(3));
const ms = (x) => (x === null || x === undefined ? 'n/a' : x < 10 ? x.toFixed(1) : Math.round(x).toString());

export function renderText(r) {
  const c = r.config;
  const out = [
    `pgvector-filter-recall: PostgreSQL ${r.server ?? '?'}, pgvector ${r.pgvector ?? '?'}, ${r.schemaCreated ? `scratch schema ${r.scratchSchema}` : r.schemaCreated === null ? `attempted scratch schema ${r.scratchSchema} (CREATE SCHEMA outcome unknown)` : `schema ${r.scratchSchema} (not created by this run)`}`,
    `  ${c.rows} synthetic rows, dims ${c.dims}, k ${c.k}, ${c.nq} queries per shape, ${c.builds} HNSW build(s) m=${c.m} ef_construction=${c.efConstruction}`,
    `  ${r.label}`,
  ];
  if (r.builds.length) out.push(`  build times: ${r.builds.map((b) => `${b.buildMs} ms`).join(', ')}`);
  out.push('', '  arm        iterative      ef    shape            rows  recall min/med/max      under-fill max  empty  outside-b1-CI  p50 ms');
  for (const row of r.rows) {
    const s = row.spread; const b1 = row.perBuild[0];
    out.push('  ' + [
      row.arm.padEnd(10), String(row.iterative_scan ?? '-').padEnd(14), String(row.ef_search ?? '-').padStart(4), ' ' + row.shape.padEnd(15),
      String(row.rowsInFilter).padStart(6),
      `  ${f3(s.recall.min)}/${f3(s.recall.median)}/${f3(s.recall.max)}`.padEnd(24),
      `${s.underFill.max}/${b1.queries}`.padStart(14),
      String(Math.max(...row.perBuild.map((p) => p.emptyResults))).padStart(6),
      String(s.outsideFirstBuildCI).padStart(14),
      ms(s.p50Ms).padStart(7),
    ].join(' ') + (forcedWithoutHnsw(row) ? `  no-hnsw-plan (HNSW in ${Math.min(...row.perBuild.map((p) => p.hnswPlans))}/${b1.queries})` : ''));
  }
  out.push('', '  recall min/med/max = across builds; under-fill = queries that returned fewer rows than the exact scan;');
  out.push('  outside-b1-CI = later builds whose recall falls outside build 1\'s 95% Wilson interval (one build is not the answer).');
  out.push('  no-hnsw-plan = a forced cell where some query\'s plan did not use the build\'s HNSW index: its recall is not HNSW evidence.');
  if (r.gateFailures?.length) {
    out.push('', `  GATE: ${r.gateFailures.length} failing cell(s):`);
    for (const g of r.gateFailures.slice(0, 20)) out.push(`    ${g.arm} ${g.iterative_scan} ef${g.ef_search} ${g.shape}: ${g.why}`);
  }
  if (r.error) out.push('', `  ERROR: ${r.error}`);
  if (r.schemaCreated) out.push('', `  scratch schema ${r.scratchSchema} was created by this run and is left in place: remove it when done (README §Cleanup).`);
  else if (r.schemaCreated === null) out.push('', `  attempted scratch schema ${r.scratchSchema}: this run's CREATE SCHEMA ended without a confirmed result (the connection failed or the server ended the session), so whether this run created it is unknown. The name is given for inspection only: a schema of that name existing does not show that this run created it (another session may own it). Remove nothing unless ownership is confirmed independently first (README §Cleanup).`);
  else out.push('', `  this run created no scratch schema; schema ${r.scratchSchema} is not the probe's to remove.`);
  return out.join('\n');
}
