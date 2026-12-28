import { renderStations, renderStationLinks } from './station-render.mjs';
import { stations } from './station-contract.mjs';
import { validateRecords } from './witness-records.mjs';
import { renderWitness } from './witness-render.mjs';
const buildArgs = process.argv.slice(2);
if (buildArgs.length > 1 || buildArgs.some(arg => arg !== '--refresh-updates')) throw new Error('Usage: node scripts/build.mjs [--refresh-updates]');
const refreshUpdatesRequested = buildArgs.includes('--refresh-updates');
const witnesses = await validateRecords();
import { readFileSync, writeFileSync, cpSync, copyFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { relative, dirname, resolve, sep } from 'node:path';
// A URL or key built from a native path uses '/' on every OS (relative() gives '\' on Windows).
const urlPath = path => path.split(sep).join('/');
import { apiOrigin } from '../site/assets/activity.mjs';
import { agentGuide, writeAgentGuide } from './agent-guide.mjs';
import { factoryFloor } from './floor.mjs';
import { fillHomeScores } from './home-scores.mjs';
import { fillHomeAnswers } from './home-answers.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { validateProvenance } from './recording-provenance.mjs';
import { checkRecord, recordPath, sha256 } from './jev-gate-prereg.mjs';
import { assertNoteCurrent, articlePath } from './jev-gate-journal.mjs';
import { checkAmendment, amendmentPath, publishedPath as amendmentPublishedPath } from './jev-gate-amendment.mjs';
import { amendNote, qualifyHome } from './jev-gate-amendment-note.mjs';
import { checkAmendment02, amendment02Path, published02Path } from './jev-gate-amendment-02.mjs';
import { amendNote02, qualifyHome02 } from './jev-gate-amendment-02-note.mjs';
import { checkErratum, erratumPath, publishedErratumPath, amendNoteErratum } from './jev-gate-erratum.mjs';
import { checkResults, resultsPath, publishedResultsPath, amendNoteResults, qualifyHomeResults } from './jev-gate-results-site.mjs';
import { publishedPath as exp006PublishedPath, recordPath as exp006RecordPath } from './nina-changes-prereg.mjs';
import { addJournalRow as addExp006Row, articlePath as exp006ArticlePath, assertNoteCurrent as assertExp006NoteCurrent } from './nina-changes-note.mjs';
import { amendNote6, checkResults6, publishResults6, publishedDir as exp006DataDir, qualifyExp005Note, qualifyHome6 } from './nina-changes-results-site.mjs';
import { addNinaEntry, loadEntryData } from './nina-changes-spotlight.mjs';
import { publishedPath as exp007PublishedPath, recordPath as exp007RecordPath } from './blueprint-floor-prereg.mjs';
import { addJournalRow as addExp007Row, assertNoteCurrent as assertExp007NoteCurrent } from './blueprint-floor-note.mjs';
import { amendNote as amendExp007Note, articlePath as exp007ArticlePath, checkAmendment as checkExp007Amendment, publishedPath as exp007AmendmentPublishedPath, recordPath as exp007AmendmentRecordPath } from './blueprint-floor-amendment.mjs';
import { addLedger, foldJournal } from './experiment-ledger.mjs';
import { shapeHome } from './home-shape.mjs';
import { amendNoteResults as amendExp007NoteResults, censusPublication as exp007CensusPublication, publishedResultsPath as exp007PublishedResultsPath, qualifyFloorStationData, qualifyHomeExp007, resultsPath as exp007ResultsPath } from './blueprint-floor-results-site.mjs';
import { assertSiteCurrent as assertExp011SiteCurrent } from './reviewer-keep-note.mjs';
import { publishedPath as exp011PublishedPath, recordPath as exp011RecordPath } from './reviewer-keep-prereg.mjs';
const report = JSON.parse(readFileSync('site/data/experiments.json', 'utf8'));
validateProvenance(report);
if (report.runs.length !== 3 || report.runs.some(run => !run.passed)) throw new Error('All three real experiments must discriminate before publication');
const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
// The EXP 005 pre-registration is published byte for byte; the record is validated against the files on disk first.
const preregistration = checkRecord();
assertNoteCurrent();
mkdirSync('site/data/jev-gate', { recursive: true });
copyFileSync(recordPath, 'site/data/jev-gate/preregistration.json');
// Amendment 01 names the parent by sha256 and is published byte for byte beside it.
const amendment = checkAmendment();
copyFileSync(amendmentPath, amendmentPublishedPath);
// Amendment 02 names amendment 01 and the pre-registration by sha256 and is published beside them.
const amendment02 = checkAmendment02();
copyFileSync(amendment02Path, published02Path);
// Erratum 01 names the pre-registration by sha256, corrects one citation link beside it, and is published byte for byte.
const erratum = checkErratum();
copyFileSync(erratumPath, publishedErratumPath);
// The measured results, recomputed from the committed runs by the frozen results.mjs, are published beside them.
const results = checkResults();
if (results) copyFileSync(resultsPath, publishedResultsPath);
// EXP 006's pre-registration: validated and rebuilt from the files, its note checked against it, published byte for byte.
const exp006 = assertExp006NoteCurrent();
mkdirSync('site/data/nina-changes', { recursive: true });
copyFileSync(exp006RecordPath, exp006PublishedPath);
// EXP 006's results, once measured: recomputed from the committed run by the frozen scorer, then published byte for byte.
const exp006Results = checkResults6();
const exp006Published = exp006Results ? publishResults6() : [];
// EXP 007's stage-1 pre-registration: validated and rebuilt from the files, its note checked against it, published byte for byte.
const exp007 = await assertExp007NoteCurrent();
mkdirSync('site/data/blueprint-floor', { recursive: true });
copyFileSync(exp007RecordPath, exp007PublishedPath);
// EXP 007 amendment 01: validated against its pin and its parent, published byte for byte.
const exp007a01 = checkExp007Amendment();
copyFileSync(exp007AmendmentRecordPath, exp007AmendmentPublishedPath);
// EXP 007's census results, once committed: opened by the pinned census gate (a record it refuses stops the build), published byte for byte.
const exp007Census = exp007CensusPublication();
if (exp007Census) copyFileSync(exp007ResultsPath, exp007PublishedResultsPath);
// EXP 011's pre-registration: validated and rebuilt from the files; its committed page, data copy, home row and sitemap entry must be exactly its render.
const exp011 = assertExp011SiteCurrent();
rmSync('dist', { recursive: true, force: true });
cpSync('site', 'dist', { recursive: true });
// Publish this build's observations while preserving the source edition of the guide.
writeAgentGuide('dist', agentGuide(report, witnesses.reports, new Date().toISOString()));
if (sha256(readFileSync('dist/data/jev-gate/preregistration.json')) !== preregistration.sha256) throw new Error('Published pre-registration differs from '+recordPath);
if (sha256(readFileSync('dist/data/jev-gate/amendment-01.json')) !== amendment.sha256) throw new Error('Published amendment differs from '+amendmentPath);
if (sha256(readFileSync('dist/data/jev-gate/amendment-02.json')) !== amendment02.sha256) throw new Error('Published amendment 02 differs from '+amendment02Path);
if (sha256(readFileSync('dist/data/jev-gate/erratum-01.json')) !== erratum.sha256) throw new Error('Published erratum differs from '+erratumPath);
if (results && sha256(readFileSync('dist/data/jev-gate/results.json')) !== results.sha256) throw new Error('Published results differ from '+resultsPath);
if (sha256(readFileSync(`dist/${exp006PublishedPath.slice('site/'.length)}`)) !== exp006.sha256) throw new Error('Published EXP 006 pre-registration differs from '+exp006RecordPath);
for (const { file, sha256: want } of exp006Published) if (sha256(readFileSync(`dist/${exp006DataDir.slice('site/'.length)}/${file}`)) !== want) throw new Error('Published EXP 006 '+file+' differs from the committed record');
if (sha256(readFileSync(`dist/${exp007PublishedPath.slice('site/'.length)}`)) !== exp007.sha256) throw new Error('Published EXP 007 pre-registration differs from '+exp007RecordPath);
if (sha256(readFileSync(`dist/${exp007AmendmentPublishedPath.slice('site/'.length)}`)) !== exp007a01.sha256) throw new Error('Published EXP 007 amendment 01 differs from '+exp007AmendmentRecordPath);
if (sha256(readFileSync(`dist/${exp011PublishedPath.slice('site/'.length)}`)) !== exp011.sha256) throw new Error('Published EXP 011 pre-registration differs from '+exp011RecordPath);
// The EXP 007 note: the pre-registration's committed render plus amendment 01's dated section, from its record.
writeFileSync(`dist/${exp007ArticlePath.slice('site/'.length)}`, amendExp007Note(readFileSync(exp007ArticlePath, 'utf8'), exp007a01.record, exp007a01.sha256));
// The EXP 007 note, once measured: its results section first and a head that states the measured result, from the gate.
if (exp007Census) { if (sha256(readFileSync(`dist/${exp007PublishedResultsPath.slice('site/'.length)}`)) !== exp007Census.resultsSha256) throw new Error('Published EXP 007 results differ from '+exp007ResultsPath); writeFileSync(`dist/${exp007ArticlePath.slice('site/'.length)}`, amendExp007NoteResults(readFileSync(`dist/${exp007ArticlePath.slice('site/'.length)}`, 'utf8'), exp007Census)); }
// The built note is the parent's committed render plus each amendment's dated section and the erratum's dated line, all from their records.
const amendedNote = amendNoteErratum(amendNote02(amendNote(readFileSync(articlePath, 'utf8'), amendment.record, amendment.sha256), amendment02.record, amendment02.sha256), erratum.record);
const measuredNote = results ? amendNoteResults(amendedNote, results) : amendedNote;
writeFileSync(`dist/${articlePath.slice('site/'.length)}`, exp006Results ? qualifyExp005Note(measuredNote, exp006Results) : measuredNote);
// The EXP 006 note: the pre-registration's committed render, plus the results section once measured.
if (exp006Results) writeFileSync(`dist/${exp006ArticlePath.slice('site/'.length)}`, amendNote6(readFileSync(exp006ArticlePath, 'utf8'), exp006Results));
const intakeConfig = JSON.parse(readFileSync('site/data/intake-config.json','utf8'));
if (Object.keys(intakeConfig).join(',') !== 'apiOrigin') throw new Error('Unexpected intake configuration');
apiOrigin(intakeConfig.apiOrigin);
let html = readFileSync('site/index.html', 'utf8');
// The hero's scores and dates, each field checked where it is written (scripts/home-scores.mjs, review be20adea item 13).
html = fillHomeScores(html, report, witnesses.reports);
// Three questions with their measured answers, before the tools, read from the committed records (scripts/home-answers.mjs).
html = fillHomeAnswers(html);
html = html.replace('<!--FLOOR-->', factoryFloor());
html = html.replace('<!--STATION_LINKS-->', renderStationLinks());
html = html.replace('<!--STATION_EXHIBITS-->', renderStations(report,witnesses.reports));
html = html.replace('</body>', '<script type="application/json" id="station-data">'+JSON.stringify(stations).replaceAll('<','\\u003c')+'</script>\n</body>');
// Station 07's announced status is the one its heading shows, from the census gate.
if (exp007Census) html = qualifyFloorStationData(html, exp007Census);
// The lab's proof strip (lab launch, 2026-10-24): sourced claims from site/data/lab-proof.json, each number a link to its
// record. The number-provenance pass at the end checks the finished strip (HOME_PROOF in scripts/number-provenance.mjs).
{ const { placeHomeProof } = await import('./lab-pages.mjs'); html = placeHomeProof(html); }
// The parent's featured card says it was published before any gate runs; amendments 01 and 02 qualify it in place.
html = qualifyHome02(qualifyHome(html, amendment.record), amendment02.record);
// Once measured, row 004 and the journal row show it, and nina's card follows row 004 if its spotlight bar was met.
if (results) html = qualifyHomeResults(html, results);
// EXP 006's field note leads the notes: its row, rendered from the record.
html = addExp006Row(html, exp006.record);
if (exp006Results) html = qualifyHome6(html, exp006Results);
// EXP 007's field note leads the notes: its row, rendered from the record, directly above EXP 006's.
html = addExp007Row(html, exp007.record);
if (exp007Census) html = qualifyHomeExp007(html, exp007Census);
// nina's entry in the tools list: only on an EXP 006 PASS with an explicit held:false (nothing while no results exist).
html = addNinaEntry(html, loadEntryData());
// The experiment ledger reads the finished field-note rows and the published records, so it runs last.
html = addLedger(html, report);
// Plain words on the home (mission rnd-labs-human-first-1024): featured row 004 is the pre-registration's pinned render,
// so its source row cannot change; the built home says the same thing without the word "authored". Exactly once, or stop.
{
  const authored = /(\d+) authored changes, scored by the blueprint engine\./g;
  if ((html.match(authored) || []).length !== 1) throw new Error('Plain words: featured row 004 must name its authored changes exactly once');
  html = html.replace(authored, (_, items) => `${items} changes we wrote, scored by the blueprint engine.`);
}
// The home opens the latest five field notes and folds the rest (every note is also listed under updates/). Last, after
// the ledger and every qualify step; the folded rows stay on the page, so everything that reads them is unchanged.
html = foldJournal(html, 5);
html = shapeHome(html);
if (/<!--[A-Z_]+-->/.test(html)) throw new Error('Unresolved content marker');
writeFileSync('dist/index.html', html);
// The two workbenches (the BCE rule bench and the Laya bench) live on their own page, linked from the home's Experiments
// section (mission rnd-labs-human-first-1024): the recorded runs, transcripts and reproduce commands, from the same report.
{
  let benches = readFileSync('site/experiments/index.html', 'utf8');
  benches = benches.replace('<!--EXPERIMENT_BUTTONS-->', report.runs.map((run,index) => '<button class="experiment-choice" data-experiment="'+index+'" aria-pressed="'+(index===0)+'"><span>EXP / '+String(index+1).padStart(3,'0')+'</span>'+escape(run.title)+'</button>').join(''));
  benches = benches.replace('<!--FIRST_TRANSCRIPT-->', escape(report.runs[0].transcript));
  benches = benches.replace('<!--RUN_DATE-->', 'RECORDED '+escape(report.completedAt));
  benches = benches.replace('<!--RUN_ORIGIN-->', 'Recording environment: '+escape(report.environment)+'.');
  benches = benches.replace('<strong id="clean-result">—</strong>', '<strong id="clean-result">GREEN / '+report.runs[0].cleanScore+'</strong>');
  benches = benches.replace('<strong id="drift-result">—</strong>', '<strong id="drift-result">RED / '+report.runs[0].driftScore+'</strong>');
  benches = benches.replace('</body>', '<script type="application/json" id="experiment-data">'+JSON.stringify(report).replaceAll('<','\\u003c')+'</script>\n</body>');
  if (/<!--[A-Z_]+-->/.test(benches)) throw new Error('Unresolved content marker on the experiments page');
  writeFileSync('dist/experiments/index.html', benches);
}
// The provider-economics and evidence pages (vp-grow-odin-r-d bundle-3): rendered from their templates and the published
// experiment records into dist/ only, before the per-page passes below, so they get the same header, beacon and checks.
{
  const { renderLabPages } = await import('./lab-pages.mjs');
  for (const [page, pageHtml] of Object.entries(renderLabPages())) writeFileSync(`dist/${page}/index.html`, pageHtml);
}
// Refresh is an explicit authoring operation, not a release bypass. The complete ledger/data now exist;
// synchronize source and built update blocks before lab feeds consume them. All final gates still run.
if (refreshUpdatesRequested) {
  const { refreshDuringBuild } = await import('./updates.mjs');
  const feed = refreshDuringBuild();
  console.log(`Refreshed ${feed.updates.length} updates in source and build; publication checks still follow.`);
}
// Labs (mission rnd-labs-human-first-1024): the Labs index, Lab 01's page and its Atom feed, rendered from
// site/data/labs/ into dist/ only. scripts/labs.mjs refuses a dispatch that misses its schema or the public screen.
// Every film player the generators write is counted while they render, then bound to its page (startFilmLedger in
// scripts/film-sources.mjs, pagePairs in scripts/film-pairs.mjs).
const { startFilmLedger } = await import('./film-sources.mjs');
const { pagePairs } = await import('./film-pairs.mjs');
let filmPairsWritten;
{
  const { renderLabs } = await import('./labs.mjs');
  const closeFilmLedger = startFilmLedger();
  const pages = renderLabs();
  filmPairsWritten = pagePairs(pages, closeFilmLedger());
  for (const [file, body] of Object.entries(pages)) writeFileSync(`dist/${file}`, body);
}
// Show one latest, validated run per lab beside the editorial updates. This is built-only: the updates feed's
// frozen dates and committed HTML do not change when a lab appends another record check.
{
  const { latestRunPages } = await import('./lab-latest.mjs');
  const pages = latestRunPages(readFileSync('dist/index.html', 'utf8'), readFileSync('dist/updates/index.html', 'utf8'));
  writeFileSync('dist/index.html', pages.home);
  writeFileSync('dist/updates/index.html', pages.updates);
}
mkdirSync('dist/data', { recursive: true });
const packageInfo = JSON.parse(readFileSync('package.json', 'utf8'));
const revision = execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim();
const workingTreeDirty = execFileSync('git', ['status', '--porcelain'], {encoding:'utf8'}).length > 0;
const sourceFiles = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {encoding:'utf8'}).split('\0').filter(file => file && /^(site\/|scripts\/|demos\/|package\.json$|pnpm-lock\.yaml$|\.github\/workflows\/publish\.yml$)/.test(file));
const sourceFilesSha256 = Object.fromEntries([...new Set(sourceFiles)].sort().map(file => [file, createHash('sha256').update(readFileSync(file)).digest('hex')]));
writeFileSync('dist/data/site.json', JSON.stringify({ name:'Odin R&D', version:packageInfo.version, builtAt:new Date().toISOString(), source:'https://github.com/odin-labs-ai/odin-rnd', revision, workingTreeDirty, sourceFilesSha256, revisionMeaning:'Base checkout revision; sourceFilesSha256 identifies actual build inputs including local changes.', engine:report.engine, experimentRecordedAt:report.completedAt, experimentRun:report.workflowRun, witnessRun:witnesses.manifest.workflowRun, witnessRecordedAt:witnesses.manifest.completedAt, drawing:'Conceptual software-factory assembly; not a map of deployed infrastructure.' }, null, 2)+'\n');
writeFileSync('dist/.nojekyll','');
console.log('Built static GitHub Pages site with three recorded experiments.');

for (const report of witnesses.reports) { const file = `projects/${report.project}/index.html`; writeFileSync(`dist/${file}`, renderWitness(readFileSync(`site/${file}`, 'utf8'), report)); }
// Find and the site chrome (mission rnd-site-ux-nav-1101): the site index of every experiment, lab, field note, update
// and tool, read from the finished pages, written to dist/data/index.json (never committed) and listed on /find/
// without JavaScript; then the Find link, breadcrumbs, related links and their stylesheet on the built pages. Before
// the per-page passes below, so those see the chrome. Each step fails closed (scripts/site-index.mjs, find-build.mjs,
// site-chrome.mjs).
{
  const { loadIndex, TOPICS_PATH } = await import('./site-index.mjs');
  const { placeFind } = await import('./find-build.mjs');
  const { injectChrome, fixJournalDestinations, fixLabIndexLinks, addOpenGraphToDist, addSocialCardToDist } = await import('./site-chrome.mjs');
  // Wave 3: the journal/ and projects/ index pages and the All experiments section on experiments/, rendered from the
  // same items, then every page's header nav rewritten to the one canonical list (site-sections.mjs, site-header.mjs;
  // both fail closed), before Find and the chrome, so the Find link lands last in the canonical nav.
  const { renderSectionPages } = await import('./site-sections.mjs');
  const { normaliseHeaders } = await import('./site-header.mjs');
  // Wave 4: a readable page for each experiment whose ledger row links a raw JSON record, before the index, which points
  // those items at it (scripts/site-records.mjs; fails closed).
  const { renderRecordPages } = await import('./site-records.mjs');
  renderRecordPages({ root: '.', distDir: 'dist' });
  const items = loadIndex({ root: '.', dist: 'dist' });
  renderSectionPages({ distDir: 'dist', items });
  normaliseHeaders({ distDir: 'dist' });
  placeFind({ distDir: 'dist', items, topics: JSON.parse(readFileSync(TOPICS_PATH, 'utf8')) });
  injectChrome({ distDir: 'dist', items });
  fixJournalDestinations({ distDir: 'dist' });
  fixLabIndexLinks({ distDir: 'dist' });
  // Each lab page and the Labs index share with their own pinned 1200x630 card, before the site-wide Open Graph pass,
  // which then leaves their og:image alone (scripts/og-cards.mjs; fails closed on a missing, stale or unpinned card).
  const { addOgCardsToDist } = await import('./og-cards.mjs');
  addOgCardsToDist({ distDir: 'dist' });
  addOpenGraphToDist({ distDir: 'dist' });
  // The large link card on X for every page with an og:image (the home page authors its own; site-chrome.mjs).
  addSocialCardToDist({ distDir: 'dist' });
  // A built page's meta description longer than search results show (160 characters) is shortened from its own text:
  // where the pass reads a sentence end (. ? ! before a capital or digit) when the text up to it is long enough, else at
  // a clause or a word (scripts/page-description.mjs;
  // live audit 28 Nov 2026, RND-LIVE-02). After the site index and
  // Find, and after the Open Graph pass, so the index, Find and og:description keep the full text.
  const { trimDescriptionsToDist } = await import('./page-description.mjs');
  trimDescriptionsToDist({ distDir: 'dist' });
  // Wave 4: "On this page" on long field notes and lab pages, after the chrome so it sees the breadcrumbs
  // (scripts/site-toc.mjs; never on a number-provenance page).
  const { addTocs } = await import('./site-toc.mjs');
  addTocs({ distDir: 'dist' });
  // "Talk to us about this result" on the listed result records: a utm-tagged link to the odin-labs.ai contact form,
  // so a lead from the R&D floor names its record on its Source line (scripts/result-contact.mjs; fails closed).
  const { addResultContactsToDist } = await import('./result-contact.mjs');
  await addResultContactsToDist({ distDir: 'dist' });
}
const htmlFiles = directory => readdirSync(directory,{withFileTypes:true}).flatMap(entry => entry.isDirectory() ? htmlFiles(`${directory}/${entry.name}`) : entry.name.endsWith('.html') ? [`${directory}/${entry.name}`] : []);
// Every page loads the collector once. The note generators already put it in their <head>; adding a second
// copy there is what vp-rnd-frontier-residuals R7 found (activity-sitewide.test.mjs checks every built page).
const activityModule = resolve('dist/assets/activity.mjs');
for (const file of htmlFiles('dist')) {
  const modulePath = urlPath(relative(dirname(file),'dist/assets/activity.mjs'));
  const source = readFileSync(file,'utf8');
  const loadsActivity = [...source.matchAll(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/g)]
    .some(([, src]) => resolve(dirname(file), src) === activityModule);
  if (!loadsActivity) writeFileSync(file,source.replace('</head>',`<script type="module" src="${modulePath}"></script>\n</head>`));
}
// Page views counted by odin-labs.ai (cookieless, path + referrer host only): GitHub Pages has no analytics and Vercel's
// own insights script is CORS-blocked from this origin, so odin-labs.ai/api/rnd-hit/ records them (the main website's repository, #50).
// The beacon is this site's own file: no script from another origin runs on these pages. It loads async, so it never
// holds up the page's own scripts or DOMContentLoaded.
for (const file of htmlFiles('dist')) {
  const tag = `<script async src="${urlPath(relative(dirname(file),'dist/assets/view-beacon.js'))}"></script>`;
  const source = readFileSync(file,'utf8');
  writeFileSync(file,source.replace('</head>',`${tag}\n</head>`));
}
// A way back to the main Odin Labs site in every built page's header (founder ask 2026-10-11). Fails closed on a page without exactly one site header.
const parentSiteLink = '<a class="parent-site-link" href="https://odin-labs.ai/"><span aria-hidden="true">←</span> Back to odin-labs.ai</a>';
for (const file of htmlFiles('dist')) {
  const source = readFileSync(file,'utf8');
  if ((source.match(/<header class="site-header[ "]/g) || []).length !== 1) throw new Error('Expected exactly one site header in '+file);
  writeFileSync(file,source.replace(/(<header class="site-header[^"]*"[^>]*>[\s\S]*?)<\/header>/,`$1${parentSiteLink}</header>`));
}
const { clarifyPublication, publicationPage, unmatchedCorrections } = await import('./publication-corrections.mjs');
// Every public page carries the same interpretation boundary, including pages emitted by generators.
// Individual results still need their own method and limitations; this note cannot validate a claim.
const builtPages = [];
for (const file of htmlFiles('dist')) {
  const page = publicationPage('dist', file);
  builtPages.push(page);
  const source = clarifyPublication(readFileSync(file, 'utf8'), page);
  if ((source.match(/<\/main>/g) || []).length !== 1 || source.includes('id="publication-boundary"')) throw new Error('Expected one main and no duplicate publication boundary in '+file);
  const methods = urlPath(relative(dirname(file), 'dist/methods/index.html')).replace(/index\.html$/, '') + '#publication-standard';
  const note = `<aside id="publication-boundary" class="publication-boundary" aria-label="Research status and limits"><p>Read results within their stated method, date and scope. A source card or matching record hash does not independently validate a conclusion. <a href="${methods}">How to read these results</a>.</p></aside>`;
  writeFileSync(file, source.replace('</main>', note + '</main>'));
}
// Films on every browser (mission rnd-nightshift-1112): the generators wrote an MP4 (H.264) <source> after each WebM
// <source>, from the hash-pinned copies in site/data/labs/agent-space/film-fallbacks.json. This pass adds it after the
// home page's one pinned player and then reads every built file, after the last step that writes pages. It fails closed
// when a page's pairs are not the pairs the build wrote there, on any other WebM mention and on a copy no page plays
// (scripts/film-pairs.mjs). The committed pages stay as they are.
{
  const { addFilmFallbacks } = await import('./film-pairs.mjs');
  addFilmFallbacks({ distDir: 'dist', root: 'site', written: filmPairsWritten });
}
// Fails closed when a dated clarification reached no page (a renamed page, or a key that missed on a path separator).
{
  const missed = unmatchedCorrections(builtPages);
  if (missed.length) throw new Error('Publication corrections matched no built page: '+missed.join(', '));
}
// Provider terms before naming (vp-grow-odin-r-d bundle-2 WO-05): the build refuses a page that names a broker next to a
// measured number unless site/data/provider-terms.json allows it (scripts/provider-terms.mjs; tests in
// scripts/provider-terms.test.mjs). A read older than its staleAfterDays warns. Last, so it sees every finished page.
{
  const { checkPages, loadTerms, staleEntries } = await import('./provider-terms.mjs');
  const terms = loadTerms();
  const problems = checkPages(htmlFiles('dist').map(file => ({ file, html: readFileSync(file, 'utf8') })), terms);
  if (problems.length) throw new Error('Broker named next to a measured number without leave in site/data/provider-terms.json:\n' + problems.join('\n'));
  for (const { id, readOn } of staleEntries(terms)) console.warn(`WARN: the ${id} terms were read on ${readOn}, more than ${terms.staleAfterDays} days ago; read them again.`);
}
// Number provenance (vp-grow-odin-r-d bundle-3 WO-04): on the provider-economics and evidence pages every visible number
// must be a link to an experiment record whose value it shows exactly (scripts/number-provenance.mjs; tests in
// scripts/number-provenance.test.mjs). A listed page missing from the build fails. Last, so it sees every finished page.
{
  const { checkSite } = await import('./number-provenance.mjs');
  const problems = checkSite('dist');
  if (problems.length) throw new Error('Number provenance failed:\n' + problems.join('\n'));
}

// The default artifact still serves the project URL until the coordinated Pages/DNS cutover.
if (process.env.RND_PUBLIC_DOMAIN) {
  const { researchOrigin, useResearchDomain } = await import('./research-domain.mjs');
  if (process.env.RND_PUBLIC_DOMAIN !== new URL(researchOrigin).hostname) throw new Error('Unexpected RND_PUBLIC_DOMAIN');
  useResearchDomain('dist');
}

// Check the complete rendered sharing surface without changing the checker frozen into older experiments.
{
  const { stale } = await import('./updates.mjs');
  const staleUpdates = stale();
  if (staleUpdates.length) throw new Error(`Updates are stale in ${staleUpdates.join(', ')}. Run: pnpm build --refresh-updates; review and commit the generated source changes.`);
  const { checkPublicationClaims } = await import('./publication-claims.mjs');
  const problems = checkPublicationClaims();
  if (problems.length) throw new Error('Publication claims refused:\n' + problems.join('\n'));
}
// Every page in site/ and dist/ must be in the one plain HTML form that the string matches above are written for
// (scripts/page-shapes.mjs). Last: this build writes no page after it.
const { requirePageShapes } = await import('./page-shapes.mjs');
requirePageShapes(['site', 'dist']);
