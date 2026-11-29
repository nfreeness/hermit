import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import * as ts from 'typescript';

const WEB_SRC = new URL('../../web/src/', import.meta.url).pathname;

/** The self-contained export document has no React runtime to carry a `Tip`. */
const ALLOWED = new Set(['export/SessionExportDocument.tsx']);

/** Controls that spread `...rest` onto their DOM element, so `title` reaches it. */
const PASSTHROUGH_COMPONENTS = new Set(['Button', 'Input', 'Textarea']);

function walk(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return walk(path);
    return entry.name.endsWith('.tsx') ? [path] : [];
  });
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

test('web UI never falls back to the native title attribute', () => {
  const violations: string[] = [];

  for (const file of walk(WEB_SRC)) {
    const rel = relative(WEB_SRC, file).replaceAll('\\', '/');
    if (ALLOWED.has(rel)) continue;

    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );

    const visit = (node: ts.Node) => {
      if (ts.isJsxAttribute(node) && node.name.getText(source) === 'title') {
        const tag = node.parent.parent;
        if (ts.isJsxOpeningElement(tag) || ts.isJsxSelfClosingElement(tag)) {
          const name = tag.tagName.getText(source);
          if (/^[a-z]/.test(name) || PASSTHROUGH_COMPONENTS.has(name)) {
            violations.push(`${rel}:${lineOf(source, node)} <${name} title>`);
          }
        }
      }

      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) &&
        node.left.name.text === 'title' &&
        // `document.title` is the browser tab title, not a hover tooltip.
        !(ts.isIdentifier(node.left.expression) && node.left.expression.text === 'document')
      ) {
        violations.push(`${rel}:${lineOf(source, node)} .title =`);
      }

      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  assert.deepEqual(
    violations,
    [],
    `native title is forbidden in web UI; use Tip from components/ui/Tooltip:\n${violations.join('\n')}`,
  );
});
