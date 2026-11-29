import assert from 'node:assert/strict';
import test from 'node:test';
import { cascadeBounds, clampBounds, sessionIdFromUrl } from '../../desktop/electron/windowGeometry.ts';

test('session ids are read from the path, not the query or token', () => {
  assert.equal(sessionIdFromUrl('http://127.0.0.1:8787/session/abc-123?token=x'), 'abc-123');
  assert.equal(sessionIdFromUrl('http://127.0.0.1:8787/session/a%2Fb'), null);
  assert.equal(sessionIdFromUrl('http://127.0.0.1:8787/session/'), null);
  assert.equal(sessionIdFromUrl('http://127.0.0.1:8787/'), null);
  assert.equal(sessionIdFromUrl('not a url'), null);
});

test('remembered bounds stay inside the work area and above the window minimum', () => {
  const workArea = { x: -1920, y: 25, width: 1920, height: 1055 };
  const bounds = clampBounds({ x: -3000, y: -100, width: 3000, height: 200 }, workArea);
  assert.deepEqual(bounds, { x: -1920, y: 25, width: 1920, height: 600 });
  const tiny = clampBounds({ x: 0, y: 0, width: 300, height: 200 }, workArea);
  assert.deepEqual(tiny, { x: -720, y: 25, width: 720, height: 600 });
});

test('a cascaded window steps down and wraps inside the work area', () => {
  const workArea = { x: 0, y: 0, width: 1440, height: 900 };
  const source = { x: 100, y: 100, width: 1000, height: 700 };
  assert.deepEqual(cascadeBounds(source, workArea, 0), {
    x: 128,
    y: 128,
    width: 1000,
    height: 700,
  });
  // The eighth step wraps instead of walking off the display.
  const wrapped = cascadeBounds(source, workArea, 8);
  assert.equal(wrapped.x, 128);
  assert.equal(wrapped.y, 128);
  // A large window is clamped to the work area, not the source display.
  const large = cascadeBounds({ x: 0, y: 0, width: 4000, height: 4000 }, workArea, 1);
  assert.deepEqual(large, { x: 0, y: 0, width: 1440, height: 900 });
});

test('without a source window the new one is centred', () => {
  assert.deepEqual(cascadeBounds(null, { x: 0, y: 0, width: 1440, height: 900 }, 0), {
    x: 80,
    y: 30,
    width: 1280,
    height: 840,
  });
});
