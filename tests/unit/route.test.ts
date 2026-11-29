import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionIdFromPath, viewFromPath } from '../../web/src/utils/route.ts';

test('every shell view has a path, including settings', () => {
  assert.equal(viewFromPath('/settings'), 'settings');
  assert.equal(viewFromPath('/costs/'), 'costs');
  assert.equal(viewFromPath('/extensions'), 'extensions');
  assert.equal(viewFromPath('/remote'), 'remote');
  assert.equal(viewFromPath('/session/abc'), null);
  assert.equal(viewFromPath('/'), null);
});

test('session ids come from the path, not the query', () => {
  assert.equal(sessionIdFromPath('/session/abc'), 'abc');
  assert.equal(sessionIdFromPath('/session/a%20b'), 'a b');
  assert.equal(sessionIdFromPath('/session/'), null);
  assert.equal(sessionIdFromPath('/session/a/b'), null);
  assert.equal(sessionIdFromPath('/'), null);
});
