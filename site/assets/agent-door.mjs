const trigger = document.querySelector('.agent-open');
const panel = document.querySelector('#agent-panel');

// The open, non-modal panel is readable before enhancement and if the module fails to load.
if (trigger && typeof panel?.showModal === 'function') {
  const prompt = panel.querySelector('textarea');
  const copy = panel.querySelector('.agent-copy');
  const status = panel.querySelector('[role="status"]');
  panel.removeAttribute('open');
  panel.querySelector('.agent-controls').hidden = false;
  trigger.hidden = false;
  trigger.addEventListener('click', () => {
    status.textContent = '';
    panel.showModal();
    copy.focus();
  });
  panel.addEventListener('close', () => {
    trigger.focus({ preventScroll: true });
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
