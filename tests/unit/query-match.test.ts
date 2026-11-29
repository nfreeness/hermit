import assert from 'node:assert/strict';
import test from 'node:test';

import { matchPathQuery, matchTextQuery, parsePathListing } from '../../packages/protocol/src/search.ts';

test('a trailing slash names a folder to browse, not a search', () => {
  assert.equal(parsePathListing('web/src/'), 'web/src');
  assert.equal(parsePathListing('/'), '');
  assert.equal(parsePathListing('"my dir/"'), 'my dir');
  assert.equal(parsePathListing('web/src'), null);
  assert.equal(parsePathListing('web src/'), null);
});

test('a half-typed path segment still matches', () => {
  assert.notEqual(matchPathQuery('web/src/i', 'web/src/i18n/index.ts'), null);
  assert.notEqual(matchPathQuery('web/src/in', 'web/src/i18n/index.ts'), null);
  assert.notEqual(matchPathQuery('web/src/in', 'web/src/styles/index.css'), null);
});

test('spaced terms match in any order', () => {
  assert.notEqual(matchPathQuery('web src ind', 'web/src/index.ts'), null);
  assert.notEqual(matchPathQuery('ind web src', 'web/src/index.ts'), null);
  assert.equal(matchPathQuery('web src zzz', 'web/src/index.ts'), null);
});

test('a term matches a segment only from its start', () => {
  assert.notEqual(matchPathQuery('index', 'web/src/index.ts'), null);
  // `ind` inside a longer name or a scatter of letters is not a candidate.
  assert.equal(matchPathQuery('ind', 'web/src/components/FindBar.tsx'), null);
  assert.equal(matchPathQuery('ind', 'web/src/i-n-d-e-x.ts'), null);
  assert.equal(matchPathQuery('web src ind', 'web/src/components/FindBar.tsx'), null);
  assert.notEqual(matchPathQuery('web src ind', 'web/src/index.ts'), null);
});

test('a directory path beats the files inside it for its own name', () => {
  const dir = matchPathQuery('web/src', 'web/src');
  const file = matchPathQuery('web/src', 'web/src/index.ts');
  assert.ok((dir ?? 0) > (file ?? 0));
});

test('plain text matching accepts prose queries', () => {
  assert.notEqual(matchTextQuery('会话 实作', '会话引用功能与样式实作'), null);
  assert.notEqual(matchTextQuery('实作 会话', '会话引用功能与样式实作'), null);
  assert.equal(matchTextQuery('会话 不存在', '会话引用功能与样式实作'), null);
  assert.equal(matchTextQuery('', '任何'), 0);
});
