import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { format } from 'node:util';

export function redact(text) {
  return String(text).replace(/\d{6,}:[A-Za-z0-9_-]{30,}/g, '[redacted]')
    .replace(/(["']?initData["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/(["']?Authorization["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|Bearer\s+[^\s,;]+|[^\s,;]+)/gi, '$1[redacted]');
}

export function createLogBuffer() {
  const entries = [];
  const append = (level, args) => {
    entries.push({ level, text: redact(format(...args)).slice(0, 300) });
    if (entries.length > 200) entries.shift();
  };
  return {
    error(...args) { append('error', args); },
    add(...args) { append('warn', args); },
    lastError() { return entries.findLast(entry => entry.level === 'error')?.text; },
    list() { return entries.map(entry => entry.text); },
    clear() { entries.length = 0; },
  };
}

export function createUpdateRequest(dataDir, now = Date.now) {
  let last = -Infinity;
  return userId => {
    if (now() - last < 60000 || existsSync(join(dataDir, '.update-request'))) return false;
    writeFileSync(join(dataDir, '.update-request'), /^\d+$/.test(String(userId)) ? String(userId) : '', { flag: 'wx', mode: 0o600 });
    last = now();
    return true;
  };
}
