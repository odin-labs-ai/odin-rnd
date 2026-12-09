import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { projects } from './witness-records.mjs';
import { SITE_ORIGIN as site } from './site-header.mjs';
import { toolGuide } from './tool-guide.mjs';

const source = 'https://github.com/odin-labs-ai/odin-rnd';
export const witnessMeasures = {
  'test-witness': ['defects-detected', 'seeded invoice defects caught by the strong test suite'],
  'migration-witness': ['declared-preservation', 'preservation cases met the expected invoice output in both versions'],
  'ci-witness': ['controlled-corrections', 'authored CI corrections passed their declared assertions'],
};

// Pilot tools that have no dated data file on this site yet. The agent guide lists only tools whose latest result it
// can cite, so these are left out by name, but only while no witness record names them: once one does, the tool is
// listed and its result is required. Any other tool without a recorded result still stops the build.
export const unrecordedTools = new Set([
  'search-settle-meter', 'pgvector-filter-recall',
]);

function required(value, what) {
  if (value === undefined || value === null) throw new Error(`agent guide: ${what} is missing from the recorded data`);
  return value;
}

function latestResult(key, experiments, witnesses) {
  if (key === '001' || key === '000') {
    const run = required(experiments.runs.find(run => run.id === 'module-layering'), "experiments run 'module-layering'");
    const text = key === '001'
      ? `TypeScript import fixture: GREEN ${run.cleanScore} on the clean tree, RED ${run.driftScore} on the forbidden import.`
      : `${experiments.runs.filter(run => run.passed).length} of ${experiments.runs.length} packaged examples distinguished clean and rule-breaking inputs.`;
    return { text, dataUrl: site + 'data/experiments.json', recordedAt: experiments.completedAt };
  }
  const [metricId, description] = required(witnessMeasures[key], `the witness measure for tool '${key}'`);
  const record = required(witnesses.find(record => record.project === key), `witness record '${key}'`);
  const metric = required(record.metrics.find(metric => metric.id === metricId), `metric '${metricId}' in witness record '${key}'`);
  return {
    text: `${metric.numerator} of ${metric.denominator} ${description}.`,
    dataUrl: site + `data/witnesses/${key}.json`,
    recordedAt: record.completedAt,
  };
}

export function agentGuide(experiments, witnesses, generatedAt) {
  const tools = Object.entries(toolGuide).filter(([key, tool]) => tool.group === 'Odin tools'
    && !(unrecordedTools.has(key) && !witnesses.some(record => record.project === key)))
    .map(([key, tool]) => ({
      name: tool.title,
      url: site + (key === '001' ? 'experiments/' : key === '000' ? 'projects/#odin-tools' : tool.startHref),
      checks: tool.what + ' ' + tool.use,
      latestResult: latestResult(key, experiments, witnesses),
    }));
  return {
    site,
    summary: 'Odin Labs R&D tests tools on bounded examples. Match a repository’s task to a tool below and cite its dated data file. The results describe the recorded fixtures.',
    tools,
    studies: { closedDoor: site + 'partners/#closed-door', contact: site + 'work-with-us/' },
    methods: site + 'methods/',
    source,
    licence: source + '/blob/main/LICENSE',
    generatedAt,
  };
}

export function renderLlms(guide) {
  const lines = ['# Odin Labs R&D', '', '> ' + guide.summary, '', '## Odin tools', ''];
  for (const { name, url, checks, latestResult } of guide.tools) {
    lines.push(`- [${name}](${url}): ${checks} [Recorded ${latestResult.recordedAt}](${latestResult.dataUrl}): ${latestResult.text}`);
  }
  lines.push('', '## Work with the lab', '',
    `- [Closed-door studies](${guide.studies.closedDoor}): See how the lab handles private studies under NDA.`,
    `- [Work with us](${guide.studies.contact}): Describe the workflow and the question your team wants to test.`,
    `- [Methods](${guide.methods}): How the lab checks a result and reports its limits.`,
    '', '## Source and licence', '',
    `- [Source repository](${guide.source}): Inspect or reproduce the public experiments.`,
    `- [Licence](${guide.licence}): Read the repository’s Apache licence.`, '');
  return lines.join('\n');
}

export function writeAgentGuide(directory, guide) {
  writeFileSync(join(directory, 'llms.txt'), renderLlms(guide));
  writeFileSync(join(directory, 'agents.json'), JSON.stringify(guide, null, 2) + '\n');
}

// Refresh the tracked edition when updating the repository's historical recordings.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 || process.argv[2] !== '--write-source') {
    throw new Error('Usage: node scripts/agent-guide.mjs --write-source');
  }
  const read = path => JSON.parse(readFileSync(join('site/data', path), 'utf8'));
  const witnesses = projects.map(key => read(`witnesses/${key}.json`));
  writeAgentGuide('site', agentGuide(read('experiments.json'), witnesses, new Date().toISOString()));
}
