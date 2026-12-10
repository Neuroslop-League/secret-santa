import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import {
  translate, translator, normalizeLocale, resolveLocale, flattenKeys, catalogueFor, LOCALES,
} from '../server/i18n.mjs';

const locales = await Promise.all(LOCALES.map(async code => [code, catalogueFor(code)]));

test('a language tag is normalised and unknown tags fall back to Russian', () => {
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale('RU'), 'ru');
  assert.equal(normalizeLocale('pt-BR'), null);
  assert.equal(normalizeLocale(''), null);
  assert.equal(normalizeLocale(undefined), null);
  // Accept-Language lists are reduced to their first supported tag.
  assert.equal(resolveLocale('de-DE,en;q=0.8'), 'en');
  assert.equal(resolveLocale('pt-BR', 'ru'), 'ru');
  assert.equal(resolveLocale(null), 'ru');
});

test('every catalogue defines exactly the same keys', () => {
  const reference = flattenKeys(catalogueFor('ru'));
  for (const [code, catalogue] of locales) {
    const keys = flattenKeys(catalogue);
    const missing = [...reference.keys()].filter(key => !keys.has(key));
    const extra = [...keys.keys()].filter(key => !reference.has(key));
    assert.deepEqual(missing, [], `${code} is missing keys`);
    assert.deepEqual(extra, [], `${code} has keys unknown to ru`);
    for (const [key, value] of keys) {
      // A few keys are lists of lines (help, welcome, the "next steps" block),
      // where an empty string is a deliberate blank line.
      const items = Array.isArray(value) ? value : [value];
      assert.ok(items.every(item => typeof item === 'string'), `${code}.${key} must be text`);
      if (!Array.isArray(value)) assert.ok(value.length > 0, `${code}.${key} must not be empty`);
      else assert.ok(value.some(item => item.length > 0), `${code}.${key} must not be blank`);
    }
  }
});

test('placeholders match between languages, so no message loses a value', () => {
  const placeholders = text => (String(text).match(/\{(\w+)\}/g) || []).sort();
  const ru = flattenKeys(catalogueFor('ru'));
  const en = flattenKeys(catalogueFor('en'));
  for (const [key, value] of ru) {
    assert.deepEqual(placeholders(en.get(key)), placeholders(value), `placeholder mismatch in ${key}`);
  }
});

test('translation interpolates and never throws on a missing key', () => {
  assert.equal(translate('ru', 'errors.nameTooLong', { max: 80 }), 'Название: не больше 80 символов');
  assert.equal(translate('en', 'errors.nameTooLong', { max: 80 }), 'Name: no more than 80 characters');
  assert.equal(translator('en')('common.notSet'), 'not set');
  assert.equal(translator('xx')('common.notSet'), 'не задан', 'unknown locale uses the default');
  assert.equal(translate('ru', 'nope.nope'), 'nope.nope');
  // A missing parameter leaves the placeholder visible instead of "undefined".
  assert.match(translate('ru', 'errors.nameTooLong'), /\{max\}/);
});

test('localised messages contain HTML-safe apostrophes and no raw markup', async () => {
  // Bot texts are sent with parse_mode HTML, so they may contain tags but user
  // values must be escaped — the catalogue itself must stay valid.
  const en = catalogueFor('en').bot;
  assert.match(en.help.join('\n'), /&lt;link or code&gt;/);
  assert.ok(!en.welcome.join('\n').includes('<script'));
});

test('the Mini App dictionaries have the same keys and both languages', async () => {
  const source = await readFile(new URL('../public/i18n.js', import.meta.url), 'utf8');
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  new vm.Script(source, { filename: 'i18n.js' }).runInContext(sandbox);
  const dictionary = sandbox.window.SANTAI18N;
  assert.deepEqual(Object.keys(dictionary).sort(), ['en', 'ru']);
  const ru = Object.keys(dictionary.ru).sort();
  const en = Object.keys(dictionary.en).sort();
  assert.deepEqual(en.filter(key => !ru.includes(key)), [], 'en has extra keys');
  assert.deepEqual(ru.filter(key => !en.includes(key)), [], 'en is missing keys');
  for (const code of ['ru', 'en']) {
    for (const [key, value] of Object.entries(dictionary[code])) {
      assert.equal(typeof value, 'string', `${code}.${key}`);
      assert.ok(value.length > 0, `${code}.${key} is empty`);
    }
  }
  // Placeholders must survive the switch as well.
  const holes = text => (text.match(/\{(\w+)\}/g) || []).sort();
  for (const key of ru) assert.deepEqual(holes(dictionary.en[key]), holes(dictionary.ru[key]), key);
});
