// The home hero's measured numbers (scripts/build.mjs): the Blueprint Conformance Engine's clean and drift scores and
// the defects Test Witness caught, each beside its recorded date. Upstream validation (validateProvenance,
// validateRecords) runs first; this pass still checks every field it writes, at the place it writes it, so a record
// that lost a field stops the build instead of printing "undefined" on the home page (review be20adea item 13). Each
// marker must be on the page exactly once, so a missing or doubled marker cannot leave a number out or in twice.
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const recordedDate = iso => `<time datetime="${escape(iso)}">${escape(iso.slice(0, 10))}</time>`;
const isScore = v => Number.isInteger(v) && v >= 0 && v <= 100;
const isDate = v => typeof v === 'string' && ISO.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 19) === v.slice(0, 19);

/** Why the hero's numbers cannot be written from these records (empty when they can). */
export function homeScoreProblems(report, witnessReports) {
  const problems = [];
  const blueprint = Array.isArray(report?.runs) ? report.runs.find(run => run?.id === 'module-layering') : undefined;
  if (!blueprint) problems.push('experiments: no module-layering run');
  else for (const key of ['cleanScore', 'driftScore']) if (!isScore(blueprint[key])) problems.push(`module-layering ${key} is ${JSON.stringify(blueprint[key])}, not a whole score from 0 to 100`);
  if (!isDate(report?.completedAt)) problems.push(`experiments completedAt is ${JSON.stringify(report?.completedAt)}, not an ISO date and time`);
  const witness = Array.isArray(witnessReports) ? witnessReports.find(run => run?.project === 'test-witness') : undefined;
  const detected = Array.isArray(witness?.metrics) ? witness.metrics.find(metric => metric?.id === 'defects-detected') : undefined;
  if (!witness) problems.push('witnesses: no test-witness report');
  else {
    if (!detected) problems.push('test-witness: no defects-detected metric');
    else {
      const { numerator, denominator } = detected;
      if (!Number.isInteger(denominator) || denominator < 1) problems.push(`test-witness defects-detected denominator is ${JSON.stringify(denominator)}, not a whole number above zero`);
      if (!Number.isInteger(numerator) || numerator < 0 || !(numerator <= denominator)) problems.push(`test-witness defects-detected numerator is ${JSON.stringify(numerator)}, not a whole number from zero to the denominator`);
    }
    if (!isDate(witness.completedAt)) problems.push(`test-witness completedAt is ${JSON.stringify(witness.completedAt)}, not an ISO date and time`);
  }
  return problems;
}

/** The home page with its four hero markers filled from the records; throws, every reason listed, when it cannot be. */
export function fillHomeScores(html, report, witnessReports) {
  const problems = homeScoreProblems(report, witnessReports);
  for (const marker of ['<!--BLUEPRINT_SCORES-->', '<!--BLUEPRINT_DATE-->', '<!--WITNESS_SCORE-->', '<!--WITNESS_DATE-->']) {
    const n = html.split(marker).length - 1;
    if (n !== 1) problems.push(`site/index.html carries ${marker} ${n} times, not once`);
  }
  if (problems.length) throw new Error(`Home hero scores refused:\n  ${problems.join('\n  ')}`);
  const blueprint = report.runs.find(run => run.id === 'module-layering');
  const witness = witnessReports.find(run => run.project === 'test-witness');
  const detected = witness.metrics.find(metric => metric.id === 'defects-detected');
  return html.replace('<!--BLUEPRINT_SCORES-->', `GREEN ${blueprint.cleanScore} <span>/</span> RED ${blueprint.driftScore}`)
    .replace('<!--BLUEPRINT_DATE-->', recordedDate(report.completedAt))
    .replace('<!--WITNESS_SCORE-->', `${detected.numerator} of ${detected.denominator} defects caught`)
    .replace('<!--WITNESS_DATE-->', recordedDate(witness.completedAt));
}
