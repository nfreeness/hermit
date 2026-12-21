import assert from 'node:assert/strict';
import test from 'node:test';
import { gallerySelection, imageSaveMode, swipeDirection } from '../../web/src/utils/image-gallery.ts';
import { groupMarkdownImages } from '../../web/src/utils/markdown-gallery.ts';

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function img(src: string, alt?: string, title?: string): HastNode {
  return {
    type: 'element',
    tagName: 'img',
    properties: {
      src,
      ...(alt === undefined ? {} : { alt }),
      ...(title === undefined ? {} : { title }),
    },
  };
}

function p(...children: HastNode[]): HastNode {
  return { type: 'element', tagName: 'p', children };
}

function text(value: string): HastNode {
  return { type: 'text', value };
}

function root(...children: HastNode[]): HastNode {
  return { type: 'root', children };
}

function galleryImageAlts(node: HastNode | undefined): Array<string | undefined> {
  return (node?.children ?? []).map((child) => child.properties?.alt as string | undefined);
}

test('consecutive image-only paragraphs merge into one gallery in document order', () => {
  const tree = root(
    p({ type: 'element', tagName: 'br' }, img('a.png', 'A', 'Title A')),
    text('\n'),
    p(img('https://example.com/b.png', 'B')),
    p(text('\n  '), img('c.png', 'C'), { type: 'element', tagName: 'br' }),
  );
  const result = groupMarkdownImages(tree);
  assert.equal(result, tree);
  assert.equal(result.children?.length, 1);
  const gallery = result.children?.[0];
  assert.equal(gallery?.type, 'element');
  assert.equal(gallery?.tagName, 'div');
  assert.deepEqual(gallery?.properties, { className: ['md-image-gallery'] });
  assert.deepEqual(galleryImageAlts(gallery), ['A', 'B', 'C']);
  // Image attributes survive the move into the gallery.
  assert.deepEqual(gallery?.children?.[0].properties, {
    src: 'a.png',
    alt: 'A',
    title: 'Title A',
  });
  // No stray whitespace text or <br> remains inside the gallery.
  assert.deepEqual(
    gallery?.children?.map((child) => child.tagName),
    ['img', 'img', 'img'],
  );
});

test('a single image-only paragraph is wrapped in a gallery too', () => {
  const tree = root(p(img('one.png', 'One')));
  const result = groupMarkdownImages(tree);
  assert.equal(result.children?.length, 1);
  assert.equal(result.children?.[0].tagName, 'div');
  assert.deepEqual(result.children?.[0].properties, { className: ['md-image-gallery'] });
  assert.deepEqual(galleryImageAlts(result.children?.[0]), ['One']);
});

test('an ordinary paragraph between images splits the run into two galleries', () => {
  const prose = p(text('between'));
  const tree = root(p(img('a.png', 'A')), prose, p(img('b.png', 'B')));
  const result = groupMarkdownImages(tree);
  assert.equal(result.children?.length, 3);
  assert.equal(result.children?.[0].tagName, 'div');
  assert.equal(result.children?.[1], prose, 'ordinary paragraph keeps its identity');
  assert.equal(result.children?.[2].tagName, 'div');
  assert.deepEqual(galleryImageAlts(result.children?.[0]), ['A']);
  assert.deepEqual(galleryImageAlts(result.children?.[2]), ['B']);
});

test('paragraphs mixing prose and images are left as they are', () => {
  const mixed = p(text('look '), img('a.png', 'A'), text(' closely'));
  const tree = root(mixed);
  const result = groupMarkdownImages(tree);
  assert.equal(result.children?.length, 1);
  assert.equal(result.children?.[0], mixed);
  assert.equal(mixed.children?.length, 3);
});

test('link-wrapped images are not grouped and the link is not traversed', () => {
  const linked = p({
    type: 'element',
    tagName: 'a',
    properties: { href: 'https://example.com' },
    children: [img('a.png', 'A')],
  });
  const tree = root(linked);
  const result = groupMarkdownImages(tree);
  assert.equal(result.children?.length, 1);
  assert.equal(result.children?.[0], linked);
  assert.equal(result.children?.[0].tagName, 'p');
});

test('images with ignored destinations do not form or join a gallery', () => {
  for (const src of ['data:image/png;base64,AAAA', '#anchor', 'hero', 'mailto:a@example.com', '']) {
    const paragraph = p(img(src, 'ignored'));
    const tree = root(paragraph);
    groupMarkdownImages(tree);
    assert.equal(tree.children?.length, 1, src);
    assert.equal(tree.children?.[0], paragraph, src);
    assert.equal(tree.children?.[0].tagName, 'p', src);
  }
  const mixedInvalid = p(img('a.png', 'A'), img('data:image/png;base64,AAAA', 'D'));
  const tree = root(mixedInvalid);
  groupMarkdownImages(tree);
  assert.equal(tree.children?.[0], mixedInvalid);
  assert.equal(tree.children?.[0].tagName, 'p');
  // An empty or break-only paragraph is not an image paragraph.
  const blank = root(p(text('   '), { type: 'element', tagName: 'br' }));
  groupMarkdownImages(blank);
  assert.equal(blank.children?.[0].tagName, 'p');
});

test('blockquotes and list items group their own paragraphs without crossing containers', () => {
  const quoteParagraphs = [p(img('q1.png', 'Q1')), text('\n'), p(img('q2.png', 'Q2'))];
  const quote: HastNode = { type: 'element', tagName: 'blockquote', children: quoteParagraphs };
  const item: HastNode = {
    type: 'element',
    tagName: 'li',
    children: [p(img('l1.png', 'L1')), text('\n'), p(img('l2.png', 'L2'))],
  };
  const list: HastNode = { type: 'element', tagName: 'ul', children: [item] };
  const tree = root(quote, list);
  groupMarkdownImages(tree);
  assert.equal(quote.children?.length, 1);
  assert.equal(quote.children?.[0].tagName, 'div');
  assert.deepEqual(galleryImageAlts(quote.children?.[0]), ['Q1', 'Q2']);
  assert.equal(item.children?.length, 1);
  assert.equal(item.children?.[0].tagName, 'div');
  assert.deepEqual(galleryImageAlts(item.children?.[0]), ['L1', 'L2']);
});

test('table cells and unrelated nodes stay untouched', () => {
  const cell: HastNode = { type: 'element', tagName: 'td', children: [img('t.png', 'T')] };
  const table: HastNode = {
    type: 'element',
    tagName: 'table',
    children: [{ type: 'element', tagName: 'tr', children: [cell] }],
  };
  const code: HastNode = {
    type: 'element',
    tagName: 'pre',
    properties: { className: ['hljs'] },
    children: [text('![x](y.png)')],
  };
  const note = text('note');
  const tree = root(table, code, note);
  const result = groupMarkdownImages(tree);
  assert.equal(result.children?.length, 3);
  assert.equal(result.children?.[0], table);
  assert.equal(result.children?.[1], code);
  assert.equal(result.children?.[2], note);
  assert.equal(cell.children?.[0].tagName, 'img');
  assert.equal(cell.children?.length, 1);
});

test('gallerySelection filters missing URLs and keeps the clicked item selected', () => {
  const items = [
    { url: '', name: 'empty' },
    { url: 'a.png', name: 'A' },
    { url: '   ', name: 'blank' },
    { url: 'b.png', name: 'B' },
  ];
  assert.deepEqual(gallerySelection(items, 1), {
    items: [items[1], items[3]],
    index: 0,
  });
  assert.deepEqual(gallerySelection(items, 3), {
    items: [items[1], items[3]],
    index: 1,
  });
  const clean = [{ url: 'a.png', name: 'A' }, { url: 'a.png', name: 'A again' }, { url: 'b.png' }];
  assert.deepEqual(gallerySelection(clean, 1), { items: clean, index: 1 });
  assert.deepEqual(gallerySelection(clean, 99), { items: clean, index: 2 });
  assert.deepEqual(gallerySelection(clean, -4), { items: clean, index: 0 });
});

test('gallerySelection returns null for empty selections or an unviewable clicked item', () => {
  assert.equal(gallerySelection([], 0), null);
  assert.equal(gallerySelection([{ url: '' }, { url: '  ' }], 0), null);
  assert.equal(gallerySelection([{ url: 'a.png' }, { url: '' }, { url: 'b.png' }], 1), null);
});

test('swipeDirection switches only for a horizontal touch/pen swipe on the unzoomed view', () => {
  assert.equal(swipeDirection({ dx: -60, dy: 10, zoom: 1, pointerType: 'touch' }), 1);
  assert.equal(swipeDirection({ dx: 60, dy: 10, zoom: 1, pointerType: 'touch' }), -1);
  assert.equal(swipeDirection({ dx: -60, dy: 0, zoom: 1, pointerType: 'pen' }), 1);
  assert.equal(swipeDirection({ dx: -47, dy: 0, zoom: 1, pointerType: 'touch' }), 0);
  assert.equal(swipeDirection({ dx: -48, dy: 0, zoom: 1, pointerType: 'touch' }), 1);
  assert.equal(swipeDirection({ dx: 48, dy: 0, zoom: 1, pointerType: 'touch' }), -1);
  assert.equal(swipeDirection({ dx: 60, dy: 80, zoom: 1, pointerType: 'touch' }), 0);
  assert.equal(swipeDirection({ dx: 60, dy: 60, zoom: 1, pointerType: 'touch' }), 0);
  assert.equal(swipeDirection({ dx: -60, dy: 0, zoom: 1.5, pointerType: 'touch' }), 0);
  assert.equal(swipeDirection({ dx: -60, dy: 0, zoom: 1, pointerType: 'mouse' }), 0);
});

test('imageSaveMode downloads same-origin/blob/data sources and opens cross-origin ones externally', () => {
  const page = 'http://localhost:3000/session/s1';
  assert.equal(imageSaveMode('/api/files/image?path=a.png&sig=1', page), 'download');
  assert.equal(imageSaveMode('http://localhost:3000/api/files/image?path=a.png', page), 'download');
  assert.equal(imageSaveMode('https://app.example/a.png', 'https://app.example/session/1'), 'download');
  assert.equal(imageSaveMode('blob:https://app.example/123', 'https://app.example/session/1'), 'download');
  assert.equal(imageSaveMode('data:image/png;base64,AAAA', page), 'download');
  assert.equal(imageSaveMode('https://example.com/remote.png', page), 'external');
  assert.equal(imageSaveMode('//cdn.example.com/a.png', page), 'external');
  assert.equal(imageSaveMode('http://localhost:3001/a.png', page), 'external');
  assert.equal(imageSaveMode('https://localhost:3000/a.png', page), 'external');
  assert.equal(imageSaveMode('https://app.example/a.png', 'http://app.example/session/1'), 'external');
});

test('imageSaveMode treats unparseable URLs conservatively', () => {
  assert.equal(imageSaveMode('http://[::1', 'http://localhost:3000/session/1'), 'external');
  assert.equal(imageSaveMode('/a.png', 'not a url'), 'external');
});
