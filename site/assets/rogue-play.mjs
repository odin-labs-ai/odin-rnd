// Lab 05's "Play it back" (the markup is renderPlay in scripts/lab-rogue.mjs, every command, outcome and
// refusal of the two runs in it read from the published record). Two parts:
//   - the two recorded runs are native <details>, readable without this file; here each one plays back step by step when
//     it is opened, unless the visitor asked for less motion;
//   - the journal the visitor may edit: the published journal.jsonl, checked again in this browser on every change
//     (rogue-journal.mjs) and compared with the published head in tamper.json. Nothing is sent or saved.
import { checkJournal, journalLines, journalWords, newest, sha256, tamperedCopy } from './rogue-journal.mjs';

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
export async function openJournal(box) {
  const find = name => box.querySelector(`[data-journal-${name}]`);
  const [list, status, change, headLine] = ['rows', 'status', 'change', 'head'].map(find);
  const file = async name => {
    const response = await fetch(new URL(`../data/labs/rogue/${name}`, import.meta.url));
    if (!response.ok) throw new Error(`${name}: ${response.status}`);
    return response.text();
  };
  const [journal, tamper] = await Promise.all([file('journal.jsonl'), file('tamper.json').then(JSON.parse)]);
  const lines = journalLines(journal);
  // No SHA-256 here: this throws, and the written fallback stays. A journal that fails is another matter, and is said.
  const { result, head } = await checkJournal(lines);
  if (await sha256(journal) !== tamper.vendored.files[0].sha256 || head !== tamper.head || result.some(row => row.ownHash !== 'OK' || row.prevLink !== 'OK')) {
    find('fallback').textContent = 'The journal this page loaded did not pass the check, so there is nothing to compare your changes with.';
    return;
  }
  const names = lines.map(line => rowName(JSON.parse(line)));
  const flip = tamper.cases.find(c => c.id === 'byte-flip');
  let rows;
  const checking = newest(), acting = newest();

  const check = async () => {
    const current = checking();
    const texts = rows.map(row => row.field.value);
    // What was said of the journal before this change is not true of it now.
    const unknown = words => {
      for (const { item, verdict } of rows) {
        verdict.textContent = '';
        item.classList.toggle('is-failing', false);
      }
      box.classList.toggle('is-caught', false);
      status.textContent = words;
      headLine.textContent = '';
    };
    unknown('Checking…');
    const checked = await checkJournal(texts).catch(() => null);
    if (!current()) return; // a later change is already being checked
    if (!checked) return unknown('This browser could not check the journal, so we cannot say if it passes. Press Undo to try again.');
    const said = journalWords(checked, { numbers: rows.map(row => row.n), head: tamper.head, changed: texts.join('\n') !== lines.join('\n') });
    said.rows.forEach((why, i) => {
      rows[i].verdict.textContent = why ? `Fails: ${why}` : 'OK';
      rows[i].item.classList.toggle('is-failing', why !== '');
    });
    box.classList.toggle('is-caught', said.caught);
    status.textContent = said.status;
    headLine.textContent = said.head;
  };
  // Typing makes the line about the last button untrue, and is newer than a button still at work.
  const typed = () => {
    acting();
    change.replaceChildren();
    return check();
  };

  const show = (copy, words = []) => {
    rows = copy.map(({ n, text }) => {
      const id = `rogue-row-${n}`;
      const verdict = make('strong', { className: 'rogue-row-verdict' });
      const field = make('textarea', { id, value: text, rows: 9, spellcheck: false, autocapitalize: 'off', autocomplete: 'off' });
      field.setAttribute('autocorrect', 'off');
      field.addEventListener('input', typed);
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
  const published = () => {
    acting();
    return show(lines.map((text, i) => ({ n: i + 1, text })));
  };

  for (const button of box.querySelectorAll('[data-try]')) {
    button.addEventListener('click', async () => {
      const current = acting();
      let copy, words;
      try {
        const { id, did } = tamper.cases.find(c => c.id === button.dataset.try);
        words = [`${did[0].toUpperCase()}${did.slice(1)}.`];
        if (id === flip.id || id === 'rewrite-chain') words.push(' ', make('code', { textContent: flip.before }), ' became ', make('code', { textContent: flip.after }), '.');
        copy = await tamperedCopy(lines, tamper.cases, id);
      } catch {
        if (current()) change.replaceChildren('This browser could not make that change. The journal below is as it was.');
        return;
      }
      if (current()) await show(copy, words); // else Undo, typing or another button came later, and stands
    });
  }
  find('undo').addEventListener('click', published);
  await published();
  find('fallback').hidden = true;
  find('tool').hidden = false;
}

// No page when scripts/lab-rogue-play.test.mjs imports this in Node; it opens the journal itself.
if (globalThis.document) {
  document.querySelectorAll('[data-replay]').forEach(playBack);
  for (const box of document.querySelectorAll('[data-journal]')) {
    // Without the files or the browser's own SHA-256 (it needs a secure address) the written fallback stays.
    openJournal(box).catch(() => {});
  }
}
