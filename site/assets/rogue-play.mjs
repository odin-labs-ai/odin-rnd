// Lab 05's "Play it back" (the markup is renderPlay in scripts/lab-rogue.mjs, every word of the two runs in it read from
// the published record). Two parts:
//   - the two recorded runs are native <details>, readable without this file; here each one plays back step by step when
//     it is opened, unless the visitor asked for less motion;
//   - the journal the visitor may edit: the published journal.jsonl, checked again in this browser on every change
//     (rogue-journal.mjs) and compared with the published head in tamper.json. Nothing is sent or saved.
import { checkJournal, journalLines, tamperedCopy } from './rogue-journal.mjs';

const BEAT = 700;
const make = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

function playBack(lane) {
  const beats = [...lane.querySelectorAll('[data-beat]')];
  const said = lane.querySelector('[data-said]');
  let timer;
  // A closed run keeps its steps waiting, so opening it never shows the end for a moment first.
  const wait = waiting => beats.forEach(beat => beat.classList.toggle('is-waiting', waiting));
  wait(!lane.open);
  lane.addEventListener('toggle', () => {
    clearTimeout(timer);
    const still = lane.open && matchMedia('(prefers-reduced-motion: reduce)').matches;
    wait(!still);
    said.textContent = '';
    const next = i => {
      beats[i].classList.remove('is-waiting');
      if (i + 1 < beats.length) timer = setTimeout(next, BEAT, i + 1);
      else said.textContent = beats[i].textContent;
    };
    if (lane.open) next(still ? beats.length - 1 : 0);
  });
}

const rowName = row => `${row.act}: ${row.step ?? row.verdict}`;
const faults = ({ ownHash, prevLink }) => (ownHash === 'UNREADABLE' ? ['it can no longer be read as a row'] : [
  ...(ownHash === 'OK' ? [] : ['its words no longer match its own hash']),
  ...(prevLink === 'OK' ? [] : ['it does not name the hash of the row above']),
]);

async function openJournal(box) {
  const find = name => box.querySelector(`[data-journal-${name}]`);
  const [list, status, change, headLine] = ['rows', 'status', 'change', 'head'].map(find);
  const file = async name => {
    const response = await fetch(new URL(`../data/labs/rogue/${name}`, import.meta.url));
    if (!response.ok) throw new Error(`${name}: ${response.status}`);
    return response.text();
  };
  const [journal, tamper] = await Promise.all([file('journal.jsonl'), file('tamper.json').then(JSON.parse)]);
  const lines = journalLines(journal);
  const names = lines.map(line => rowName(JSON.parse(line)));
  const flip = tamper.cases.find(c => c.id === 'byte-flip');
  let rows, checks = 0;

  const check = async () => {
    const run = ++checks;
    const { result, head } = await checkJournal(rows.map(row => row.field.value));
    if (run !== checks) return; // a later change is already being checked
    const failed = result.map((r, i) => ({ row: rows[i], why: faults(r) })).filter(({ row, why }) => {
      row.verdict.textContent = why.length ? `Fails: ${why.join(', and ')}` : 'OK';
      row.item.classList.toggle('is-failing', why.length > 0);
      return why.length;
    });
    const same = head === tamper.head;
    const changed = rows.map(row => row.field.value).join('\n') !== lines.join('\n');
    box.classList.toggle('is-caught', failed.length > 0 || !same);
    status.textContent = [
      `${rows.length - failed.length} of ${rows.length} rows OK.`,
      ...failed.map(({ row, why }) => `Row ${row.n} fails: ${why.join(', and ')}.`),
      same ? 'The last hash is the one we published.' : 'The last hash is not the one we published, so this is not our journal.',
      ...(changed && same && !failed.length ? ['You changed how a row is typed, not what it says, so the check still passes.'] : []),
    ].join(' ');
    headLine.textContent = `Last hash here: ${head ? head.slice(0, 12) : 'none'}. Published: ${tamper.head.slice(0, 12)}.`;
  };

  const show = (copy, words = []) => {
    rows = copy.map(({ n, text }) => {
      const id = `rogue-row-${n}`;
      const verdict = make('strong', { className: 'rogue-row-verdict' });
      const field = make('textarea', { id, value: text, rows: 9, spellcheck: false, autocapitalize: 'off', autocomplete: 'off' });
      field.setAttribute('autocorrect', 'off');
      field.addEventListener('input', check);
      const mark = make('span', { textContent: '+' });
      mark.setAttribute('aria-hidden', 'true');
      const item = make('li', {}, make('details', { open: n === flip.row },
        make('summary', {}, make('b', { textContent: `Row ${n} · ${names[n - 1]}` }), verdict, mark),
        make('label', { htmlFor: id, textContent: `Row ${n} of the journal. Change any character:` }), field));
      return { n, field, verdict, item };
    });
    list.replaceChildren(...rows.map(row => row.item));
    change.replaceChildren(...words);
    return check();
  };
  const published = () => show(lines.map((text, i) => ({ n: i + 1, text })));

  for (const button of box.querySelectorAll('[data-try]')) {
    button.addEventListener('click', async () => {
      const { id, did } = tamper.cases.find(c => c.id === button.dataset.try);
      const words = [`${did[0].toUpperCase()}${did.slice(1)}.`];
      if (id === flip.id || id === 'rewrite-chain') words.push(' ', make('code', { textContent: flip.before }), ' became ', make('code', { textContent: flip.after }), '.');
      await show(await tamperedCopy(lines, tamper.cases, id), words);
    });
  }
  find('undo').addEventListener('click', published);
  await published();
  if (box.matches('.is-caught')) throw new Error('the published journal does not pass, so there is nothing to compare with');
  find('fallback').hidden = true;
  find('tool').hidden = false;
}

document.querySelectorAll('[data-replay]').forEach(playBack);
for (const box of document.querySelectorAll('[data-journal]')) {
  // Without the files or the browser's own SHA-256 (it needs a secure address) the written fallback stays.
  openJournal(box).catch(() => {});
}
