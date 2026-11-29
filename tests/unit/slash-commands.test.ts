import assert from 'node:assert/strict';
import test from 'node:test';

import { visibleSlashCommands } from '../../web/src/utils/slashCommands.ts';

test('skills stay even when their name matches a hidden entry', () => {
  const visible = visibleSlashCommands([{ name: 'clear' }, { name: 'verify', description: 'check' }]);
  assert.deepEqual(
    visible.map((command) => command.name),
    ['clear', 'verify'],
  );
});

test('built-ins the GUI already answers are hidden, unknown ones stay', () => {
  const visible = visibleSlashCommands([
    { name: 'clear', source: 'builtin' },
    { name: '/model', source: 'builtin' },
    { name: 'compact', source: 'builtin' },
    { name: 'brand-new-command', source: 'builtin' },
  ]);
  assert.deepEqual(
    visible.map((command) => command.name),
    ['compact', 'brand-new-command'],
  );
});
