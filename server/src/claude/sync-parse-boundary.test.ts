import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Executable parser boundary.
 *
 * Transcript reads outside the injected/typed ports must stay visible: this
 * scans production server sources (not tests) for synchronous parser entry
 * calls and compares them with the reviewed baseline. Adding a new direct
 * parse call — even in an already-listed file — fails here until the call is
 * moved behind a port or this baseline is deliberately changed.
 */
const serverSrc = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const entries = ['parseSessionFile', 'parseForIndex', 'readCodexRollout'] as const;
const baseline: Record<string, number> = {
  'claude/store.ts': 1, // Claude detail read port (summary/mode use the read-model projection)
  'claude/subagents.ts': 1, // subagent transcript rows
  'agent/index-parse.ts': 1, // worker/index parse entry
  'codex/control.ts': 1, // Codex writer-lock rollout state probe
  'codex/rollout/transcript.ts': 1, // Codex detail read port
  'codex/subagents.ts': 1, // Codex subagent rows
  'transcript/interactive-core.ts': 2, // worker-side Codex detail + fork-plan rollout parse
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

const counts: Record<string, number> = {};
for (const file of sourceFiles(serverSrc)) {
  const relative = path.relative(serverSrc, file).split(path.sep).join('/');
  const text = fs.readFileSync(file, 'utf8');
  for (const entry of entries) {
    const definition = new RegExp(`\\b(?:export\\s+)?(?:function|const)\\s+${entry}\\b`);
    if (definition.test(text)) continue; // parser module that defines the entry
    const pattern = new RegExp(`\\b${entry}\\s*\\(`, 'g');
    const count = text.match(pattern)?.length ?? 0;
    if (count > 0) counts[relative] = (counts[relative] ?? 0) + count;
  }
}

test('synchronous parser entry calls match the reviewed allowlist exactly', () => {
  assert.deepEqual(counts, baseline);
});
