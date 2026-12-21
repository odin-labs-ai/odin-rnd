// The claim-check receipt page (docs/claim-checks.md): one page per check, built from its pre-registration and its run
// record, and refused unless it passes the same screens as a results lab.
//
//   - the pre-registration is checked again (its schema, its pin and the sha256 of the corpus bytes), and the record
//     must be an honest counted run of it (scripts/claim-check.mjs recordProblems, counted: for a real tool, the
//     record's own runner, machine class, image and network fields must be the pre-registered ones), and for a real
//     tool the GitHub run it names must be a successful claim-check dispatch on main at the record's commit
//     (provenanceProblems, over the runs the CLI reads from the GitHub API; the record's bytes are not compared with
//     the run's artifact);
//   - a real tool is named next to its numbers only when its licence reading in site/data/claim-checks/tool-terms.json
//     is about that package and version and allows it, by the provider-terms rule (scripts/provider-terms.mjs
//     refusal()), and the text it read is a file of the pinned package with the reading's textSha256
//     (licenceTextProblems; the CLI fetches the pinned package to compare). Nothing passes while the reading's
//     lab-owner review is open. With the review cleared, a read passes only when readBy is human, or
//     agent-browser-verbatim with the text's sha256; an agent read of a local file or a second-hand read never passes.
//     The code cannot verify that a read marked human was made by a human;
//   - the page goes through the lab kit's page screen (pageLeaks: restricted names, places, money, emails, paths,
//     links, credentials, and any hash the record does not hold), the leak gate's own machine patterns
//     (scripts/leak-gate.mjs scanText, with no term set: the protected-term half needs the repository secret and runs
//     over every built page in the publish workflow), and the lab bar's no-money rule for claim-check pages.
//
// The "Run it again" block names a script of this repository, which the kit screen refuses on sight; like the re-run
// kits of the labs (scripts/lab-rerun.mjs maskKit), exactly the block this module rendered is let through, once.
//
// A fixture record (an authored stub run on an authored corpus) builds a page that says so at the top and in the kit's
// fixture box: "Fixture, not a result".
//
//   node scripts/claim-check-page.mjs --proof <proof.json> --record <record.json> --out <index.html>
//     for a real tool it reads the record's runs from the GitHub API and fetches the pinned package (npm pack)
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { box, decode, escape, pageLeaks, recordHashes, shownText } from './lab-kit.mjs';
import {
  MONEY_ON_A_PAGE, REPO_ROOT, TERMS_FILE, fetchRuns, fetchTool, licenceTextProblems, loadCorpus, loadProof, preregProblems,
  numberSpellingProblems, provenanceProblems, recordProblems, sha256, textFileProblems,
} from './claim-check.mjs';
import { scanText } from './leak-gate.mjs';
import { refusal, validateTerms } from './provider-terms.mjs';

export { TERMS_FILE };
export const LABEL = "Check your tool's claim";
const REPO = 'https://github.com/odin-labs-ai/odin-rnd';
// The leak gate's machine patterns alone: an empty term set, so only home paths, private and loopback addresses and
// token shapes can hit, read the gate's own way (as written, decoded, untagged).
const NO_TERMS = { salt: 'claim-check-page-patterns-only', kinds: new Map(), heads: new Set() };

/**
 * Why the tool may not be named next to its numbers (empty when it may). The reading must be about this tool, package
 * and version: a reading of another version authorises nothing. It must pass the provider-terms rule, and the text it
 * read must be a file of the pinned package whose sha256 is the reading's textSha256 (licenceTextProblems, against the
 * unpacked pinned package `toolDir`): every reason is listed. The fixture is ours and needs no reading.
 */
export function termsProblems(proof, termsPath = TERMS_FILE, { toolDir = null } = {}) {
  if (proof.fixture) return [];
  const terms = JSON.parse(readFileSync(termsPath, 'utf8'));
  const errors = [...validateTerms({ enums: terms.enums, providers: terms.tools }), ...Object.entries(terms.tools ?? {}).flatMap(([id, e]) => textFileProblems(e, id))];
  if (errors.length) return errors.map(e => `${termsPath}: ${e}`);
  const entry = Object.hasOwn(terms.tools, proof.tool.termsRef) ? terms.tools[proof.tool.termsRef] : null;
  const t = proof.tool;
  if (entry && (entry.name !== t.name || entry.package !== t.package || entry.version !== t.version)) {
    return [`the tool's terms reading ${t.termsRef} is about ${entry.name} (${entry.package} ${entry.version}), not ${t.name} (${t.package} ${t.version})`];
  }
  const why = refusal(entry);
  return [
    ...(why ? [`the tool's terms reading does not allow naming ${proof.tool.name} next to a number: ${why}`] : []),
    ...(entry ? licenceTextProblems(proof, entry, toolDir).map(p => `the tool's licence text is not bound to the pinned package: ${p}`) : []),
  ];
}

/** The commands a reader runs, from a clone: exactly what the claim-check workflow runs. */
export const rerunLines = (slug, record) => [`git clone ${REPO} && cd odin-rnd`, `git switch --detach ${record.commit.sha}`, `# Expected recordHash: ${record.recordHash}`, 'pnpm install --frozen-lockfile', `node scripts/claim-check-run.mjs --reproduce ${slug}`];
export const rerunBlock = (slug, record) => `<pre class="claim-check-rerun"><code>${rerunLines(slug, record).map(escape).join('\n')}</code></pre>`;

const short = h => `<code>${escape(h.slice(0, 16))}</code>`;
const full = h => `<code class="claim-check-hash">${escape(h)}</code>`;
const VERDICT_WORDS = { held: 'Held', refuted: 'Refuted', inconclusive: 'Inconclusive' };

/** The page, unscreened. buildPage() screens it. */
export function renderPage({ proof, proofSha256, corpus, record }) {
  const r = record.result, t = proof.thresholds;
  const runs = 1 + record.replicatedOn.length + record.differedOn.length;
  const repeated = record.replicatedOn.length || record.differedOn.length
    ? `<ul>${record.replicatedOn.map(x => `<li>Repeated by Odin on ${escape(x.machineClass)}: the same recordHash.</li>`).join('')}${record.differedOn.map(x => `<li>Run by Odin on ${escape(x.machineClass)}: a different recordHash, ${short(x.recordHash)}.</li>`).join('')}</ul>`
    : '<p>Not yet repeated. A repeat by Odin on a second runner is listed here as repeated by Odin; it is not an independent replication.</p>';
  const claimLine = id => corpus.classes.find(c => c.id === id)?.claimLine ?? id;
  const rows = r.classes.map(c => `<tr><td>${escape(claimLine(c.class))}</td><td>${c.fixed} of ${c.cases}</td></tr>`).join('');
  const fixtureTop = proof.fixture
    ? `<p class="claim-check-fixture-banner"><strong>Fixture, not a result.</strong> This page was built from an authored stub tool and an authored corpus to show what a receipt looks like. It says nothing about any real tool.</p>`
    : '';
  const fixtureBox = proof.fixture
    ? box('fixture', { cls: 'claim-check-fixture', id: 'fixture', body: '<p>The tool on this page is a stub we wrote for the kit\'s own tests. It strips trailing commas and does nothing else, so its verdict was known before it ran. Nothing here is a measurement of a real tool.</p>' })
    : '';
  const title = `${LABEL}: ${proof.tool.name}${proof.fixture ? ' (fixture)' : ''}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escape(title)} — Odin Labs R&amp;D</title>
  <meta name="description" content="${escape(proof.fixture ? 'A fixture receipt page: what a claim check publishes, built from an authored stub. Not a result.' : `A pre-registered check of one claim about ${proof.tool.name}, with its verdict and the hashes to check it.`)}">
  ${proof.fixture ? '<meta name="robots" content="noindex">\n  ' : ''}<link rel="icon" href="../../assets/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="../../assets/style.css">
  <link rel="stylesheet" href="../../assets/company.css">
  <link rel="stylesheet" href="../../assets/labs.css">
</head>
<body class="company-page">
  <a class="skip" href="#main">Skip to content</a>
  <header class="site-header dark-surface">
    <a href="../../" class="wordmark" aria-label="Odin Labs R&amp;D home"><img src="../../assets/odin-logo.svg" width="36" height="40" alt=""><span class="brand-name">Odin<strong>Labs</strong></span><span class="brand-rnd">R&amp;D</span></a>
    <nav aria-label="Main navigation"><a href="../../#experiments">Experiments</a><a href="../../labs/">Labs</a><a href="../../work-with-us/">Work with us</a></nav>
  </header>
  <main id="main">
    <section class="company-hero company-width labs-hero lab-hero" aria-labelledby="check-title">
      <div>
        ${fixtureTop}
        <p class="eyebrow">${escape(LABEL)} &middot; ${escape(proof.id)}</p>
        <h1 id="check-title">${escape(proof.tool.name)} ${escape(proof.tool.version)}: <span class="claim-check-verdict claim-check-${escape(r.verdict)}">${VERDICT_WORDS[r.verdict]}</span></h1>
        <p>${r.fixed} of ${r.cases} cases fixed. The claim, the test set and the rule that decides held, refuted or inconclusive were frozen by sha256 before the run.</p>
      </div>
    </section>
    ${fixtureBox ? `<section class="company-section company-width" aria-label="Fixture">${fixtureBox}</section>` : ''}
    <section class="company-section company-width" id="claim" aria-labelledby="claim-title">
      <div class="company-section-heading"><h2 id="claim-title">The claim.</h2><p>${escape(proof.claim.source.what)}, sha256 ${short(proof.claim.source.sha256)}.</p></div>
      <div class="company-prose"><p>${escape(proof.claim.text)}</p><blockquote><pre>${escape(proof.claim.source.quote)}</pre></blockquote></div>
    </section>
    <section class="company-section company-width" id="result" aria-labelledby="result-title">
      <div class="company-section-heading"><h2 id="result-title">The result.</h2><p>${escape(proof.metric.text)}</p></div>
      <div class="company-prose">
        <dl class="claim-check-facts">
          <dt>Verdict</dt><dd>${VERDICT_WORDS[r.verdict]}</dd>
          <dt>Cases fixed</dt><dd>${r.fixed} of ${r.cases}</dd>
          <dt>Runs</dt><dd>Runs: ${runs}</dd>
          <dt>Wall time</dt><dd>Wall time ${record.wallSeconds} s for all cases</dd>
          <dt>Declared model calls</dt><dd>${r.modelCalls} model calls in the envelope; local inference is not measured</dd>
          <dt>Ran</dt><dd><time datetime="${escape(record.ranAt)}">${escape(record.ranAt)}</time>, on ${escape(record.machineClass)}, network ${escape(record.network)}${record.image ? `, in ${escape(record.image.split('@')[0])} pinned by digest ${short(record.image.split(':').at(-1))}` : ', directly on the machine (not in the pinned image)'}, at commit ${short(record.commit.sha)}</dd>
        </dl>
        <table class="claim-check-classes"><thead><tr><th scope="col">What the claim lists</th><th scope="col">Fixed</th></tr></thead><tbody>${rows}</tbody></table>
      </div>
    </section>
    <section class="company-section company-width" id="frozen" aria-labelledby="frozen-title">
      <div class="company-section-heading"><h2 id="frozen-title">What was frozen before the run.</h2><p>${escape(proof.notBefore)}</p></div>
      <div class="company-prose">
        <ul>
          <li>The pre-registration: sha256 ${full(proofSha256)}</li>
          <li>The test set: ${proof.corpus.cases} cases in ${proof.corpus.classes} classes, sha256 ${full(proof.corpus.sha256)}. ${escape(proof.corpus.authoredBy)}</li>
          <li>The tool: ${escape(proof.tool.name)} ${escape(proof.tool.version)}, every file pinned, sha256 ${full(proof.tool.sha256)}</li>
          <li>Held: ${escape(proof.decision.held)}</li>
          <li>Refuted: ${escape(proof.decision.refuted)}</li>
          <li>Inconclusive: ${escape(proof.decision.inconclusive)}</li>
          <li>Thresholds as counts: held at ${t.heldAtLeast} or more of ${proof.corpus.cases} with every class at ${t.classHeldAtLeast} or more; refuted below ${t.refutedBelow}, or a class at ${t.classRefutedAtMost} or fewer.</li>
          <li>Stop rule: ${escape(proof.stopRule)}</li>
          <li>Spend: ${escape(proof.spendEnvelope.text)}</li>
        </ul>
      </div>
    </section>
    <section class="company-section company-width" id="limits" aria-labelledby="limits-title">
      <div class="company-section-heading"><h2 id="limits-title">What this does not establish.</h2></div>
      <div class="company-prose"><p>${escape(proof.doesNotEstablish)}</p></div>
    </section>
    <section class="company-section company-width" id="again" aria-labelledby="again-title">
      <div class="company-section-heading"><h2 id="again-title">Run it again.</h2><p>Node 22 and Docker. The cases run in the pinned image with no network.</p></div>
      <div class="company-prose">
        ${rerunBlock(proof.slug, record)}
        <p>It prints the recordHash: ${full(record.recordHash)}. That is the sha256 of the canonical JSON (keys sorted, no white space) of what ran and what it found: the format, version, check, fixture flag, command, the four inputs by sha256 and the result, case by case. Where and when it ran are left out of the hash, so a run that computes the same thing on another machine should give the same hash: a prediction, which the repeat run checks.</p>
        ${repeated}
      </div>
    </section>
  </main>
</body>
</html>
`;
}

/** Every reason the page may not be published (empty when it may). */
export function pageProblems(html, { proofPath, record }) {
  const { proof, bytes } = loadProof(proofPath);
  const known = [...recordHashes({ record, proof, proofSha256: sha256(bytes) }), ...[proof.runner.image, record.image].filter(Boolean).map(i => i.split(':').at(-1))];
  const problems = [];
  const block = rerunBlock(proof.slug, record);
  const parts = html.split(block);
  if (parts.length !== 2) problems.push('the run-again block is not on the page exactly once');
  const masked = parts.join('<pre class="claim-check-rerun"><code>the run-again block</code></pre>');
  problems.push(...pageLeaks(masked, known).map(p => `kit screen: ${p}`));
  for (const hit of scanText(html, NO_TERMS)) problems.push(`leak gate: ${hit.kind} on line ${hit.line}`);
  const lines = [...html.split('\n'), ...decode(shownText(html, { breaks: true })).split('\n')];
  for (const line of lines) if (MONEY_ON_A_PAGE.test(line)) { problems.push(`a money figure (docs/lab-bar.md): ${JSON.stringify(line.trim().slice(0, 80))}`); break; }
  if (record.fixture && !html.includes('<strong>Fixture, not a result.</strong>')) problems.push('a fixture page must say "Fixture, not a result" at the top');
  return problems;
}

/**
 * The screened page for one check: throws, with every reason, when the pre-registration, the record, its GitHub runs
 * (`runs`, from fetchRuns; a real tool only), the terms reading and its licence text (`toolDir`, the unpacked pinned
 * package; a real tool only) or a screen refuses. `root` is the checkout the corpus, and the runner files at the
 * record's commit, are read from.
 */
export function buildPage({ proofPath, record, termsPath = TERMS_FILE, root = REPO_ROOT, runs = null, toolDir = null }) {
  const { proof, bytes } = loadProof(proofPath);
  const pre = preregProblems(proof, { file: proofPath, root });
  if (pre.length) throw new Error(`claim-check page: the pre-registration is refused:\n  ${pre.join('\n  ')}`);
  const refused = [...recordProblems(record, { proofPath, root, counted: true }), ...(proof.fixture ? [] : provenanceProblems(record, runs))];
  if (refused.length) throw new Error(`claim-check page: the record is refused:\n  ${refused.join('\n  ')}`);
  const terms = termsProblems(proof, termsPath, { toolDir });
  if (terms.length) throw new Error(`claim-check page: ${terms.join('; ')}`);
  const { corpus } = loadCorpus(proof, root);
  const html = renderPage({ proof, proofSha256: sha256(bytes), corpus, record });
  const problems = pageProblems(html, { proofPath, record });
  if (problems.length) throw new Error(`claim-check page: refused by the screens:\n  ${problems.join('\n  ')}`);
  return html;
}

/**
 * Why a committed receipt page is not the page its record builds (empty when it is, byte for byte): every reason
 * buildPage refuses, or the difference. The record step of `node scripts/claim-check.mjs record` applies it to every
 * committed page, so a page that misstates its verdict, or names a tool the licence gate does not allow, is refused.
 */
export function committedPageProblems({ proofPath, record, pagePath, runs = null, toolDir = null, root = REPO_ROOT, termsPath = TERMS_FILE }) {
  if (!existsSync(pagePath)) return ['no committed page'];
  let html;
  try { html = buildPage({ proofPath, record, termsPath, root, runs, toolDir }); } catch (e) { return [`the record does not build a page: ${e.message}`]; }
  const committed = readFileSync(pagePath);
  if (committed.equals(Buffer.from(html, 'utf8'))) return [];
  const a = committed.toString('utf8').split('\n'), b = html.split('\n');
  const line = a.findIndex((l, i) => l !== b[i]);
  return [`the committed page is not the page its record builds (first difference on line ${line + 1}); rebuild it with node scripts/claim-check-page.mjs`];
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = name => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
  const proofPath = flag('proof'), recordPath = flag('record'), out = flag('out');
  if (!proofPath || !recordPath || !out) { console.error('usage: node scripts/claim-check-page.mjs --proof <proof.json> --record <record.json> --out <index.html>'); process.exit(2); }
  const work = mkdtempSync(join(tmpdir(), 'claim-check-page-'));
  try {
    const raw = readFileSync(recordPath, 'utf8');
    const spelling = numberSpellingProblems(raw, recordPath);
    if (spelling.length) throw new Error(spelling.join('; '));
    const record = JSON.parse(raw);
    const { proof } = loadProof(proofPath);
    const local = recordProblems(record, { proofPath, counted: true });
    if (local.length) throw new Error(`claim-check page: local inputs refused: ${local.join('; ')}`);
    let runs = null, toolDir = null;
    if (!proof.fixture) {
      const got = await fetchRuns(record);
      if (got.problems.length) throw new Error(`claim-check page: ${got.problems.join('; ')}`);
      runs = got.runs;
      fetchTool(proof, join(work, 'tool'));
      toolDir = join(work, 'tool');
    }
    const html = buildPage({ proofPath, record, runs, toolDir });
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, html);
    console.log(`claim-check page written (${html.length} bytes), screened`);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
