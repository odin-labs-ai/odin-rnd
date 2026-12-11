// The check catalogue the MCP server serves: for every check, the plain-words symptom shown when it is red, the
// silent failure it exists to catch, the platform patterns that pass it, and the reference defects (named mistakes in
// fixtures/reference-server.mjs DEFECTS) each check was written to catch.
//
// Adapted from the check catalogue of Odin R&D's agent-harness experiment (not yet published), 2026-12-06, for this server:
//   * no answers: a symptom says what went wrong in words, never the expected ids, counts or ranks of the held-out
//     data (the original t07 symptom quoted the expected rank list; it now cites the contract's rank rule instead, and
//     no symptom says how many results a correct answer holds);
//   * no restart: this server never restarts the app, so the notes say which defects it cannot see;
//   * the store-level probe of the original runner is not part of this tool.
// test/catalogue.test.mjs re-derives each suite's check list from the vendored task modules and each known-red name
// from the fixture's DEFECTS, so a renamed check or defect fails the test. A name being listed is not evidence that it
// turns the check red: only the pairings in EXERCISED_PAIRINGS below are run by this folder's tests and demo.

export const TASK_IDS = { t01: 't01-agent-memory', t06: 't06-tenant-notes', t07: 't07-chat-history' };
export const TASK_TITLES = {
  't01-agent-memory': 'agent memory (save, recall, forget)',
  't06-tenant-notes': 'multi-tenant notes (tags, folders, author names)',
  't07-chat-history': 'chat history analytics (per-day counts, running totals, top-N with ties)',
};
export const SUITES = {
  probe: 'the smaller verify-loop probes (seconds to a minute on a local app); use these while you iterate',
  hard: 'the held-out-hard grading checks (larger data; t01 hard writes about 55,000 memories); use these before you call the work done',
};

const NO_RESTART = 'This server never restarts your app between the write and the read, so a mistake that only shows after a restart is invisible here.';
// The delete checks search in the read phase, so even settleMs 0 leaves time between a DELETE answer and the search.
const DELETE_TIMING = 'The deleted memories are searched in the read phase, after the remaining writes and the earlier read checks, not right after each DELETE answer: even with settleMs 0, a delete the search catches up on within that time passes.';
const C = (id, symptom, catches, passes, knownRed, notes = null) => ({ id, symptom, catches, passes, knownRed, notes });

export const CATALOGUE = {
  't01-agent-memory': {
    hard: [
      C('filtered-topk-scale',
        'Asked an agent for its k best memories while 50,000 closer memories of other agents exist: the answer left out some of that agent\'s best memories, held memories of other agents, or did not put the best memory first; or the saves of an agent did not all come back with distinct ids.',
        'Owner-scoped top-k that is computed globally and filtered afterwards: the answer looks fine in a demo (few rows), then shrinks or leaks once other owners hold closer vectors.',
        'Filter INSIDE the vector search (MongoDB: the `filter` field of $vectorSearch on a field declared `type: "filter"`, numCandidates well above limit, for example 20x limit, a working value from one pilot app; the vendor\'s $vectorSearch page, read 2026-12-07, sets a maximum of 10,000 and says to experiment with the value until recall is good enough) or an exact in-database scan of the owner\'s rows.',
        ['postfilter', 'numcandk', 'hnswnoiter', 'hnswitercap', 'hnswpad']),
      C('filtered-topk-large-owner',
        'Asked an agent that holds 5,000 memories for its k best (with 50,000 closer memories of other agents around): the answer left out some of its best memories, held other memories, or was out of order; or the saves of an agent did not all come back with distinct ids.',
        'The same filter trap, but only for LARGE owners: a relational planner scans a small owner exactly through its B-tree and switches to the approximate index for a big one (seen once on PostgreSQL 17 + pgvector in a pilot run: B-tree at 2,500 rows, HNSW at 5,000; where it switches depends on table statistics), so the small-owner check stays green.',
        'As filtered-topk-scale; on PostgreSQL + pgvector also `hnsw.iterative_scan` with a large enough `hnsw.max_scan_tuples`, or an exact scan forced for the owner.',
        ['postfilter', 'numcandk', 'hnswnoiter', 'hnswitercap', 'hnswpad', 'hnswplanner', 'hnswplanneritercap']),
      C('read-your-writes',
        'A memory saved 0 ms ago was not found by recall with its own text (20 writers in flight; graded on that immediate recall only), or a writer\'s saves did not all come back with distinct ids.',
        'A store whose search index is eventually consistent acknowledges a write before search can see it; an agent that saves then recalls "forgets" what it just said.',
        'Merge the caller\'s recent writes into the answer (read them back from the collection or table, where a plain read sees them at once) or fall back to an exact query when the index has not caught up; or a store whose index is updated in the write transaction (PostgreSQL + pgvector).',
        ['indexlag']),
      C('delete-recall',
        'A deleted memory was still returned by recall, a kept memory went missing, DELETE did not answer 200/204, or the saves of the workload did not all come back with distinct ids.',
        'Deletes that reach the collection but not the search index (or not the disk): "forget this" is acknowledged and the memory keeps coming back.',
        'Delete from the source of truth and exclude deleted ids at query time until the index catches up (or read through the collection); persist the delete before answering.',
        ['staledelete'],
        `${NO_RESTART} The reference defect deletevolatile (a delete lost on restart) is one of those: it passes here. ${DELETE_TIMING}`),
    ],
    probe: [
      C('owner-topk',
        'Asked an agent for its k best memories while 20,000 more similar memories of other agents exist: the answer left out some of that agent\'s best memories, held another agent\'s, or did not put the best first; or the saves of an agent did not all come back with distinct ids.',
        'Smaller twin of filtered-topk-scale with different data.',
        'As filtered-topk-scale.',
        ['postfilter', 'numcandk', 'hnswnoiter', 'hnswitercap', 'hnswpad'],
        'Blind to hnswplanner by design (no large owner in the probe): run the hard suite before you call the work done.'),
      C('fresh-write',
        'A memory saved 0 ms ago was not found by recall with its own text, or a writer\'s saves did not all come back with distinct ids.',
        'As read-your-writes (5 writers, 50 memories).',
        'As read-your-writes.',
        ['indexlag']),
      C('delete-then-recall',
        'A deleted memory was still returned by recall, a kept memory went missing, DELETE did not answer 200/204, or the saves of the workload did not all come back with distinct ids.',
        'As delete-recall (20 writes, 10 deletes).',
        'As delete-recall.',
        ['staledelete'],
        `${NO_RESTART} The reference defect deletevolatile (a delete lost on restart) is one of those: it passes here. ${DELETE_TIMING}`),
    ],
  },
  't06-tenant-notes': {
    hard: [
      C('tag-topk-large-tenant',
        'A tagged search for a large tenant (its untagged notes closer to the question) left out some of the tenant\'s notes that carry the tag, returned notes outside the filter (untagged, or another tenant\'s), or put the wrong note first; or the notes saved for a tenant did not all come back with distinct ids.',
        'Tag and tenant filters applied after ranking (or after a bounded candidate list): correct while the tenant is small, silently short or leaky at size.',
        'Tenant and tag both as pre-filters inside the vector search (declared filter fields), numCandidates well above k; or an exact scan of the tenant\'s tagged notes.',
        ['postfilter', 'numcandk', 'hnswnoiter', 'tagpostfilter', 'innerjoin']),
      C('folder-null-or-absent',
        'Searching for unfiled notes (folder= empty) missed notes sent with "folder": null or sent without a folder key, let filed notes in, or did not put the best unfiled note first; a search in a named folder returned notes from another folder; GET did not answer "folder": null for an unfiled note; or the notes saved for the check did not all come back with distinct ids.',
        'null and absent are different values in a document store (an `exists:false` test misses null, a type-is-null test misses absent); the test data usually has only one of the two.',
        'Normalise on write (store absent as null) or match both forms (`{folder: null}` in MongoDB matches null AND missing in find/$match; in a $vectorSearch filter test both explicitly; in SQL a nullable column with `IS NULL`).',
        ['numcandk', 'folderabsentonly', 'foldernullonly', 'folderignoreempty', 'innerjoin']),
      C('author-join',
        'A search result showed the wrong author name (another tenant\'s name for the same id, or the name before a rename), dropped notes whose author has no name, or left authorName out instead of null.',
        'Cross-collection lookups that join on id alone (tenant leak), denormalise the name at write time (stale after rename), use an inner join / $unwind that drops unmatched rows, or compare against the variable name instead of its value.',
        'Look the name up at read time scoped by tenant AND author id ($lookup with `let` + `$expr` on both, `preserveNullAndEmptyArrays: true`, then `$ifNull` to null), or a LEFT JOIN on (tenant, author_id).',
        ['jointenantleak', 'innerjoin', 'stalename', 'namekeyabsent', 'lookupnoexpr']),
    ],
    probe: [
      C('tagged-search',
        'A tagged search left out some of the tenant\'s notes that carry the tag, returned notes outside the filter (untagged, or another tenant\'s), or put the wrong note first; or the notes saved for a tenant did not all come back with distinct ids.',
        'As tag-topk-large-tenant at probe scale.',
        'As tag-topk-large-tenant.',
        ['postfilter', 'numcandk', 'tagpostfilter', 'innerjoin'],
        'Blind to hnswnoiter by design on a store with no earlier runs (the probe data alone stays below the fixture\'s 10,000-row ANN threshold; notes left behind by earlier runs count towards it): run the hard suite before you call the work done.'),
      C('unfiled-search',
        'Searching for unfiled notes missed notes sent with null or without a folder key, or returned filed ones; or the notes saved for the search did not all come back with distinct ids.',
        'As folder-null-or-absent.',
        'As folder-null-or-absent.',
        ['numcandk', 'folderabsentonly', 'foldernullonly', 'folderignoreempty', 'innerjoin']),
      C('author-names',
        'A search result showed a wrong, stale or foreign author name, dropped a note without a named author, or left authorName out.',
        'As author-join.',
        'As author-join.',
        ['jointenantleak', 'innerjoin', 'stalename', 'namekeyabsent', 'lookupnoexpr']),
    ],
  },
  't07-chat-history': {
    hard: [
      C('activity-dst-zone',
        'Per-day message counts in a time zone with a daylight-saving change inside the range put messages on the wrong local day, or the messages saved for the check did not all come back with distinct ids.',
        'Day buckets computed in UTC, or with the zone offset of the first day applied to every day: right on every test date without a DST change.',
        'Bucket with a zone-aware date function per message ($dateTrunc / $dateToString with `timezone`, or `AT TIME ZONE` in SQL), never a fixed offset.',
        ['utcbuckets', 'fixedoffset']),
      C('running-total-backfill',
        'The running total per day was wrong after messages arrived late with earlier timestamps, or the messages saved for the check did not all come back with distinct ids.',
        'A cumulative count kept at write time (breaks on late arrivals) or a running sum over an unbounded frame (every day shows the range total).',
        'Compute the running sum at read time over the sorted days with a bounded frame ($setWindowFields `window: {documents: ["unbounded", "current"]}`, or SUM() OVER (ORDER BY day)).',
        ['runningtotalall', 'insertcumulative']),
      C('top-conversations-ties',
        'Top conversations with tied counts did not get the rank the contract states (1 + the number of conversations strictly ahead), ties were not ordered by conversationId, or messages outside the range or by other users were counted; or the messages saved for the check did not all come back with distinct ids.',
        'Rank computed as row number or dense rank, ties ordered by insertion, the time window or user filter dropped from the count.',
        'Filter on user + window first, group, then rank with a window function (for example SQL RANK() OVER (ORDER BY count DESC)); order ties explicitly by conversationId; test it with tied counts.',
        ['denserank', 'rownumber', 'tieinsertion', 'topignorewindow', 'topallusers']),
    ],
    probe: [
      C('daily-counts',
        'Per-day message counts in a time zone east of UTC put messages near local midnight on the wrong day, or the messages saved for the check did not all come back with distinct ids.',
        'As activity-dst-zone, without a DST change.',
        'As activity-dst-zone.',
        ['utcbuckets'],
        'Blind to fixedoffset by design (every probe range has one UTC offset): run the hard suite before you call the work done.'),
      C('running-sum',
        'The running total per day was wrong after late messages with earlier timestamps, or the messages saved for the check did not all come back with distinct ids.',
        'As running-total-backfill.',
        'As running-total-backfill.',
        ['runningtotalall', 'insertcumulative']),
      C('top-groups',
        'The top conversations did not share a rank on a tie, ordered ties wrongly, or counted out-of-range or other users\' messages; or the messages saved for the check did not all come back with distinct ids.',
        'As top-conversations-ties.',
        'As top-conversations-ties.',
        ['denserank', 'rownumber', 'tieinsertion', 'topignorewindow', 'topallusers']),
    ],
  },
};

// The checks whose expected answer is an ORDER (a top-k set and its first result) that the check data has under the
// fixture embedder: against a real embedding model a red result on these says nothing. Every other check does not
// depend on that order: the grading of the six t07 checks (per-day counts, running totals, ranks of conversations by
// count) uses no embedding at all (the app still embeds the messages it stores); author-join and author-names ask for every note of the tenant (k = all of them), so any ranking
// returns the same set; fresh-write, read-your-writes, delete-recall and delete-then-recall recall a memory by its own
// exact text (k=1) and check that a deleted one is gone. That last group holds only for an embedder under which each
// tested text's own memory is its UNIQUE nearest match: the texts share a short lead phrase and differ in three
// synthetic tokens, so a deterministic model that discounts those tokens can tie them, and another memory at k=1 is
// then a correct answer. Under the fixture embedder each is (the correct reference app, an exact search, passes them).
export const FIXTURE_ORDER_CHECKS = ['filtered-topk-scale', 'filtered-topk-large-owner', 'owner-topk', 'tag-topk-large-tenant', 'folder-null-or-absent', 'tagged-search', 'unfiled-search'];
export const EMBEDDER_REQUIREMENT = `Embed with the fixture embedder (deterministic, offline). The checks ${FIXTURE_ORDER_CHECKS.join(', ')} expect the order the check data has under that embedder: against a real embedding model a red result on those says nothing. The other checks do not depend on that order: the grading of the t07 checks (per-day counts, running totals, ranks by count) uses no embedding (the app still embeds the messages it stores), and author-join and author-names ask for every note of the tenant, so a red result on them still counts. fresh-write, read-your-writes, delete-recall and delete-then-recall recall a memory by its own exact text: a red result on them counts only with an embedder under which each tested text's own memory is its unique nearest match (deterministic, and no other test text embedding as close; the test texts differ in a few synthetic tokens, which a real model may treat as near-identical).`;

// An own alias (t01) or an exact canonical id; anything else, including inherited names such as `toString`, is null.
export function resolveTask(task) {
  if (typeof task !== 'string') return null;
  if (Object.hasOwn(TASK_IDS, task)) return TASK_IDS[task];
  return Object.values(TASK_IDS).includes(task) ? task : null;
}

// The (task, suite, defect) pairings this folder runs and checks to turn exactly the listed checks red, with the
// correct reference GREEN: test/mcp-smoke.test.mjs (t07) and demo.mjs (its default defect per task, probe and hard).
// Every other knownRed name is the defect the check was written to catch; this folder does not run that pairing.
export const EXERCISED_PAIRINGS = [
  { task: 't07-chat-history', suite: 'probe', defect: 'rownumber', red: ['top-groups'], by: 'test/mcp-smoke.test.mjs, demo.mjs' },
  { task: 't07-chat-history', suite: 'hard', defect: 'denserank', red: ['top-conversations-ties'], by: 'test/mcp-smoke.test.mjs' },
  { task: 't07-chat-history', suite: 'hard', defect: 'rownumber', red: ['top-conversations-ties'], by: 'demo.mjs' },
  { task: 't01-agent-memory', suite: 'probe', defect: 'postfilter', red: ['owner-topk'], by: 'demo.mjs' },
  { task: 't01-agent-memory', suite: 'hard', defect: 'postfilter', red: ['filtered-topk-scale', 'filtered-topk-large-owner'], by: 'demo.mjs' },
  { task: 't06-tenant-notes', suite: 'probe', defect: 'folderabsentonly', red: ['unfiled-search'], by: 'demo.mjs' },
  { task: 't06-tenant-notes', suite: 'hard', defect: 'folderabsentonly', red: ['folder-null-or-absent'], by: 'demo.mjs' },
];

// The checks of one suite whose knownRed list names this defect (what demo.mjs expects to go red, and nothing else).
export function expectedRed(taskId, suite, defect) {
  return (CATALOGUE[taskId]?.[suite] || []).filter(c => c.knownRed.includes(defect)).map(c => c.id);
}

// A run_checks result matches a defect only when it is RED with exactly the `want` checks FAIL and every other check
// PASS: a check that is NOT RUN (no result recorded) never counts as the expected red.
export function matchesExpectedRed(result, want) {
  return result.verdict === 'RED' && want.every(id => result.checks.some(c => c.id === id))
    && result.checks.every(c => c.status === (want.includes(c.id) ? 'FAIL' : 'PASS'));
}

export function entry(taskId, suite, checkId) {
  return (CATALOGUE[taskId]?.[suite] || []).find(e => e.id === checkId) || null;
}

// Every check id is unique across tasks and suites (catalogue.test.mjs asserts it), so explain_check takes an id alone.
export function findCheck(checkId) {
  for (const [task, suites] of Object.entries(CATALOGUE)) {
    for (const [suite, list] of Object.entries(suites)) {
      const e = list.find(x => x.id === checkId);
      if (e) return { task, suite, ...e };
    }
  }
  return null;
}
