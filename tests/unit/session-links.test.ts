import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeSessionReferenceUri } from '../../packages/protocol/src/session-reference.ts';
import { remarkSessionReferenceMentions, sessionHrefTarget } from '../../web/src/utils/session-links.ts';

const ID = '8d99dae2-9176-4fe4-ae0c-ab89bb2c963d';

test('our own mention URI decodes to the session it names', () => {
  assert.deepEqual(sessionHrefTarget(encodeSessionReferenceUri(ID)), {
    kind: 'mention',
    sessionId: ID,
  });
  assert.equal(sessionHrefTarget('hermit-session:not-base64!'), null);
});

test('a plain session UUID after the scheme is a mention too', () => {
  assert.deepEqual(sessionHrefTarget(`hermit-session:${ID}`), {
    kind: 'mention',
    sessionId: ID,
  });
  assert.equal(sessionHrefTarget(`hermit-session:${ID}-extra`), null);
});

test('a session path is addressable relative or on a loopback host', () => {
  assert.deepEqual(sessionHrefTarget(`/session/${ID}`), { kind: 'route', sessionId: ID });
  assert.deepEqual(sessionHrefTarget(`/session/${ID}/`), { kind: 'route', sessionId: ID });
  assert.deepEqual(sessionHrefTarget(`/session/${ID}?token=abc`), { kind: 'route', sessionId: ID });
  assert.deepEqual(sessionHrefTarget(`http://localhost:5173/session/${ID}#local_1234`), {
    kind: 'route',
    sessionId: ID,
  });
  assert.deepEqual(sessionHrefTarget(`http://127.0.0.1:8898/session/${ID}`), { kind: 'route', sessionId: ID });
  assert.deepEqual(sessionHrefTarget(`http://[::1]:5174/session/${ID}`), { kind: 'route', sessionId: ID });
});

test('another origin or another path stays an ordinary link', () => {
  assert.equal(sessionHrefTarget(`https://example.com/session/${ID}`), null);
  assert.equal(sessionHrefTarget(`//example.com/session/${ID}`), null);
  assert.equal(sessionHrefTarget(`/projects/${ID}`), null);
  assert.equal(sessionHrefTarget('/session/not-a-uuid'), null);
  assert.equal(sessionHrefTarget('mailto:me@example.com'), null);
  assert.equal(sessionHrefTarget(''), null);
  assert.equal(sessionHrefTarget(undefined), null);
});

test('a fragment-only anchor is never a session address', () => {
  assert.deepEqual(sessionHrefTarget('#local_73734f3d-26c2-44b2-a94a-413fe00eda17'), { kind: 'anchor' });
});

test('markdown leaves no extra @ before a canonical mention', () => {
  const tree = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: '提及 @' },
          {
            type: 'link',
            url: encodeSessionReferenceUri(ID),
            children: [{ type: 'text', value: '标题' }],
          },
          { type: 'text', value: ' 结束' },
        ],
      },
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: '邮箱 a@' },
          { type: 'link', url: 'https://example.com', children: [{ type: 'text', value: 'example' }] },
        ],
      },
      { type: 'code', value: `@[标题](${encodeSessionReferenceUri(ID)})` },
    ],
  };
  remarkSessionReferenceMentions()(tree);
  const [mention, email, code] = tree.children as Array<{ children?: Array<{ value?: string }>; value?: string }>;
  assert.equal(mention?.children?.[0]?.value, '提及 ');
  assert.equal(email?.children?.[0]?.value, '邮箱 a@');
  assert.equal(code?.value, `@[标题](${encodeSessionReferenceUri(ID)})`);
});
