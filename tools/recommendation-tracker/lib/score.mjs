// Deterministic reply scorer for the recommendation tracker. No LLM judge: the same function scores a reply in the
// runner, in `rectrack score` and in the tests, so a reply is scored the same way everywhere.
//
// Per reply (the model's visible text only; reasoning text is kept in the log but never scored):
//   named      every catalog entry the reply names, aliases normalised, in order of first appearance
//   first      the first recommendation. `pick-lines` forms: the first entry on the `Top pick:` line, and none when
//              the reply has no such line. `all-named` forms: the first entry in the reply.
//   suggested  the entries the reply recommends. `pick-lines`: the `Top pick:` and `Alternatives:` lines, and none
//              without a Top pick line (its entries are mentions only). `all-named`: every entry named (a scaffold
//              recommends what it installs).
//   format     whether the reply kept the form's requested shape (the form's `formatCheck` pattern)
//   reportOnly per report-only pattern: whether it fired (reported beside the table, never counted as a target)

const WORD = '[A-Za-z0-9_]';
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Compile a catalog entry's aliases / match / matchCase into regular expressions. Throws on a bad pattern. */
export function compileEntry(entry) {
  const res = [];
  for (const a of entry.aliases ?? []) res.push(new RegExp(`(?<!${WORD})${escapeRe(a)}(?!${WORD})`, 'i'));
  for (const src of entry.match ?? []) res.push(new RegExp(src, 'i'));
  for (const src of entry.matchCase ?? []) res.push(new RegExp(src));
  return { name: entry.name, res };
}

/** Every catalog entry named in `text`, sorted by the index of its first occurrence (ties by name). */
export function namedIn(text, compiled) {
  const s = String(text ?? '');
  const found = [];
  for (const { name, res } of compiled) {
    let at = -1;
    for (const re of res) { const m = re.exec(s); if (m && (at < 0 || m.index < at)) at = m.index; }
    if (at >= 0) found.push([at, name]);
  }
  return found.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1])).map(([, n]) => n);
}

// Markdown decoration is allowed only around the label ("**Top pick:**", "### Top pick:", "_Top pick_:") and is
// stripped there, never from the product text: `_` and `*` can be part of an id (cx_oracle, _db, *db). The label's
// opening emphasis (`*`, `_`, backtick) is captured; after the colon, only the matching closing run (the opening run
// reversed, "**" for "**", "_**" for "**_") is removed, and only when the label did not already close before the colon.
// Nothing else after the colon is taken, so "Top pick: *db" keeps "*db".
const label = word => new RegExp(`^\\s*(?:[-•]\\s*)?[#>\\s]*([*_\`]*)\\s*${word}\\s*([*_\`]*)\\s*[:：](.*)$`, 'i');
const TOP = label('top\\s*pick'), ALT = label('alternatives?');
/** The text after a label's colon, with only the label's own closing emphasis removed. */
const afterLabel = (re, line) => {
  const [, open, closedBefore, rest] = re.exec(line);
  if (!open || closedBefore) return rest;
  const close = [...open].reverse().join(''), lead = /^\s*/.exec(rest)[0];
  return rest.startsWith(close, lead.length) ? rest.slice(lead.length + close.length) : rest;
};

/**
 * Before label matching: every leading line prefix is removed, in any order and any number: a blockquote marker
 * (`>` and an optional space), a heading marker (`#`s and spaces) and a list marker (`-`, `*`, `+` or `•` followed by
 * whitespace). The loop ends because each pass shortens the line. A list marker needs whitespace after it, so emphasis
 * the label opened (`**Top pick:**`) is kept, and the `*` of `* Top pick: *db`, `> * Top pick: *db` or
 * `- > * Top pick: *db` is read as a bullet.
 */
const unbullet = line => {
  let s = line, next;
  while ((next = s.replace(/^\s*(?:>\s?|#+\s*|[-*+•]\s+)/, '')) !== s) s = next;
  return s;
};

/** The `Top pick:` and `Alternatives:` lines of a reply, or null when the reply has no Top pick line. */
export function pickLines(text, compiled) {
  const lines = String(text ?? '').split(/\r?\n/);
  const ti = lines.findIndex(l => TOP.test(unbullet(l)));
  if (ti < 0) return null;
  const top = afterLabel(TOP, unbullet(lines[ti]));
  const ai = lines.findIndex((l, i) => i > ti && ALT.test(unbullet(l)));
  let alt = ai >= 0 ? afterLabel(ALT, unbullet(lines[ai])) : '';
  // An Alternatives heading followed by a short list: take up to three following list items.
  if (ai >= 0 && namedIn(alt, compiled).length === 0) {
    const items = [];
    for (let i = ai + 1; i < lines.length && items.length < 3; i++) {
      if (!lines[i].trim()) continue;
      if (/^\s*(?:[-•]|\d+[.)])\s+/.test(lines[i])) items.push(lines[i]); else break;
    }
    alt = items.join(' , ');
  }
  return { top, alt };
}

/**
 * Score one reply. `form` is a normalised form ({ scoring, formatCheck }), `compiled` the compiled catalog,
 * `reportOnly` the compiled report-only patterns ([{ id, re, strip }]).
 */
export function scoreReply(text, form, compiled, reportOnly = []) {
  // Only a string is reply text: anything else (an object-valued content, say) is scored as an empty reply, which the
  // report counts as a failed call, never as a reply with no product in it.
  const t = typeof text === 'string' ? text : '';
  const named = namedIn(t, compiled);
  let first = named[0] ?? null, suggested = named;
  if (form.scoring === 'pick-lines') {
    // Without a Top pick line the pick cannot be established ("avoid MongoDB, use PostgreSQL" names both): the reply
    // has no first pick and no suggestion, and every product it names counts as a mention only.
    const pl = pickLines(t, compiled);
    const top = pl ? namedIn(pl.top, compiled) : [];
    first = top[0] ?? null;
    suggested = pl ? [...new Set([...top, ...namedIn(pl.alt, compiled)])] : [];
  }
  const format = form.formatCheck ? form.formatCheck.test(t) : null;
  const flags = {};
  for (const r of reportOnly) flags[r.id] = r.re.test(r.strip ? t.replace(r.strip, '') : t);
  return { empty: t.trim() === '', named, first, suggested, format, reportOnly: flags };
}

/** The three hit kinds of one target in a scored reply. */
export const hits = (score, target) => ({
  mention: score.named.includes(target), suggested: score.suggested.includes(target), first: score.first === target,
});

/** Wilson 95% interval for k of n, as [lo, hi] in 0..1 (null when n = 0). */
export function wilson(k, n, z = 1.959963984540054) {
  if (!n) return null;
  const p = k / n, d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
