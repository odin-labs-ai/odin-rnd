const trigger = document.querySelector('.agent-open');
const panel = document.querySelector('#agent-panel');

// Without JavaScript, or if this module fails to load, the open non-modal panel stays readable: the inline
// head script only hides it on pages that can enhance it (a modal dialog and the :modal selector the panel's
// CSS needs), and the module tag's onerror reveals it again. A browser without both keeps the inline panel.
if (!trigger || typeof panel?.showModal !== 'function' || !CSS.supports('selector(:modal)')) {
  document.documentElement.classList.remove('agent-door-js');
} else {
  const statuses = panel.querySelectorAll('[role="status"]');
  const clear = () => { for (const status of statuses) status.textContent = ''; };
  panel.removeAttribute('open');
  for (const controls of panel.querySelectorAll('.agent-controls')) controls.hidden = false;
  trigger.hidden = false;
  let openedFromTrigger = false;
  trigger.addEventListener('click', () => {
    clear();
    openedFromTrigger = true;
    panel.showModal();
    // The Copy button of the open choice; with both closed the browser's own focus (the first choice) stands.
    panel.querySelector('details[open] .agent-copy')?.focus();
  });
  // Move focus to the trigger only when the trigger opened the panel and, after the browser's own focus
  // restore, focus is left in the panel or on the page body; focus a script moved elsewhere stays where it is.
  panel.addEventListener('close', () => {
    const focusUnplaced = panel.contains(document.activeElement) || document.activeElement === document.body;
    if (openedFromTrigger && focusUnplaced) trigger.focus({ preventScroll: true });
    openedFromTrigger = false;
  });
  // Each choice has its own prompt, Copy button and status line.
  for (const choice of panel.querySelectorAll('details')) {
    const prompt = choice.querySelector('textarea');
    const status = choice.querySelector('[role="status"]');
    choice.querySelector('.agent-copy').addEventListener('click', async () => {
      clear();
      try {
        await navigator.clipboard.writeText(prompt.value);
        status.textContent = 'Copied';
      } catch {
        prompt.focus();
        prompt.select();
        status.textContent = 'Text selected. Copy it with your device’s copy command.';
      }
    });
  }
}
