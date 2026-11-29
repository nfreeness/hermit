import assert from 'node:assert/strict';
import test from 'node:test';
import { pairUrlFor, parsePairSearch, shouldAutoSubmit } from '../../web/src/pair-link.ts';

const SECRET = 'Zx3Qr9mK1pLw8TnB4vYc6H';

test('a scanned link yields both the code and the secret', () => {
  assert.deepEqual(parsePairSearch(`?code=123456&k=${SECRET}`), {
    code: '123456',
    secret: SECRET,
  });
});

test('the code must be exactly six digits, the secret is not guessed', () => {
  // A separator or extra characters make it a bad link, not a code to clean.
  assert.deepEqual(parsePairSearch('?code=123-456'), { code: '', secret: null });
  assert.deepEqual(parsePairSearch('?code=ab123456'), { code: '', secret: null });
  assert.deepEqual(parsePairSearch('?code=1234567'), { code: '', secret: null });
  assert.deepEqual(parsePairSearch('?code=123456&k=short'), {
    code: '123456',
    secret: null,
  });
  assert.deepEqual(parsePairSearch(''), { code: '', secret: null });
});

test('a QR code carries the secret and never a bare code on a public entry', () => {
  assert.equal(
    pairUrlFor('https://box.tail0.ts.net', { code: '123456', secret: SECRET }),
    `https://box.tail0.ts.net/pair?code=123456&k=${SECRET}`,
  );
  assert.equal(
    pairUrlFor('https://box.tail0.ts.net:8443/', { code: '123456', secret: SECRET }),
    `https://box.tail0.ts.net:8443/pair?code=123456&k=${SECRET}`,
  );
  // Without a public entry there is no secret; the six-digit flow still works.
  assert.equal(pairUrlFor('http://100.64.0.10:8787', { code: '123456' }), 'http://100.64.0.10:8787/pair?code=123456');
  assert.equal(pairUrlFor(undefined, { code: '123456', secret: SECRET }), null);
  assert.equal(pairUrlFor('https://box.tail0.ts.net', null), null);
});

test('a scanned secret auto-submits even when a key already exists', () => {
  assert.equal(shouldAutoSubmit({ code: '123456', secret: SECRET, alreadyConnected: true }), true);
  // A typed six-digit code with an existing key waits for a click: taking it
  // would silently replace this browser's token.
  assert.equal(shouldAutoSubmit({ code: '123456', secret: null, alreadyConnected: true }), false);
  assert.equal(shouldAutoSubmit({ code: '123456', secret: null, alreadyConnected: false }), true);
  assert.equal(shouldAutoSubmit({ code: '12345', secret: SECRET, alreadyConnected: false }), false);
});
