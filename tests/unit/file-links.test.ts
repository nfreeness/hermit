import assert from 'node:assert/strict';
import test from 'node:test';
import {
  inlineCodeFilePath,
  parseFileLink,
  remarkLocalFileLinks,
  splitBarePaths,
} from '../../web/src/utils/file-links.ts';

test('a markdown link destination keeps its path and line', () => {
  assert.deepEqual(parseFileLink('server/src/config.ts:311'), {
    path: 'server/src/config.ts',
    line: 311,
  });
  assert.deepEqual(parseFileLink('file:///Users/me/a.md'), { path: '/Users/me/a.md' });
  assert.equal(parseFileLink('https://example.com/a.ts'), null);
  assert.equal(parseFileLink('#section'), null);
  assert.equal(parseFileLink('note'), null);
});

test('a single filename with a line suffix is a path, not a URL scheme', () => {
  assert.deepEqual(parseFileLink('App.tsx:311'), { path: 'App.tsx', line: 311 });
  assert.deepEqual(parseFileLink('README.md:7'), { path: 'README.md', line: 7 });
  // A real scheme is still rejected.
  assert.equal(parseFileLink('mailto:me@example.com'), null);
  assert.equal(parseFileLink('data:text/plain,hi'), null);
});

test('Windows drive paths survive parsing', () => {
  assert.deepEqual(parseFileLink('C:\\proj\\src\\app.ts'), {
    path: 'C:\\proj\\src\\app.ts',
  });
  assert.deepEqual(parseFileLink('C:/proj/src/app.ts:12'), {
    path: 'C:/proj/src/app.ts',
    line: 12,
  });
});

test('a home-relative path is a file the server resolves', () => {
  assert.deepEqual(parseFileLink('~/.claude/settings.json'), {
    path: '~/.claude/settings.json',
  });
  assert.deepEqual(parseFileLink('~/notes/todo.md:12'), {
    path: '~/notes/todo.md',
    line: 12,
  });
  assert.equal(inlineCodeFilePath('~/notes/todo.md'), '~/notes/todo.md');
  assert.deepEqual(
    splitBarePaths('见 ~/a/b.ts').map((node) => (node.type === 'link' ? node.url : node.value)),
    ['见 ', '~/a/b.ts'],
  );
  // Windows writes the same prefix with a backslash.
  assert.deepEqual(parseFileLink('~\\notes\\todo.md:12'), {
    path: '~\\notes\\todo.md',
    line: 12,
  });
  assert.deepEqual(
    splitBarePaths('见 ~\\a\\b.ts').map((node) => (node.type === 'link' ? node.url : node.value)),
    ['见 ', '~\\a\\b.ts'],
  );
  // Markdown serializes a backslash as `%5C`; the decoded spelling is what the
  // click handler sends to the server, including a Windows drive path.
  assert.deepEqual(parseFileLink('~%5Chermit-ui-home.md'), {
    path: '~\\hermit-ui-home.md',
  });
  assert.deepEqual(parseFileLink('C:%5CUsers%5Cme%5Cnotes.md'), {
    path: 'C:\\Users\\me\\notes.md',
  });
  assert.equal(parseFileLink('https%3A%2F%2Fexample.com'), null);
  // A bare `~` names the home directory, not a file.
  assert.equal(parseFileLink('~'), null);
});

test('a host and port with a path is not a local file', () => {
  assert.equal(parseFileLink('localhost:3000/app.js'), null);
  assert.equal(parseFileLink('127.0.0.1:3000/a.ts'), null);
  assert.equal(inlineCodeFilePath('localhost:3000/app.js'), null);
  // A single filename with a line suffix is still a file.
  assert.deepEqual(parseFileLink('App.tsx:311'), { path: 'App.tsx', line: 311 });
});

test('inline code lights up only when it names one file', () => {
  assert.equal(inlineCodeFilePath('server/src/App.tsx:311'), 'server/src/App.tsx:311');
  assert.equal(inlineCodeFilePath('App.tsx:311'), 'App.tsx:311');
  assert.equal(inlineCodeFilePath('README.md'), 'README.md');
  assert.equal(inlineCodeFilePath('package.json'), 'package.json');
  // A directory has no file to preview, even when it contains a separator.
  assert.equal(inlineCodeFilePath('src/components'), null);
  assert.equal(inlineCodeFilePath('server/src/http'), null);
  assert.equal(inlineCodeFilePath('~/.hermit-ai'), null);
  // A command, a domain, a version, a glob and a two-line snippet are not paths.
  assert.equal(inlineCodeFilePath('pnpm build'), null);
  assert.equal(inlineCodeFilePath('example.com'), null);
  assert.equal(inlineCodeFilePath('v1.2.3'), null);
  assert.equal(inlineCodeFilePath('src/**/*.ts'), null);
  assert.equal(inlineCodeFilePath('*.ts'), null);
  assert.equal(inlineCodeFilePath('const a = 1'), null);
});

test('an inline-code directory stays plain text', () => {
  const tree = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [{ type: 'inlineCode', value: '~/.hermit-ai' }],
      },
    ],
  };
  remarkLocalFileLinks()(tree);
  const paragraph = tree.children[0] as { children: { type: string }[] };
  assert.equal(paragraph.children[0]!.type, 'inlineCode');
});

test('a bare path in prose becomes a link without swallowing CJK', () => {
  const nodes = splitBarePaths('见server/src/App.tsx:311，然后看 docs/COPY.md');
  assert.deepEqual(
    nodes.map((node) => (node.type === 'link' ? node.url : node.value)),
    ['见', 'server/src/App.tsx:311', '，然后看 ', 'docs/COPY.md'],
  );
  assert.equal(nodes[1]!.type, 'link');
  assert.deepEqual(nodes[1]!.data, { hProperties: { className: ['md-file-link'] } });
});

test('a URL and a ratio do not become file links', () => {
  assert.deepEqual(
    splitBarePaths('https://example.com/a.ts and/or').map((node) => node.type),
    ['text'],
  );
});

test('inline code is converted, links stay flat, fenced code is untouched', () => {
  const tree = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'inlineCode', value: 'web/src/App.tsx' },
          { type: 'link', url: 'https://example.com', children: [{ type: 'text', value: 'web/src/x.ts' }] },
          { type: 'text', value: ' see server/src/main.ts' },
        ],
      },
      { type: 'code', value: 'src/not-a-link.ts' },
    ],
  };
  remarkLocalFileLinks()(tree);
  const paragraph = tree.children[0] as { children: { type: string; url?: string }[] };
  assert.equal(paragraph.children[0]!.type, 'link');
  assert.equal(paragraph.children[0]!.url, 'web/src/App.tsx');
  // The explicit link is not re-split into a nested link.
  assert.equal(paragraph.children[1]!.type, 'link');
  assert.equal(paragraph.children[1]!.url, 'https://example.com');
  assert.equal(paragraph.children[2]!.type, 'text');
  assert.equal(paragraph.children[3]!.type, 'link');
  assert.equal(paragraph.children[3]!.url, 'server/src/main.ts');
  assert.equal((tree.children[1] as { type: string }).type, 'code');
});

test('positions with columns and hash anchors keep the path intact', () => {
  assert.deepEqual(parseFileLink('src/App.tsx:10:5'), { path: 'src/App.tsx', line: 10 });
  assert.deepEqual(parseFileLink('src/App.tsx:10-20'), { path: 'src/App.tsx', line: 10 });
  assert.deepEqual(parseFileLink('src/App.tsx#L10'), { path: 'src/App.tsx', line: 10 });
  assert.deepEqual(parseFileLink('src/App.tsx#L10C3-L15'), { path: 'src/App.tsx', line: 10 });
  assert.equal(inlineCodeFilePath('src/App.tsx:10:5'), 'src/App.tsx:10:5');
  assert.equal(inlineCodeFilePath('src/App.tsx#L10'), 'src/App.tsx#L10');
});

test('inline code recognizes extensionless, dot and Unicode paths', () => {
  assert.equal(inlineCodeFilePath('Makefile'), 'Makefile');
  assert.equal(inlineCodeFilePath('Dockerfile'), 'Dockerfile');
  assert.equal(inlineCodeFilePath('.gitignore'), '.gitignore');
  assert.equal(inlineCodeFilePath('src/文档/说明.md'), 'src/文档/说明.md');
  assert.equal(inlineCodeFilePath('文档/说明.md'), '文档/说明.md');
  assert.equal(inlineCodeFilePath('/Users/me/My Documents/note.md'), '/Users/me/My Documents/note.md');
  assert.equal(inlineCodeFilePath('docs/Makefile'), 'docs/Makefile');
});

test('inline code rejects routes, hosts, versions and commands', () => {
  assert.equal(inlineCodeFilePath('/api/users.json'), null);
  assert.equal(inlineCodeFilePath('localhost:3000/app.js'), null);
  assert.equal(inlineCodeFilePath('127.0.0.1:3000/a.ts'), null);
  assert.equal(inlineCodeFilePath('example.dev/a.ts'), null);
  assert.equal(inlineCodeFilePath('bin/python3.12'), null);
  assert.equal(inlineCodeFilePath('$HOME/.zshrc'), null);
  assert.equal(inlineCodeFilePath('/usr/local/bin/node server.js'), null);
  assert.equal(inlineCodeFilePath('/tmp/my file.md'), null);
  // CSS classes, identifiers and marker files stay plain code.
  assert.equal(inlineCodeFilePath('turns.durationMs'), null);
  assert.equal(inlineCodeFilePath('.notice'), null);
  assert.equal(inlineCodeFilePath('.done'), null);
  assert.equal(inlineCodeFilePath('com.openai.codex'), null);
  // A path with a separator is unambiguous even with an uncommon extension.
  assert.equal(inlineCodeFilePath('tmp/run.done'), 'tmp/run.done');
});

test('bare paths accept Unicode and positions but not routes or hosts', () => {
  const nodes = splitBarePaths('见 /Users/me/项目/说明.md，再看 src/App.tsx:10:5 和 docs/Makefile');
  assert.deepEqual(
    nodes.map((node) => (node.type === 'link' ? node.url : node.value)),
    ['见 ', '/Users/me/项目/说明.md', '，再看 ', 'src/App.tsx:10:5', ' 和 ', 'docs/Makefile'],
  );
  assert.deepEqual(
    splitBarePaths('看 file:///tmp/a.md 和 ~/notes/todo.md').map((node) =>
      node.type === 'link' ? node.url : node.value,
    ),
    ['看 ', 'file:///tmp/a.md', ' 和 ', '~/notes/todo.md'],
  );
  assert.deepEqual(
    splitBarePaths('路径 /api/users.json 和 localhost:3000/app.js 不是文件').map((node) =>
      node.type === 'link' ? node.url : node.value,
    ),
    ['路径 /api/users.json 和 localhost:3000/app.js 不是文件'],
  );
  assert.deepEqual(
    splitBarePaths('版本 anthropic/claude-3.5-sonnet 与 bin/python3.12').map((node) =>
      node.type === 'link' ? node.url : node.value,
    ),
    ['版本 anthropic/claude-3.5-sonnet 与 bin/python3.12'],
  );
});

test('prose punctuation and quotes around a bare path are trimmed', () => {
  const nodes = splitBarePaths('（见「/Users/me/a.md」）和 “docs/COPY.md”。');
  assert.deepEqual(
    nodes.filter((node) => node.type === 'link').map((node) => node.url),
    ['/Users/me/a.md', 'docs/COPY.md'],
  );
});
