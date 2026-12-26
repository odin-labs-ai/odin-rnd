// Lab 05's journal check, in the browser: the rule scripts/rogue_tamper.py applies, by hand and in CI. A row's hash is
// the SHA-256 of the row without its hash, as Python's json.dumps writes it (sorted keys, ", " and ": " between
// parts, non-ASCII kept); a row's prev is the hash held by the row above; the first row's is 64 zeros. No DOM here:
// scripts/lab-rogue-play.test.mjs runs it in Node against every published case.
const ZERO = '0'.repeat(64);
const HASH = /^s[0-9a-f]{64}$/; // as read() tags it
// A string that never closes is taken whole, so it is not scanned again from every quote in it; JSON.parse refuses it.
const TOKENS = /"(?:[^"\\]|\\[^])*(?:"|\\?$)|NaN|-?Infinity|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

// JSON.parse turns 1793100004.0 into 1793100004, and the row's hash covers the ".0". So every string is tagged "s" and
// every number becomes a string tagged "n" that keeps its own text; JSON.parse then does the reading. It reads the row
// as typed first, because tagging would turn a bare number used as a name into valid JSON. Python's json also reads and
// writes NaN and Infinity, which JSON.parse refuses, so that first reading sees a 0 in their place.
const read = text => {
  if (/[\r\n]/.test(text)) throw new SyntaxError('a journal row is one line');
  JSON.parse(text.replace(TOKENS, t => (/^(NaN|-?Infinity)$/.test(t) ? '0' : t)));
  return JSON.parse(text.replace(TOKENS, t => {
    if (t[0] === '"') return `"s${t.slice(1)}`;
    if (/^-?\d{4301}\d*$/.test(t)) throw new SyntaxError('Python reads no whole number of more than 4300 digits');
    return `"n${t}"`;
  }));
};

/** A number's text as Python writes the same value: a float keeps its point, a whole number has none. */
function pythonNumber(text) {
  if (/[NI]/.test(text)) return text;
  if (!/[.eE]/.test(text)) return String(BigInt(text));
  const value = Number(text), size = Math.abs(value);
  if (size === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  if (size === Infinity) return String(value);
  if (size < 1e-4 || size >= 1e16) return value.toExponential().replace(/e([+-])(\d)$/, (_, sign, digit) => `e${sign}0${digit}`);
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

/** Python sorts names by code point; JavaScript's own sort goes by UTF-16 unit, which puts an emoji before U+E000. */
function byCodePoint(a, b) {
  const left = [...a], right = [...b];
  const at = left.findIndex((char, i) => char !== right[i]);
  if (at < 0) return left.length - right.length;
  return at < right.length ? left[at].codePointAt() - right[at].codePointAt() : 1;
}

function write(value) {
  if (typeof value === 'string') {
    if (value[0] === 'n') return pythonNumber(value.slice(1));
    if (/\p{Surrogate}/u.test(value)) throw new SyntaxError('half a character has no UTF-8, so no hash');
    return JSON.stringify(value.slice(1));
  }
  if (value === null || typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return `[${value.map(write).join(', ')}]`;
  return `{${Object.keys(value).sort(byCodePoint).map(key => `${write(key)}: ${write(value[key])}`).join(', ')}}`;
}

const withoutHash = row => {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new SyntaxError('a journal row is an object');
  const { shash, ...body } = row;
  return write(body);
};
export async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The published journal, one text per row. */
export const journalLines = text => text.split('\n').filter(line => line.trim());

/**
 * Every row checked: its own hash worked out again, and its link to the row above. `head` is the last row's hash. A row
 * that cannot be read is a finding; a browser that cannot hash is not one, so that error is thrown.
 */
export async function checkJournal(lines) {
  const result = [];
  let above = `s${ZERO}`;
  for (const [i, line] of lines.entries()) {
    let row, body;
    try {
      row = read(line);
      body = withoutHash(row);
    } catch {
      result.push({ position: i + 1, n: null, ownHash: 'UNREADABLE', prevLink: 'BROKEN' });
      above = null;
      continue;
    }
    const own = `s${await sha256(body)}`;
    result.push({ position: i + 1, n: Number(String(row.sn).slice(1)), ownHash: own === row.shash ? 'OK' : 'MISMATCH', prevLink: above !== null && row.sprev === above ? 'OK' : 'BROKEN' });
    above = typeof row.shash === 'string' && HASH.test(row.shash) ? row.shash : null; // no hash, nothing for the next row to name
  }
  return { result, head: above === null || !lines.length ? null : above.slice(1) };
}

/** One published tampered copy, made again from the published journal: [{ n, text }], n being the row's own number. */
export async function tamperedCopy(lines, cases, id) {
  const flip = cases.find(c => c.id === 'byte-flip');
  const rows = cases.find(c => c.id === id).result.map(({ n }) => ({ n, text: lines[n - 1] }));
  if (id !== 'byte-flip' && id !== 'rewrite-chain') return rows;
  const at = rows.findIndex(row => row.n === flip.row);
  rows[at].text = rows[at].text.replace(JSON.stringify(flip.before), () => JSON.stringify(flip.after));
  if (id === 'byte-flip') return rows;
  let above = at ? read(rows[at - 1].text).shash.slice(1) : ZERO;
  for (const row of rows.slice(at)) {
    row.text = row.text.replace(/"prev": "[0-9a-f]{64}"/, () => `"prev": "${above}"`);
    above = await sha256(withoutHash(read(row.text)));
    row.text = row.text.replace(/"hash": "[0-9a-f]{64}"/, () => `"hash": "${above}"`);
  }
  return rows;
}

const faults = ({ position, ownHash, prevLink }, i, all) => (ownHash === 'UNREADABLE' ? ['it can no longer be read as a row'] : [
  ...(ownHash === 'OK' ? [] : ['its words no longer match its own hash']),
  ...(prevLink === 'OK' ? [] : [position === 1 ? 'it does not start from the 64 zeros a first row names'
    : all[i - 1].ownHash === 'UNREADABLE' ? 'the row above cannot be read, so its link to that row cannot be checked' : 'it does not name the hash of the row above']),
]).join(', and ');

/**
 * What the page says of a checked journal: `rows`, why each row fails ('' when it passes), whether the change is
 * `caught`, the `status` sentences and the `head` line. `numbers` are the rows' own numbers, `head` the published last
 * hash, and `changed` whether any text differs from the published journal.
 */
export function journalWords({ result, head }, { numbers, head: published, changed }) {
  const rows = result.map(faults);
  const failed = rows.filter(Boolean).length, same = head === published, unread = result.at(-1)?.ownHash === 'UNREADABLE';
  // The first 12 characters, unless two different hashes share them.
  const shown = hash => (!same && head?.slice(0, 12) === published.slice(0, 12) ? hash : `${hash.slice(0, 12)}…`);
  return {
    rows,
    caught: failed > 0 || !same,
    status: [
      `${rows.length - failed} of ${rows.length} rows OK.`,
      ...rows.flatMap((why, i) => (why ? [`Row ${numbers[i]} fails: ${why}.`] : [])),
      unread ? 'The last row cannot be read, so its hash cannot be checked.' : same ? 'The last hash is the one we published.' : 'The last hash is not the one we published, so this is not our journal.',
      ...(changed && same && !failed ? ['The text differs from ours, but every row reads as the same data, so the check still passes.'] : []),
    ].join(' '),
    head: `Last hash here: ${head ? shown(head) : unread ? 'cannot be read' : 'none'}. Published: ${shown(published)}.`,
  };
}

/** Slow work overtaken by a newer act must not land: each call starts one, and returns whether it is still the newest. */
export function newest() {
  let last = 0;
  return () => {
    const mine = ++last;
    return () => mine === last;
  };
}
