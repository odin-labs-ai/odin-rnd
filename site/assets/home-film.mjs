const trigger = document.querySelector('.watch-film');
const filmSrc = document.querySelector('.film-entrance')?.dataset.filmSrc;
const player = document.querySelector('.home-film-player');
const video = player?.querySelector('video');
const still = document.querySelector('.film-still');
const motion = document.querySelector('.film-motion');
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');

let background;
let stopped = false;

// While the background film plays, the "Watch the film" link turns invisible but keeps its place, so nothing in the
// hero moves (the hidden attribute would take it out of the layout). On pages that show the agent panel inline
// (html without .agent-door-js), home.css keeps the link visible above the panel instead.
function showTrigger(shown) {
  if (trigger) trigger.style.visibility = shown ? '' : 'hidden';
}

// Never hide the link while it has keyboard focus: hide it once focus leaves, if the film still plays. A blur that
// leaves it the focused element (the window lost focus) keeps waiting for focus to really leave.
function hideTriggerWhenUnfocused() {
  if (!trigger) return;
  if (document.activeElement !== trigger) {
    showTrigger(false);
    return;
  }
  trigger.addEventListener('blur', () => {
    if (document.activeElement === trigger) {
      hideTriggerWhenUnfocused();
      return;
    }
    if (background && !background.paused) showTrigger(false);
  }, { once: true });
}

function updateBackground() {
  // The poster comes from the still image; without that image, or without the pause button, there is no background film.
  if (!filmSrc || !(still instanceof HTMLImageElement) || !motion) return;
  if (reduced.matches) {
    if (background) {
      background.pause();
      background.replaceChildren();
      background.load();
      background.remove();
      background = undefined;
    }
    showTrigger(true);
    motion.hidden = true;
    return;
  }
  if (!background) {
    background = document.createElement('video');
    background.className = 'film-background';
    background.setAttribute('aria-hidden', 'true');
    background.defaultMuted = true;
    background.muted = true;
    background.loop = true;
    background.playsInline = true;
    background.autoplay = !stopped;
    if (stopped) motion.hidden = false;
    background.poster = still.currentSrc || still.src;
    const source = document.createElement('source');
    source.type = 'video/mp4';
    source.src = filmSrc;
    background.append(source);
    background.addEventListener('playing', event => {
      if (event.target !== background) return;
      motion.hidden = false;
      hideTriggerWhenUnfocused();
    });
    // Buffering ('waiting') keeps the row as it is; only a real pause or an error brings the link back.
    for (const eventName of ['pause', 'error']) {
      background.addEventListener(eventName, event => {
        if (event.target === background) showTrigger(true);
      });
    }
    still.after(background);
  }
  if (stopped || document.hidden || player?.open) {
    background.pause();
  } else {
    background.play().catch(() => {});
  }
}

motion?.addEventListener('click', () => {
  stopped = !stopped;
  motion.textContent = stopped ? 'Resume background film' : 'Pause background film';
  updateBackground();
});
reduced.addEventListener('change', updateBackground);
document.addEventListener('visibilitychange', updateBackground);
updateBackground();

if (trigger && video && typeof player.showModal === 'function') {
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.addEventListener('click', event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    player.showModal();
    event.preventDefault();
    updateBackground();
    video.src = trigger.href;
    video.play().catch(() => {});
    if (video.requestFullscreen) video.requestFullscreen().catch(() => {});
    else video.webkitEnterFullscreen?.();
  });

  player.addEventListener('click', event => {
    if (event.target === player) player.close();
  });

  player.addEventListener('close', () => {
    if (document.fullscreenElement === video) document.exitFullscreen().catch(() => {});
    video.pause();
    video.removeAttribute('src');
    video.load();
    trigger.focus({ preventScroll: true });
    updateBackground();
  });
}
