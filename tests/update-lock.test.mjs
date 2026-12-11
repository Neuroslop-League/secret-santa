import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('update request is consumed only after a successful update lock', async () => {
  const script=await readFile(new URL('../scripts/secret-santa-update.sh',import.meta.url),'utf8');
  const lock=script.indexOf('acquire_lock /run/secret-santa.lock');
  const check=script.indexOf('[ -f "$DATA_DIR/.update-request" ]');
  const remove=script.indexOf('rm -f -- "$DATA_DIR/.update-request"');
  assert.ok(lock >= 0 && check > lock && remove > check, 'busy lock exits before checking or deleting the marker');
  const helper=await readFile(new URL('../deploy/lib.sh',import.meta.url),'utf8');
  assert.match(helper,/flock -n 9\s*\|\|\s*die/);
});
