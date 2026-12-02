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
  document.createElement = tag => tag === 'video' ? new Video() : {};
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
  document.createElement = tag => tag === 'video' ? new Video() : {};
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
