const trigger = document.querySelector('.agent-open');
const panel = document.querySelector('#agent-panel');

// Without JavaScript, or if this module fails to load, the open non-modal panel stays readable: the inline
// head script only hides it on pages that can enhance it (a modal dialog and the :modal selector the panel's
// CSS needs), and the module tag's onerror reveals it again. A browser without both keeps the inline panel.
if (!trigger || typeof panel?.showModal !== 'function' || !CSS.supports('selector(:modal)')) {
  document.documentElement.classList.remove('agent-door-js');
} else {
  const statuses = panel.querySelectorAll('[role="status"]');
  let acts = 0; // pressing Copy, and opening or closing the panel or a choice, each count; only a copy that is still the newest may report
  const clear = () => { for (const status of statuses) status.textContent = ''; };
  panel.removeAttribute('open');
  for (const controls of panel.querySelectorAll('.agent-controls')) controls.hidden = false;
  trigger.hidden = false;
  let openedFromTrigger = false;
  trigger.addEventListener('click', () => {
    acts++;
    clear();
    openedFromTrigger = true;
    panel.showModal();
    panel.scrollTop = 0;
    // The Copy button of the open choice, or that choice's heading when its prompt pushes Copy out of view, so the
    // panel opens at its top. With both closed the browser's own focus (the first choice) stands.
    const copy = panel.querySelector('details[open] .agent-copy');
    const copyShows = copy && copy.getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom;
    (copyShows ? copy : panel.querySelector('details[open] > summary'))?.focus();
  });
  // Move focus to the trigger only when the trigger opened the panel and, after the browser's own focus
  // restore, focus is left in the panel or on the page body; focus a script moved elsewhere stays where it is.
  panel.addEventListener('close', () => {
    acts++;
    const focusUnplaced = panel.contains(document.activeElement) || document.activeElement === document.body;
    if (openedFromTrigger && focusUnplaced) trigger.focus({ preventScroll: true });
    openedFromTrigger = false;
  });
  // Each choice has its own prompt, Copy button and status line.
  for (const choice of panel.querySelectorAll('details')) {
    const prompt = choice.querySelector('textarea');
    const status = choice.querySelector('[role="status"]');
    // The click comes at once; the toggle event later, but also when find-in-page opens a choice without a click.
    const moved = () => { acts++; clear(); };
    choice.querySelector('summary').addEventListener('click', moved);
    choice.addEventListener('toggle', moved);
    choice.querySelector('.agent-copy').addEventListener('click', async () => {
      const mine = ++acts, current = () => mine === acts && panel.open && choice.open;
      clear();
      try {
        await navigator.clipboard.writeText(prompt.value);
        if (current()) status.textContent = 'Copied';
      } catch {
        if (!current()) return;
        // The prompt can be taller than a phone: keep the page still, then show the message that says what to do.
        prompt.focus({ preventScroll: true });
        prompt.select();
        status.textContent = 'Text selected. Copy it with your device’s copy command.';
        status.scrollIntoView({ block: 'nearest' });
      }
    });
  }
}
