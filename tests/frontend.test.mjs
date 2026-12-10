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

test('the Mini App ships a language switch wired to both dictionaries', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  // i18n.js must load before app.js, and both must be deferred local scripts.
  const scripts = [...html.matchAll(/<script defer src="([^"]+)"><\/script>/g)].map(match => match[1]);
  assert.deepEqual(scripts, ['/snow.js', '/i18n.js', '/activities.js', '/app.js']);
  assert.match(html, /id="settings-open"/);
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /data-lang="ru"/);
  assert.match(app, /data-lang="en"/);
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.settings-languages/);
  assert.match(css, /aria-pressed="true"/);
});

// A tiny DOM stub: enough for the app to boot far enough to render a screen.
async function runApp() {
  const calls = { fetched: [], rendered: [] };
  const elements = new Map();
  const makeElement = id => ({
    id, textContent: '', innerHTML: '', hidden: true, disabled: false, dataset: {}, value: '',
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    setAttribute(name, value) { this[name] = value; },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
  });
  const root = makeElement('app');
  const notice = makeElement('notice');
  const switchButton = (lang) => ({ dataset: { lang }, setAttribute() {}, });
  for (const id of ['settings-open', 'brand-title', 'brand-tagline', 'footer-text']) elements.set(id, makeElement(id));
  const document = {
    title: '', documentElement: { lang: '' },
    getElementById: id => (id === 'app' ? root : id === 'notice' ? notice : (elements.get(id) ?? null)),
    querySelectorAll: () => [switchButton('ru'), switchButton('en')],
    addEventListener() {},
  };
  const storage = new Map();
  const sandbox = {
    console, document,
    window: {
      // Assigning these properties must work like on window.
      location: { search: '?lang=en' },
      scrollTo() {},
      confirm: () => true,
      localStorage: {
        getItem: key => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
      },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
    },
    navigator: { language: 'en-GB' },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
    location: { search: '?lang=en' },
    URLSearchParams, URL,
    fetch: async (url, options = {}) => {
      calls.fetched.push({ url, method: options.method || 'GET' });
      if (url.startsWith('/api/me')) {
        return { ok: true, json: async () => ({ id: 1, first_name: 'Ann', username: 'ann', language: 'ru', languages: ['ru', 'en'] }) };
      }
      if (url.startsWith('/api/groups') && (options.method || 'GET') === 'GET') {
        return { ok: true, json: async () => [{ id: 7, name: 'Winter', started: false }] };
      }
      return { ok: false, json: async () => ({ error: 'Nope' }) };
    },
    setTimeout, clearTimeout, Promise, Date, Math, String, Number, Object, Array, JSON, Error, RegExp,
  };
  sandbox.window.window = sandbox.window;
  sandbox.window.document = document;
  sandbox.window.fetch = sandbox.fetch;
  sandbox.globalThis = sandbox;
  // The Telegram SDK is absent on purpose: the app must still work in a browser.
  const i18n = await readFile(new URL('../public/i18n.js', import.meta.url), 'utf8');
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const context = vm.createContext(sandbox);
  vm.runInContext(i18n, context, { filename: 'i18n.js' });
  vm.runInContext(app, context, { filename: 'app.js' });
  // Let the async init() chain run to completion.
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  return { calls, root, document, sandbox, storage, context, elements };
}

test('the app boots in a browser without Telegram and detects the language', async () => {
  const scene = await runApp();
  assert.equal(scene.document.documentElement.lang, 'en', '?lang=en wins');
  assert.equal(scene.document.title, 'Secret Santa');
  // Without initData the app explains how to open it, in the detected language.
  assert.match(scene.root.innerHTML, /Open the app through the Telegram bot/);
  assert.equal(scene.calls.fetched.length, 0, 'no API call is made without Telegram');
});


test('settings shows both languages and keeps profile draft when returning', async () => {
  const scene = await runApp();
  const name = {value:'Draft name'}, wish = {value:'Draft wish'};
  scene.elements.set('profile-name', name); scene.elements.set('profile-wish', wish);
  vm.runInContext("currentScreen = async () => { document.getElementById('profile-name').value = 'old'; document.getElementById('profile-wish').value = 'old'; }", scene.context);
  scene.elements.set('settings-back', { addEventListener(type, fn) { this.handler = fn; } });
  scene.elements.get('settings-open').listeners.click();
  assert.match(scene.root.innerHTML, /data-lang="ru"/);
  assert.match(scene.root.innerHTML, /data-lang="en"/);
  await scene.elements.get('settings-back').handler();
  assert.equal(name.value, 'Draft name'); assert.equal(wish.value, 'Draft wish');
});

test('language persists only after server confirms it', async () => {
  const scene = await runApp();
  vm.runInContext("me = {id: 1, language: 'en'}", scene.context);
  scene.sandbox.fetch = async () => ({ok:false,json:async()=>({error:'offline'})});
  await assert.rejects(vm.runInContext("setLanguage('ru')", scene.context));
  assert.equal(scene.document.documentElement.lang, 'en');
  assert.equal(scene.storage.get('santa-lang'), undefined);
  scene.sandbox.fetch = async () => ({ok:true,json:async()=>({language:'ru'})});
  await vm.runInContext("setLanguage('ru')", scene.context);
  assert.equal(scene.document.documentElement.lang, 'ru');
  assert.equal(scene.storage.get('santa-lang'), 'ru');
});

test('settings preserves a new game name', async () => {
  const scene = await runApp();
  const name = {value: 'Winter friends'};
  scene.elements.set('group-name', name);
  scene.elements.set('settings-back', { addEventListener(type, fn) { this.handler = fn; } });
  vm.runInContext("currentScreen = async () => { document.getElementById('group-name').value = ''; }", scene.context);
  scene.elements.get('settings-open').listeners.click();
  await scene.elements.get('settings-back').handler();
  assert.equal(name.value, 'Winter friends');
});
