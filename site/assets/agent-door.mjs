const trigger = document.querySelector('.agent-open');
const panel = document.querySelector('#agent-panel');

// Without JavaScript, or if this module fails to load, the open non-modal panel stays readable: the inline
// head script only hides it on pages that can enhance it (a modal dialog and the :modal selector the panel's
// CSS needs), and the module tag's onerror reveals it again. A browser without both keeps the inline panel.
if (!trigger || typeof panel?.showModal !== 'function' || !CSS.supports('selector(:modal)')) {
  document.documentElement.classList.remove('agent-door-js');
} else {
  const prompt = panel.querySelector('textarea');
  const copy = panel.querySelector('.agent-copy');
  const status = panel.querySelector('[role="status"]');
  panel.removeAttribute('open');
  panel.querySelector('.agent-controls').hidden = false;
  trigger.hidden = false;
  let openedFromTrigger = false;
  trigger.addEventListener('click', () => {
    status.textContent = '';
    openedFromTrigger = true;
    panel.showModal();
    copy.focus();
  });
  // Move focus to the trigger only when the trigger opened the panel and, after the browser's own focus
  // restore, focus is left in the panel or on the page body; focus a script moved elsewhere stays where it is.
  panel.addEventListener('close', () => {
    const focusUnplaced = panel.contains(document.activeElement) || document.activeElement === document.body;
    if (openedFromTrigger && focusUnplaced) trigger.focus({ preventScroll: true });
    openedFromTrigger = false;
  });
  copy.addEventListener('click', async () => {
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
