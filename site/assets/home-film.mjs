const trigger = document.querySelector('.watch-film');
const entrance = document.querySelector('.film-entrance');
const filmSrc = entrance?.dataset.filmSrc;
// Narrow screens (the home.css phone breakpoint) play a 1280x720 copy of the same film, about half the bytes. The
// choice is made once, when the background is created.
const phoneSrc = entrance?.dataset.filmPhoneSrc;
const narrow = window.matchMedia('(max-width: 800px)');
// A visitor who asks to save data (the Save-Data client hint, or prefers-reduced-data where a browser supports it) gets
// the still, and the background film only when they press Play: nothing of the film is downloaded until then.
const saveData = globalThis.navigator?.connection?.saveData === true || window.matchMedia('(prefers-reduced-data: reduce)').matches === true;
const player = document.querySelector('.home-film-player');
const video = player?.querySelector('video');
const still = document.querySelector('.film-still');
const motion = document.querySelector('.film-motion');
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');

let background;
// The <source> of a film created while stopped: attached only when Play is pressed (see updateBackground).
let heldSource;
let stopped = saveData;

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
      heldSource = undefined;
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
    if (stopped) {
      motion.hidden = false;
      // A film that is not playing (save-data, or paused before a reduced-motion change) loads nothing until Play: its
      // <source> is held back, so the video has no film URL to fetch, and preload asks for nothing as well.
      background.preload = 'none';
    }
    background.poster = still.currentSrc || still.src;
    const source = document.createElement('source');
    source.type = 'video/mp4';
    source.src = phoneSrc && narrow.matches === true ? phoneSrc : filmSrc;
    if (stopped) heldSource = source;
    else background.append(source);
    // A film that cannot be fetched fires 'error' on its <source>, not on the video. Then there is no film to pause:
    // drop the button and bring the link back, leaving the still. (On save-data the button shows before any film has
    // played, so without this it would offer to pause a film that never started.)
    const film = background;
    source.addEventListener('error', () => {
      if (film !== background) return;
      motion.hidden = true;
      showTrigger(true);
    });
    background.addEventListener('playing', event => {
      if (event.target !== background) return;
      motion.hidden = false;
      hideTriggerWhenUnfocused();
    });
    // Buffering ('waiting') keeps the row as it is; only a real pause or an error brings the link back.
    background.addEventListener('pause', event => {
      if (event.target === background) showTrigger(true);
    });
    // An error on the video itself (a decode or network failure, even after it played) also leaves no film to pause:
    // drop the button too, as for a source that cannot be fetched. Only for the current film, not one already replaced.
    background.addEventListener('error', event => {
      if (event.target !== background) return;
      motion.hidden = true;
      showTrigger(true);
    });
    still.after(background);
  }
  if (stopped || document.hidden || player?.open) {
    background.pause();
  } else {
    if (heldSource) {
      background.append(heldSource);
      heldSource = undefined;
    }
    background.play().catch(() => {});
  }
}

if (saveData && motion) motion.textContent = 'Play background film';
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
