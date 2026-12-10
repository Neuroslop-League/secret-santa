#!/usr/bin/env node
// Create a consistent online snapshot of the Secret Santa SQLite database.
//
// Usage: node scripts/db-snapshot.mjs <source.sqlite> <target.sqlite>
//
// VACUUM INTO writes a transactionally consistent copy, including data that is
// still only present in the -wal file, without stopping the running service and
// without copying the -wal/-shm files themselves.
import { DatabaseSync } from 'node:sqlite';
import { access, rm } from 'node:fs/promises';

const [source, target] = process.argv.slice(2);
if (!source || !target) {
  console.error('Usage: db-snapshot.mjs <source.sqlite> <target.sqlite>');
  process.exit(2);
}

try {
  await access(source);
} catch {
  console.error(`Database not found: ${source}`);
  process.exit(1);
}

// VACUUM INTO refuses to overwrite, and a stale partial file would be worse
// than a failed backup.
await rm(target, { force: true });

const db = new DatabaseSync(source, { timeout: 5000 });
try {
  db.exec('PRAGMA busy_timeout = 5000');
  db.prepare('VACUUM INTO ?').run(target);
  const check = db.prepare('PRAGMA integrity_check').get();
  const verdict = check ? Object.values(check)[0] : 'unknown';
  if (verdict !== 'ok') {
    console.error(`Integrity check failed: ${verdict}`);
    process.exit(1);
  }
} finally {
  db.close();
}
console.log(target);
