#!/usr/bin/env node
/**
 * Ratchet for the server interaction boundary guard
 * (`server/src/interactivity-boundary.test.ts`).
 *
 * The guard's reviewed allowlists live in the same file as the test, so a PR
 * could add an exemption and still pass. This check reads the guard from the
 * trusted base commit and the candidate worktree and only permits tightening:
 *
 * - reviewed sync sink exemptions may be removed or have lower counts, never
 *   added or raised;
 * - boundary helper exemptions may be removed, never added;
 * - hot request/broadcast roots may be added, never removed;
 * - the guard test file and its core test titles must still exist.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const GUARD_RELATIVE_PATH = 'server/src/interactivity-boundary.test.ts';

const REQUIRED_TEST_TITLES = [
  'direct synchronous fs/SQLite/process sink census matches the reviewed allowlist',
  'hot request and broadcast roots have no reachable synchronous fs/SQLite/process sinks',
];

function evaluate(node) {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return evaluate(node.expression);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    return -evaluate(node.operand);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map((element) => evaluate(element));
  if (ts.isObjectLiteralExpression(node)) {
    const result = {};
    for (const property of node.properties) {
      if (ts.isPropertyAssignment(property)) {
        const name =
          ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
            ? property.name.text
            : evaluate(property.name);
        result[name] = evaluate(property.initializer);
      } else if (ts.isShorthandPropertyAssignment(property)) {
        result[property.name.text] = property.name.text;
      } else {
        throw new Error(`unsupported object property kind ${ts.SyntaxKind[property.kind]}`);
      }
    }
    return result;
  }
  throw new Error(`unsupported AST node ${ts.SyntaxKind[node.kind]}`);
}

function findVariable(sourceFile, name) {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer) {
        return declaration;
      }
    }
  }
  return undefined;
}

function sourceOutsideAllowlists(sourceFile, sourceText, declarations) {
  // Replace each allowlisted declaration with a placeholder so the rest of the
  // guard (detection APIs, test bodies, assertions) must match base exactly.
  const ranges = declarations
    .map((declaration) => [declaration.getStart(sourceFile), declaration.getEnd()])
    .sort((a, b) => b[0] - a[0]);
  let locked = sourceText;
  for (const [start, end] of ranges) locked = `${locked.slice(0, start)}__ALLOWLIST__${locked.slice(end)}`;
  return locked.replace(/\r\n/g, '\n');
}

/** Extract the guard's allowlists from its TypeScript source. */
export function extractInteractivityGuard(sourceText) {
  const sourceFile = ts.createSourceFile(
    'interactivity-boundary.test.ts',
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const reviewedDeclaration = findVariable(sourceFile, 'REVIEWED_SINKS');
  const boundaryDeclaration = findVariable(sourceFile, 'BOUNDARY');
  const hotDeclaration = findVariable(sourceFile, 'HOT_IDS');
  if (!reviewedDeclaration || !boundaryDeclaration || !hotDeclaration) {
    throw new Error('guard allowlist declarations not found');
  }
  const reviewedSinks = evaluate(reviewedDeclaration.initializer);
  const boundary = evaluate(boundaryDeclaration.initializer);
  const hotIds = evaluate(hotDeclaration.initializer);
  if (!reviewedSinks || typeof reviewedSinks !== 'object' || Array.isArray(reviewedSinks)) {
    throw new Error('REVIEWED_SINKS not found');
  }
  if (!boundary || typeof boundary !== 'object' || Array.isArray(boundary)) {
    throw new Error('BOUNDARY not found');
  }
  if (!Array.isArray(hotIds)) throw new Error('HOT_IDS not found');
  return {
    reviewedSinks,
    boundaryIds: Object.keys(boundary).sort(),
    hotIds: hotIds.map(String),
    sourceText,
    lockedSource: sourceOutsideAllowlists(sourceFile, sourceText, [
      reviewedDeclaration,
      boundaryDeclaration,
      hotDeclaration,
    ]),
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Compare candidate guard allowlists against the trusted base; tightening only. */
export function compareInteractivityBaselines(base, candidate) {
  const failures = [];
  if (base.lockedSource !== candidate.lockedSource) {
    failures.push('guard test logic outside the reviewed allowlists changed from base');
  }
  for (const title of REQUIRED_TEST_TITLES) {
    if (!candidate.sourceText.includes(title)) failures.push(`guard test is missing: ${title}`);
  }
  if (!isPlainObject(candidate.reviewedSinks) || Object.keys(candidate.reviewedSinks).length === 0) {
    failures.push('candidate REVIEWED_SINKS is empty');
  }
  if (!Array.isArray(candidate.hotIds) || candidate.hotIds.length === 0) {
    failures.push('candidate HOT_IDS is empty');
  }

  for (const [file, entry] of Object.entries(candidate.reviewedSinks ?? {})) {
    const baseEntry = base.reviewedSinks?.[file];
    if (!baseEntry) {
      failures.push(`new sync sink exemption: ${file}`);
      continue;
    }
    const sinks = isPlainObject(entry) ? entry.sinks : null;
    if (!isPlainObject(sinks)) {
      failures.push(`${file}: invalid sink exemption`);
      continue;
    }
    for (const [api, count] of Object.entries(sinks)) {
      const baseCount = baseEntry.sinks?.[api];
      if (typeof baseCount !== 'number') {
        failures.push(`new sync sink exemption: ${file} ${api}`);
      } else if (typeof count !== 'number' || count > baseCount) {
        failures.push(`${file} ${api}: exemption count ${count} exceeds base ${baseCount}`);
      }
    }
  }

  const baseBoundary = new Set(base.boundaryIds ?? []);
  for (const id of candidate.boundaryIds ?? []) {
    if (!baseBoundary.has(id)) failures.push(`new boundary helper exemption: ${id}`);
  }

  const candidateHot = new Set(candidate.hotIds ?? []);
  for (const id of base.hotIds ?? []) {
    if (!candidateHot.has(id)) failures.push(`hot root removed from guard: ${id}`);
  }

  return { pass: failures.length === 0, failures };
}

function gitShow(repoRoot, ref, file) {
  return execFileSync('git', ['show', `${ref}:${file}`], { cwd: repoRoot, encoding: 'utf8' });
}

function argValue(argv, name) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

function main() {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');
  const baseRef = argValue(process.argv.slice(2), 'base');
  if (!baseRef) {
    console.error('check-interactivity-baseline: --base <ref> is required');
    process.exitCode = 1;
    return;
  }
  const candidatePath = path.join(repoRoot, GUARD_RELATIVE_PATH);
  if (!existsSync(candidatePath)) {
    console.error(`check-interactivity-baseline: missing ${GUARD_RELATIVE_PATH}`);
    process.exitCode = 1;
    return;
  }
  let base;
  let candidate;
  try {
    const baseCommit = execFileSync('git', ['rev-parse', '--verify', `${baseRef}^{commit}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    base = extractInteractivityGuard(gitShow(repoRoot, baseCommit, GUARD_RELATIVE_PATH));
    candidate = extractInteractivityGuard(readFileSync(candidatePath, 'utf8'));
  } catch (error) {
    console.error(
      `check-interactivity-baseline: cannot read guard from base ${baseRef} or worktree: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
    return;
  }
  const result = compareInteractivityBaselines(base, candidate);
  if (!result.pass) {
    for (const failure of result.failures) console.error(`FAIL ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log(`check-interactivity-baseline: guard allowlists tightened or unchanged vs ${baseRef}`);
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main();
}
