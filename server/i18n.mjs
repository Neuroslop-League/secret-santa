// Localisation: one catalogue per language, looked up by dotted key.
//
// Every user-facing string the server produces (bot replies, notifications,
// API errors, mini-game errors) lives in server/locales/<tag>.mjs. Code refers
// to keys only, so a missing translation is a test failure rather than a
// Russian string leaking into an English interface.
import ru from './locales/ru.mjs';
import en from './locales/en.mjs';

export const DEFAULT_LOCALE = 'ru';
export const LOCALES = Object.freeze(['ru', 'en']);
const catalogues = Object.freeze({ ru, en });

// Telegram sends language_code as "en", "ru", sometimes "en-US"; the API may
// receive an Accept-Language list. Both are reduced to a supported base tag.
export function normalizeLocale(value) {
  if (typeof value !== 'string') return null;
  const first = value.split(',')[0].trim().toLowerCase().replace(/_/g, '-');
  if (!first) return null;
  const base = first.split('-')[0];
  if (LOCALES.includes(first)) return first;
  return LOCALES.includes(base) ? base : null;
}

// resolveLocale(...candidates) — the first supported candidate wins. A candidate
// may itself be an Accept-Language list ("de-DE,en;q=0.8"), in which case its
// first supported entry is used rather than skipping the header entirely.
export function resolveLocale(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    for (const part of candidate.split(',')) {
      const locale = normalizeLocale(part.split(';')[0].trim());
      if (locale) return locale;
    }
  }
  return DEFAULT_LOCALE;
}

function lookup(catalogue, key) {
  return String(key).split('.').reduce(
    (node, part) => (node && typeof node === 'object' ? node[part] : undefined),
    catalogue,
  );
}

function interpolate(value, params) {
  const fill = text => String(text).replace(/\{(\w+)\}/g, (whole, name) => (
    params && params[name] !== undefined && params[name] !== null ? String(params[name]) : whole
  ));
  if (Array.isArray(value)) return value.map(fill);
  return typeof value === 'string' ? fill(value) : value;
}

// translate(locale, key, params) — falls back to the default language, then to
// the key itself, so a typo is visible instead of silently empty.
export function translate(locale, key, params) {
  const chosen = normalizeLocale(locale) || DEFAULT_LOCALE;
  const value = lookup(catalogues[chosen], key) ?? lookup(catalogues[DEFAULT_LOCALE], key);
  return value === undefined ? String(key) : interpolate(value, params);
}

// translator(locale) -> t(key, params); what the bot and API use per request.
export function translator(locale) {
  const chosen = normalizeLocale(locale) || DEFAULT_LOCALE;
  return (key, params) => translate(chosen, key, params);
}

// flattenKeys('a.b') — used by tests to prove both catalogues stay in sync.
export function flattenKeys(object, prefix = '', out = new Map()) {
  for (const [key, value] of Object.entries(object)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) flattenKeys(value, full, out);
    else out.set(full, value);
  }
  return out;
}

export function catalogueFor(locale) {
  return catalogues[normalizeLocale(locale) || DEFAULT_LOCALE];
}
