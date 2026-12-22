import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { projects } from './witness-records.mjs';
import { toolGuide } from './tool-guide.mjs';

// The guide names the research host, where the site lives since 2026-12-07 (the legacy Pages origin redirects there),
// whichever build made the page: an agent given the prompt should never take a redirect to reach a data file.
export const GUIDE_ORIGIN = 'https://research.odin-labs.ai/';
const site = GUIDE_ORIGIN;
const source = 'https://github.com/odin-labs-ai/odin-rnd';
export const witnessMeasures = {
  'test-witness': ['defects-detected', 'seeded invoice defects caught by the strong test suite'],
  'migration-witness': ['declared-preservation', 'preservation cases met the expected invoice output in both versions'],
  'ci-witness': ['controlled-corrections', 'authored CI corrections passed their declared assertions'],
};

// Only these tools can appear as quickstarts while they lack a witness record.
// Once a witness exists, require its measure and cite the dated result.
export const unrecordedTools = new Set([
  'agent-trace-replay', 'agent-checks-mcp', 'verify-before-done-search', 'recommendation-tracker', 'search-settle-meter', 'pgvector-filter-recall',
]);

// The job a visitor can hand to an agent: run the Agent Checks demo from a fresh clone. The home page's panel shows this
// exact text (scripts/home-shape-built.test.mjs compares the two), and llms.txt and agents.json carry it.
export const demoCommands = [
  'git clone --depth 1 https://github.com/odin-labs-ai/odin-rnd',
  'cd odin-rnd/tools/agent-checks-mcp',
  'npx --yes pnpm@10.11.1 install --frozen-lockfile',
  'node demo.mjs --task t07',
];
export const demoPrompt = `Show me an Odin R&D check catching a planted bug, on this computer.

1. Before you download or install anything, tell me what you will run and that it downloads the whole public odin-rnd repository, films and data included, which can be slow on a weak connection. Then wait for my yes.
2. Check that git and npx are installed and that "node --version" starts with v22. If not, stop and tell me.
3. In a new folder, outside my own projects, run these one at a time. If one fails, stop and show me its output:

${demoCommands.join('\n')}

The demo runs the same checks on a correct example app, then on the same app with one planted bug.

4. Quote the two verdict lines. Then tell me in plain words what was green, what was red and why, and the exit code of the last command. Expect green, then red, then exit code 0. If you see anything else, show me the exact output and do not fix it.`;

const demoReceiptPath = 'tools/agent-checks-mcp/receipts/2026-12-09/demo-t07-probe.txt';

/** The recorded run of that demo, read from its committed receipt: never typed by hand. */
export function recordedDemo(receipt = readFileSync(new URL('../' + demoReceiptPath, import.meta.url), 'utf8')) {
  const match = (pattern, what) => required(pattern.exec(receipt), what + ' of the demo receipt');
  const [, command, node, recordedAt] = match(/^\$ (node demo\.mjs[^(\n]*?) \(in tools\/agent-checks-mcp, node v([\d.]+), (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\)$/m, 'the header');
  // Every check must have run, each verdict must follow from its own check lines, and both runs must hold the same checks.
  const runs = receipt.split(/^=== reference app /m).slice(1).map((run, i) => {
    const checks = [...run.matchAll(/^(PASS|FAIL|NOT RUN)\b *(.*)$/gm)].map(([, status, id]) => ({ id, status }));
    const passed = checks.filter(check => check.status === 'PASS').length;
    const verdict = `${passed}/${checks.length} checks pass -> ${passed === checks.length ? 'GREEN' : 'RED'}`;
    const said = run.match(/^verdict: .*$/gm) ?? [];
    const labelled = run.startsWith(['(correct): ', 'with defect "'][i]);
    return { checks, verdict, holds: labelled && checks.every(check => check.status !== 'NOT RUN') && said.length === 1 && said[0].startsWith(`verdict: ${verdict}  (`) };
  });
  const ids = runs.map(run => run.checks.map(check => check.id).join());
  if (runs.length !== 2 || !runs.every(run => run.holds) || !runs[0].verdict.endsWith('GREEN') || !runs[1].verdict.endsWith('RED')
    || ids[0] !== ids[1] || new Set(ids[0].split(',')).size !== runs[0].checks.length) {
    throw new Error('agent guide: the demo receipt does not show the same checks GREEN on the correct app, then RED with a planted bug');
  }
  const [correctApp, plantedBug] = runs.map(({ checks, verdict }) => ({ checks, verdict }));
  const exitCode = Number(match(/^exit (\d+), wall /m, 'the exit code')[1]);
  return { command, node, recordedAt, correctApp, plantedBug, exitCode, receiptUrl: source + '/blob/main/' + demoReceiptPath };
}

function required(value, what) {
  if (value === undefined || value === null) throw new Error(`agent guide: ${what} is missing from the recorded data`);
  return value;
}

// A printed count must be a real number: a missing field would publish "undefined of undefined",
// and a string, NaN or Infinity would publish text the recorded data never measured.
function count(value, what) {
  if (!Number.isFinite(required(value, what))) throw new Error(`agent guide: ${what} is not a finite number in the recorded data`);
  return value;
}

function latestResult(key, experiments, witnesses) {
  if (key === '001' || key === '000') {
    const runs = required(experiments.runs, 'the experiments runs');
    const recordedAt = required(experiments.completedAt, 'completedAt of the experiments record');
    const run = required(runs.find(run => run.id === 'module-layering'), "experiments run 'module-layering'");
    const text = key === '001'
      ? `TypeScript import fixture: GREEN ${required(run.cleanScore, "cleanScore of experiments run 'module-layering'")} on the clean tree, RED ${required(run.driftScore, "driftScore of experiments run 'module-layering'")} on the forbidden import.`
      : `${runs.filter(run => run.passed).length} of ${runs.length} packaged examples distinguished clean and rule-breaking inputs.`;
    return { text, dataUrl: site + 'data/experiments.json', recordedAt };
  }
  const [metricId, description] = required(witnessMeasures[key], `the witness measure for tool '${key}'`);
  const record = required(witnesses.find(record => record.project === key), `witness record '${key}'`);
  const what = `metric '${metricId}' in witness record '${key}'`;
  const metric = required(required(record.metrics, `metrics of witness record '${key}'`).find(metric => metric.id === metricId), what);
  return {
    text: `${count(metric.numerator, 'numerator of ' + what)} of ${count(metric.denominator, 'denominator of ' + what)} ${description}.`,
    dataUrl: site + `data/witnesses/${key}.json`,
    recordedAt: required(record.completedAt, `completedAt of witness record '${key}'`),
  };
}

export function agentGuide(experiments, witnesses, generatedAt) {
  const tools = [];
  const quickstarts = [];
  for (const [key, tool] of Object.entries(toolGuide)) {
    if (tool.group !== 'Odin tools') continue;
    const entry = {
      name: tool.title,
      url: site + (key === '001' ? 'experiments/' : key === '000' ? 'projects/#odin-tools' : tool.startHref),
      checks: tool.what + ' ' + tool.use,
    };
    if (unrecordedTools.has(key) && !witnesses.some(record => record.project === key)) {
      quickstarts.push(entry);
    } else {
      tools.push({ ...entry, latestResult: latestResult(key, experiments, witnesses) });
    }
  }
  return {
    site,
    summary: 'Odin Labs R&D tests tools on bounded examples. Match a repository’s task to a tool below. Cite the dated data file when one is listed and keep each result within the scope of its recorded fixture.',
    tools,
    quickstarts,
    demo: { name: 'Show a check catching a planted bug', url: site + toolGuide['agent-checks-mcp'].startHref, requires: 'git and Node 22 with npx', prompt: demoPrompt, recorded: recordedDemo() },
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
  if (guide.quickstarts.length) {
    lines.push('', '## Tool quickstarts', '');
    for (const { name, url, checks } of guide.quickstarts) {
      lines.push(`- [${name}](${url}): ${checks}`);
    }
  }
  const { recorded } = guide.demo;
  lines.push('', '## ' + guide.demo.name, '',
    `Needs ${guide.demo.requires}. A person can paste this prompt to an agent. It downloads the whole public odin-rnd repository, films and data included, which can be slow on a weak connection. An agent must ask before it downloads or installs anything.`, '',
    '```text', guide.demo.prompt, '```', '',
    `[Recorded ${recorded.recordedAt}](${recorded.receiptUrl}) with \`${recorded.command}\` on Node ${recorded.node}: correct app ${recorded.correctApp.verdict}; planted bug ${recorded.plantedBug.verdict} (${recorded.plantedBug.checks.filter(check => check.status === 'FAIL').map(check => check.id).join(', ')} failed); exit ${recorded.exitCode}.`);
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
