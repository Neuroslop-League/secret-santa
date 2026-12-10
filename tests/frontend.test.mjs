import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// The Mini App has no build step and no browser test runner here, so the snow
// script is executed in a sandbox with a canvas stub. This catches syntax and
// runtime errors, verifies that flakes are drawn, and that the animation can be
// paused for users who prefer reduced motion.
async function runSnow({ reducedMotion = false } = {}) {
  const source = await readFile(new URL('../public/snow.js', import.meta.url), 'utf8');
  const calls = { arc: 0, fill: 0, clear: 0, frames: 0 };
  const listeners = {};
  const canvas = {
    width: 0, height: 0, style: {},
    getContext: () => ({
      setTransform() {},
      clearRect() { calls.clear += 1; },
      beginPath() {},
      arc() { calls.arc += 1; },
      fill() { calls.fill += 1; },
      set fillStyle(value) { calls.lastFill = value; },
    }),
  };
  const media = {
    matches: reducedMotion,
    addEventListener: (type, fn) => { listeners[`media:${type}`] = fn; },
  };
  let rafCallback = null;
  const sandbox = {
    window: {
      innerWidth: 390, innerHeight: 844, devicePixelRatio: 2,
      matchMedia: () => media,
      addEventListener: (type, fn) => { listeners[`window:${type}`] = fn; },
    },
    document: {
      hidden: false,
      getElementById: id => (id === 'snow' ? canvas : null),
      addEventListener: (type, fn) => { listeners[`document:${type}`] = fn; },
    },
    requestAnimationFrame: fn => { rafCallback = fn; return 1; },
    cancelAnimationFrame: () => { rafCallback = null; },
    Math, console,
  };
  sandbox.window.requestAnimationFrame = sandbox.requestAnimationFrame;
  vm.createContext(sandbox);
  new vm.Script(source, { filename: 'snow.js' }).runInContext(sandbox);

  // Drive a few frames: the script schedules itself through requestAnimationFrame.
  const step = (count) => {
    for (let i = 0; i < count; i += 1) {
      const fn = rafCallback;
      if (!fn) return false;
      rafCallback = null;
      calls.frames += 1;
      fn(i * 16);
    }
    return true;
  };
  return { calls, canvas, listeners, step, reduced: media, document: sandbox.document };
}

test('snowfall renders flakes and keeps animating', async () => {
  const scene = await runSnow();
  // Canvas is sized for the device pixel ratio.
  assert.equal(scene.canvas.width, 780);
  assert.equal(scene.canvas.height, 1688);
  assert.ok(scene.step(5), 'the animation schedules the next frame');
  assert.ok(scene.calls.frames >= 5);
  assert.ok(scene.calls.arc > 100, 'flakes are drawn every frame');
  assert.match(scene.calls.lastFill, /^rgba\(255,255,255,/);
});

test('snowfall pauses while the tab is hidden and for reduced motion', async () => {
  const scene = await runSnow();
  scene.step(2);
  // Hiding the tab stops the loop; showing it again resumes.
  scene.document.hidden = true;
  scene.listeners['document:visibilitychange']();
  const before = scene.calls.frames;
  scene.step(1);
  assert.equal(scene.calls.frames, before, 'no frame is drawn while hidden');

  const calm = await runSnow({ reducedMotion: true });
  assert.equal(calm.step(2), false, 'reduced motion never starts the loop');
  assert.ok(before > 0);

  // Switching the preference on later pauses an already running scene.
  const toggled = await runSnow();
  toggled.step(1);
  toggled.reduced.matches = true;
  toggled.listeners['media:change']();
  assert.equal(toggled.step(1), false, 'the loop stops when reduced motion turns on');
});

test('the page loads the snow script and a canvas layer', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<canvas id="snow" aria-hidden="true"><\/canvas>/);
  assert.match(html, /<script defer src="\/snow\.js"><\/script>/);
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /#snow\{position:fixed/);
  assert.match(css, /pointer-events:none/);
});
