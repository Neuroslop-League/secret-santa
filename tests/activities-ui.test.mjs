import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('taunt selections preserve zero-based choice positions and reject missing answers', async () => {
  const code = await readFile(new URL('../public/activities.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(code, context);
  const choose = values => vm.runInContext('readTauntAnswers', context)({get: key => values[key] ?? null});
  assert.deepEqual(Array.from(choose({'answer-0':'0','answer-1':'0','answer-2':'0'})), [0,0,0]);
  assert.deepEqual(Array.from(choose({'answer-0':'0','answer-1':'1','answer-2':'0'})), [0,1,0]);
  assert.equal(choose({'answer-0':'0','answer-2':'0'}), null);
  assert.equal(choose({'answer-0':'0','answer-1':'3','answer-2':'0'}), null);
});
