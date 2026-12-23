import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('the background follows its own source, visibility, motion preference and pause control without a player trigger', () => {
  const reduced = new EventTarget();
  const document = new EventTarget();
  const motion = new EventTarget();
  class Image {
    src = 'still.webp';
    after(video) { this.video = video; }
  }
  class Video extends EventTarget {
    setAttribute() {}
    append(source) { this.source = source; }
    play() { this.paused = false; this.dispatchEvent(new Event('playing')); return Promise.resolve(); }
    pause() { this.paused = true; }
    replaceChildren() { this.source = null; }
    load() {}
    remove() { this.removed = true; }
  }
  const still = new Image();
  const elements = { '.film-entrance': { dataset: { filmSrc: 'background.mp4' } }, '.film-still': still, '.film-motion': motion };
  document.querySelector = selector => elements[selector] ?? null;
  document.createElement = tag => tag === 'video' ? new Video() : new EventTarget();
  runInNewContext(readFileSync('site/assets/home-film.mjs', 'utf8'), {
    document, window: { matchMedia: () => reduced }, HTMLImageElement: Image,
  });
  const video = still.video;
  assert.equal(video.source.src, 'background.mp4');
  assert.equal(video.paused, false);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(video.paused, true);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(video.paused, false);
  motion.dispatchEvent(new Event('click'));
  assert.equal(video.paused, true);
  reduced.matches = true;
  reduced.dispatchEvent(new Event('change'));
  assert.ok(video.removed && motion.hidden);
  reduced.matches = false;
  reduced.dispatchEvent(new Event('change'));
  assert.notEqual(video, still.video);
  assert.ok(still.video.paused);
  motion.dispatchEvent(new Event('click'));
  assert.equal(still.video.paused, false);
});

test('the "Watch the film" link keeps its place, is never hidden while it has focus, and buffering does not hide or show it', () => {
  const document = new EventTarget();
  const motion = new EventTarget();
  const reduced = new EventTarget();
  class Image { src = 'still.webp'; after(video) { this.video = video; } }
  class Video extends EventTarget {
    paused = true;
    setAttribute() {}
    append() {}
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    replaceChildren() {}
    load() {}
    remove() {}
  }
  const trigger = new EventTarget();
  trigger.hidden = false;
  trigger.style = { visibility: '' };
  const shown = () => trigger.style.visibility === '';
  const still = new Image();
  const elements = { '.watch-film': trigger, '.film-entrance': { dataset: { filmSrc: 'background.mp4' } }, '.film-still': still, '.film-motion': motion };
  document.querySelector = selector => elements[selector] ?? null;
  document.createElement = tag => tag === 'video' ? new Video() : new EventTarget();
  document.activeElement = trigger;
  runInNewContext(readFileSync('site/assets/home-film.mjs', 'utf8'), {
    document, window: { matchMedia: () => reduced }, HTMLImageElement: Image,
  });
  const video = still.video;
  video.dispatchEvent(new Event('playing'));
  assert.ok(shown(), 'focused link stays visible when the film starts');
  trigger.dispatchEvent(new Event('blur'));
  assert.ok(shown(), 'a blur that leaves the link focused (the window lost focus) does not hide it');
  document.activeElement = null;
  trigger.dispatchEvent(new Event('blur'));
  assert.equal(trigger.style.visibility, 'hidden', 'hidden once focus leaves while the film plays');
  assert.equal(trigger.hidden, false, 'hiding keeps the link in the layout, so nothing moves');
  video.dispatchEvent(new Event('waiting'));
  assert.ok(!shown(), 'buffering does not bring the link back');
  video.dispatchEvent(new Event('pause'));
  assert.ok(shown(), 'a real pause brings it back');
  video.dispatchEvent(new Event('playing'));
  assert.ok(!shown(), 'an unfocused link hides when the film plays');
  video.dispatchEvent(new Event('pause'));
  document.activeElement = trigger;
  video.play();
  video.dispatchEvent(new Event('playing'));
  video.pause();
  video.dispatchEvent(new Event('pause'));
  document.activeElement = null;
  trigger.dispatchEvent(new Event('blur'));
  assert.ok(shown(), 'focus leaving while the film is paused does not hide the link');
  video.play();
  video.dispatchEvent(new Event('playing'));
  assert.ok(!shown());
  reduced.matches = true;
  reduced.dispatchEvent(new Event('change'));
  assert.ok(shown(), 'reduced motion brings the link back');
  assert.equal(trigger.hidden, false);
});

// One run of home-film.mjs with matchMedia answered per query and an optional navigator, returning the background video.
function background({ narrow = false, saveData = false, reducedData = false } = {}) {
  const document = new EventTarget();
  const motion = new EventTarget();
  motion.hidden = true;
  motion.textContent = 'Pause background film';
  class Image { src = 'still.webp'; after(video) { this.video = video; } }
  class Video extends EventTarget {
    paused = true;
    setAttribute() {}
    append(source) { this.source = source; }
    play() { this.paused = false; this.played = true; return Promise.resolve(); }
    pause() { this.paused = true; }
    replaceChildren() {}
    load() {}
    remove() { this.removed = true; }
  }
  const still = new Image();
  const elements = { '.film-entrance': { dataset: { filmSrc: 'film-1080.mp4', filmPhoneSrc: 'film-720.mp4' } }, '.film-still': still, '.film-motion': motion };
  document.querySelector = selector => elements[selector] ?? null;
  document.createElement = tag => tag === 'video' ? new Video() : new EventTarget();
  const queries = { '(max-width: 800px)': narrow, '(prefers-reduced-motion: reduce)': false, '(prefers-reduced-data: reduce)': reducedData };
  const matchMedia = query => { assert.ok(query in queries, `unexpected media query ${query}`); return Object.assign(new EventTarget(), { matches: queries[query] }); };
  runInNewContext(readFileSync('site/assets/home-film.mjs', 'utf8'), {
    document, window: { matchMedia }, HTMLImageElement: Image, ...(saveData ? { navigator: { connection: { saveData: true } } } : {}),
  });
  return { video: still.video, motion, still };
}

test('a narrow screen plays the 1280x720 phone copy, a wide screen the full film, and both autoplay', () => {
  const phone = background({ narrow: true });
  assert.equal(phone.video.source.src, 'film-720.mp4');
  assert.equal(phone.video.paused, false);
  const wide = background({ narrow: false });
  assert.equal(wide.video.source.src, 'film-1080.mp4');
  assert.equal(wide.video.paused, false);
  assert.notEqual(wide.video.preload, 'none');
});

test('a visitor who asks to save data gets the still and attaches no film source until Play', () => {
  for (const ask of [{ saveData: true }, { reducedData: true }]) {
    const { video, motion } = background({ narrow: true, ...ask });
    assert.equal(video.paused, true, JSON.stringify(ask));
    assert.equal(video.autoplay, false);
    assert.equal(video.preload, 'none', 'nothing of the film is fetched');
    assert.equal(video.played, undefined, 'play() was never called');
    assert.equal(motion.hidden, false);
    assert.equal(motion.textContent, 'Play background film');
    assert.equal(video.source, undefined, 'no <source>, so no film URL, is attached before Play');
    motion.dispatchEvent(new Event('click'));
    assert.equal(video.paused, false, 'Play starts the film');
    assert.equal(motion.textContent, 'Pause background film');
    assert.equal(video.source.src, 'film-720.mp4');
  }
});

test('a background film that cannot be fetched drops the pause button and leaves the still', () => {
  for (const ask of [{ saveData: true }, {}]) {
    const { video, motion, still } = background({ narrow: true, ...ask });
    if (ask.saveData) motion.dispatchEvent(new Event('click'));
    else video.dispatchEvent(new Event('playing'));
    assert.equal(motion.hidden, false, JSON.stringify(ask));
    video.source.dispatchEvent(new Event('error'));
    assert.equal(motion.hidden, true, 'no button offers to pause a film that is not there');
    assert.equal(video.removed, undefined, 'the video, posted with the still, is not removed');
    assert.equal(still.src, 'still.webp', 'the still stays as it is');
    assert.equal(video.poster, 'still.webp', 'the video still shows the still as its poster');
  }
});

test('a video error after the film played drops the pause button', () => {
  const { video, motion } = background({ narrow: true });
  video.dispatchEvent(new Event('playing'));
  assert.equal(motion.hidden, false);
  video.dispatchEvent(new Event('error'));
  assert.equal(motion.hidden, true, 'no button offers to pause a film that failed');
});

// The hero title sits on the film in white. On a phone the film is cropped to its bright middle and the bottom gradient
// has faded out above the title, so without a scrim the title fell to under 1:1 against the bright chain link (the
// BEFORE measurement, 2026-12-06 in a browser, per pixel behind each word, 50 frames). With the soft scrim behind the
// h1 the title measured 3:1 or more where it was measured (see DESIGN.md). This test does not measure contrast: it only
// pins the scrim declarations that were measured.
test('the title scrim declarations are present', () => {
  const css = readFileSync('site/assets/home.css', 'utf8');
  assert.equal(css.split('#floor .film-intro h1::before').length - 1, 2, 'home.css has exactly two scrim rules: the base and the phone one');
  const rule = /#floor \.film-intro h1::before \{([^}]*)\}/.exec(css);
  assert.ok(rule, 'the title has a ::before scrim');
  const body = rule[1].replace(/\s+/g, ' ');
  for (const part of ['content: ""', 'position: absolute', 'z-index: -1', 'inset: -.5em -.55em -.4em', 'filter: blur(.28em)', 'pointer-events: none', 'background: rgb(5 9 7 / 60%)'])
    assert.ok(body.includes(part), `the scrim keeps ${part}`);
  assert.match(css, /#floor \.film-intro h1 \{ position: relative; width: fit-content; \}/, 'the h1 shrinks to its text, so the scrim follows the title');
  const phone = css.slice(css.indexOf('@media (max-width: 800px) {'));
  assert.match(phone.slice(0, phone.indexOf('\n}')), /#floor \.film-intro h1::before \{ background: rgb\(5 9 7 \/ 70%\); \}/, 'phones get the darker scrim');
  assert.match(css, /\.film-entrance::after \{\s*content: "";\s*z-index: -1;\s*background: linear-gradient\(90deg, rgb\(5 9 7 \/ 72%\), rgb\(5 9 7 \/ 22%\) 46%, transparent 70%\);/, 'the film\'s own gradient is unchanged');
});

// Found in a browser on 2026-12-23 with the longer title: at 320 px the pause button covered the title's first line, and
// the title scrim made phone pages scroll sideways by 1 to 3 px. This test does not lay the page out: it only pins the
// declarations that fixed both, and the title sizes the contrast was measured at.
test('the declarations that keep the title clear of the pause button and the page from scrolling sideways are present', () => {
  const css = readFileSync('site/assets/home.css', 'utf8');
  const phoneAt = css.indexOf('@media (max-width: 800px) {');
  const wide = css.slice(0, phoneAt), phone = css.slice(phoneAt, css.indexOf('\n}', phoneAt));
  assert.match(wide, /#floor \.film-entrance \{[^}]*overflow-x: clip;/, 'the hero clips the scrim at the side');
  assert.match(wide, /#floor \.film-intro h1 \{[^}]*font: 600 clamp\(48px, 5\.2vw, 96px\)\/\.95 /, 'the measured wide title size');
  assert.match(phone, /#floor \.film-intro h1 \{ font-size: clamp\(40px, 11\.5vw, 64px\); \}/, 'the measured phone title size');
  const top = Number(/#floor \.film-entrance \{[^}]*padding-block: (\d+)px /.exec(phone)?.[1]);
  const button = /\.film-motion \{[^}]*top: (\d+)px;[^}]*min-height: (\d+)px;/.exec(css);
  assert.ok(button, 'the pause button has a top and a height in px');
  assert.ok(top >= Number(button[1]) + Number(button[2]), 'on phones the title starts below the pause button');
});
