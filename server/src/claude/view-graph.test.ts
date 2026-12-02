import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveView } from './view.js';
import { buildViewGraph } from './parser.js';

/**
 * The boundary's compaction accounting is read by `appendViewRow`, not by the
 * view resolver's callers; a rename or a missed field would silently turn the
 * fragment detection back off. This goes through the real graph builder.
 */
test('a leading compact boundary reaches the view with its dropped-token accounting', () => {
  const graph = buildViewGraph([
    {
      line: 1,
      row: {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'b1',
        parentUuid: null,
        timestamp: '2026-12-01T12:25:45.472Z',
        compactMetadata: {
          cumulativeDroppedTokens: 678363,
          preservedSegment: { headUuid: 'u1', anchorUuid: 'u1', tailUuid: 'a1' },
        },
      },
    },
    { line: 2, row: { type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'before' } } },
    { line: 3, row: { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: 'reply' } } },
    { line: 4, row: { type: 'user', uuid: 'u2', parentUuid: 'b1', message: { content: 'after' } } },
    { line: 5, row: { type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: { content: 'answer' } } },
  ]);

  const view = resolveView(graph);
  assert.equal(view.historyTruncated, true);
});
