import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decodeSessionReferenceUri,
  encodeSessionReferenceUri,
  formatSessionReferenceMention,
  parseSessionReferences,
  sessionReferencePlainText,
  sessionReferenceSegments,
} from '../../packages/protocol/src/session-reference.ts';

test('session reference URI round-trips any id', () => {
  for (const id of ['2f1c9a1e-7b52-4f58-b8a4-0e2d6a1b3c4d', '会话 id', 'a/b+c=']) {
    const uri = encodeSessionReferenceUri(id);
    assert.equal(decodeSessionReferenceUri(uri), id);
  }
});

test('session reference URI rejects non-canonical payloads', () => {
  assert.equal(decodeSessionReferenceUri('hermit-session:'), null);
  assert.equal(decodeSessionReferenceUri('hermit-session:not base64'), null);
  assert.equal(decodeSessionReferenceUri('dsh-session:abc'), null);
});

test('format escapes labels the grammar cannot carry literally', () => {
  const mention = formatSessionReferenceMention({ sessionId: 's1', label: 'a\\b]c' });
  assert.equal(mention, `@[a\\\\b\\]c](${encodeSessionReferenceUri('s1')})`);
  const [segment] = sessionReferenceSegments(mention);
  assert.deepEqual(segment, {
    kind: 'reference',
    raw: mention,
    sessionId: 's1',
    label: 'a\\b]c',
  });
});

test('an empty label falls back to the session id', () => {
  const mention = formatSessionReferenceMention({ sessionId: 's1', label: '   ' });
  const [first] = sessionReferenceSegments(mention);
  assert.equal(first?.kind, 'reference');
  assert.equal(first?.kind === 'reference' ? first.label : null, 's1');
});

test('segments keep surrounding text and ignore a malformed mention', () => {
  const good = formatSessionReferenceMention({ sessionId: 's1', label: '之前的会话' });
  const text = `看 ${good} 说了什么`;
  assert.deepEqual(
    sessionReferenceSegments(text).map((segment) => (segment.kind === 'text' ? segment.text : segment.label)),
    ['看 ', '之前的会话', ' 说了什么'],
  );
  const broken = '@[x](hermit-session:%)';
  assert.deepEqual(sessionReferenceSegments(broken), [{ kind: 'text', text: broken }]);
});

test('plain text and distinct references follow appearance order', () => {
  const a = formatSessionReferenceMention({ sessionId: 'a', label: 'A' });
  const b = formatSessionReferenceMention({ sessionId: 'b', label: 'B' });
  const text = `${a} 和 ${b}，再看 ${a}`;
  assert.equal(sessionReferencePlainText(text), '@A 和 @B，再看 @A');
  assert.deepEqual(parseSessionReferences(text), [
    { sessionId: 'a', label: 'A' },
    { sessionId: 'b', label: 'B' },
  ]);
});
