#!/usr/bin/env node
// Check relative links and heading anchors in repository Markdown.
// External URLs are ignored; code fences, inline code and HTML comments are skipped.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootFlag = process.argv.indexOf('--root');
const root =
  rootFlag !== -1 && process.argv[rootFlag + 1]
    ? path.resolve(process.argv[rootFlag + 1])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set([
  'node_modules',
  'tmp',
  'artifacts',
  'reference',
  'dist',
  'build',
  'test-results',
  '.claude',
  '.git',
]);
const MARKDOWN_EXT = new Set(['.md', '.mdx', '.markdown']);

function collectMarkdown(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith('.') && entry.name !== '.github') continue;
      collectMarkdown(path.join(dir, entry.name), out);
    } else if (entry.isFile() && MARKDOWN_EXT.has(path.extname(entry.name))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function stripCode(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = null;
  for (const line of lines) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      const current = marker[1];
      if (!fence) {
        fence = current;
        out.push('');
        continue;
      }
      if (current[0] === fence[0] && current.length >= fence.length) {
        fence = null;
        out.push('');
        continue;
      }
    }
    if (fence) {
      out.push('');
      continue;
    }
    out.push(line.replace(/(`+)[^`]*?\1/g, ''));
  }
  return out.join('\n').replace(/<!--[\s\S]*?-->/g, '');
}

function slugify(text) {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

function collectAnchors(markdown) {
  const anchors = new Set();
  const counts = new Map();
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let fence = null;
  for (const line of lines) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      const current = marker[1];
      if (!fence) {
        fence = current;
        continue;
      }
      if (current[0] === fence[0] && current.length >= fence.length) {
        fence = null;
        continue;
      }
    }
    if (fence) continue;

    for (const match of line.matchAll(/<a\b[^>]*\b(?:id|name)=["']([^"']+)["']/gi)) {
      anchors.add(match[1]);
    }

    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const text = heading[1]
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/[*_~]/g, '');
    const base = slugify(text);
    if (!base) continue;
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

function extractLinks(content) {
  const links = [];
  for (const match of content.matchAll(/^\s{0,3}\[[^\]]+\]:\s*(<[^>]+>|\S+)/gm)) {
    links.push(match[1].replace(/^<|>$/g, ''));
  }
  for (let i = 0; i < content.length; i++) {
    if (content[i] !== '[') continue;
    const close = content.indexOf('](', i + 1);
    if (close === -1) continue;
    const label = content.slice(i + 1, close);
    if (label.includes('\n')) continue;
    let j = close + 2;
    while (j < content.length && /\s/.test(content[j])) j++;
    let dest = '';
    if (content[j] === '<') {
      const end = content.indexOf('>', j + 1);
      if (end === -1) continue;
      dest = content.slice(j + 1, end);
    } else {
      let depth = 0;
      while (j < content.length) {
        const char = content[j];
        if (char === '\\') {
          dest += content[j + 1] ?? '';
          j += 2;
          continue;
        }
        if (/\s/.test(char) && depth === 0) break;
        if (char === '(') depth++;
        if (char === ')') {
          if (depth === 0) break;
          depth--;
        }
        dest += char;
        j++;
      }
    }
    if (dest) links.push(dest);
    i = close;
  }
  return links;
}

function isExternal(dest) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dest) || dest.startsWith('//');
}

const markdownFiles = collectMarkdown(root).sort();
const anchorCache = new Map();
const errors = [];
let linkCount = 0;

for (const file of markdownFiles) {
  const content = stripCode(fs.readFileSync(file, 'utf8'));
  const relativeFile = path.relative(root, file);
  for (const rawDest of extractLinks(content)) {
    const dest = rawDest.trim();
    if (!dest || isExternal(dest) || dest.startsWith('{{')) continue;
    linkCount++;

    const hashIndex = dest.indexOf('#');
    const rawTarget = hashIndex === -1 ? dest : dest.slice(0, hashIndex);
    const rawAnchor = hashIndex === -1 ? '' : dest.slice(hashIndex + 1);
    let decodedTarget = rawTarget;
    try {
      decodedTarget = decodeURIComponent(rawTarget);
    } catch {
      // Keep the raw path when it is not valid percent-encoding.
    }

    let target;
    if (!decodedTarget) {
      target = file;
    } else if (decodedTarget.startsWith('/')) {
      target = path.join(root, decodedTarget.slice(1));
    } else {
      target = path.resolve(path.dirname(file), decodedTarget.split('?')[0]);
    }

    if (!fs.existsSync(target)) {
      errors.push(`${relativeFile}: missing link target "${rawDest}"`);
      continue;
    }

    const anchor = rawAnchor.split('?')[0];
    if (!anchor) continue;
    if (!fs.statSync(target).isFile() || !MARKDOWN_EXT.has(path.extname(target))) continue;

    let anchors = anchorCache.get(target);
    if (!anchors) {
      anchors = collectAnchors(fs.readFileSync(target, 'utf8'));
      anchorCache.set(target, anchors);
    }
    let decodedAnchor = anchor;
    try {
      decodedAnchor = decodeURIComponent(anchor);
    } catch {
      // Keep the raw anchor when it is not valid percent-encoding.
    }
    if (!anchors.has(decodedAnchor.toLowerCase()) && !anchors.has(decodedAnchor)) {
      errors.push(`${relativeFile}: missing heading "${rawDest}" in ${path.relative(root, target)}`);
    }
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  console.error(`\n${errors.length} broken link(s) across ${markdownFiles.length} markdown files.`);
  process.exit(1);
}

console.log(`No broken doc links (${markdownFiles.length} files, ${linkCount} relative links).`);
