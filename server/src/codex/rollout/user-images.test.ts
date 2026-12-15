import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-user-images-'));
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_STATE_DIR = path.join(dataDir, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(dataDir, 'config.json');

const { ATTACHMENTS_DIR } = await import('../../config.js');
const { parseCodexForIndex } = await import('./parse.js');
const { readCodexRollout } = await import('./view.js');

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const T0 = '2026-01-02T03:04:05.000Z';
const T1 = '2026-01-02T03:04:07.000Z';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function png(tag: string): Buffer {
  return Buffer.concat([PNG_SIGNATURE, Buffer.from(tag)]);
}

function dataUrl(buffer: Buffer): string {
  return `data:image/png;base64,${buffer.toString('base64')}`;
}

function sessionMeta(id: string): unknown {
  return {
    timestamp: T0,
    type: 'session_meta',
    payload: {
      id,
      cwd: '/work/app',
      timestamp: T0,
      cli_version: '0.177.4',
      originator: 'hermit',
      model_provider: 'openai',
      base_instructions: { text: 'be helpful' },
    },
  };
}

function writeRollout(lines: unknown[], id = randomUUID()): string {
  const file = path.join(dataDir, `rollout-${id}.jsonl`);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return file;
}

function userItems(detail: NonNullable<ReturnType<typeof readCodexRollout>>) {
  return detail.items.filter((item): item is Extract<(typeof detail.items)[number], { kind: 'user' }> => {
    return item.kind === 'user';
  });
}

test('item_completed user message keeps the image bytes from its response_item row', () => {
  const id = randomUUID();
  const image = png('item-completed');
  const missingPath = path.join(dataDir, 'deleted-codex-temp.png');
  const file = writeRollout(
    [
      sessionMeta(id),
      {
        timestamp: T1,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-user-1',
          role: 'user',
          content: [
            { type: 'input_text', text: '看这张截图' },
            { type: 'input_text', text: `<image name=[Image #1] path="${missingPath}">` },
            { type: 'input_image', image_url: dataUrl(image), detail: 'original' },
            { type: 'input_text', text: '</image>' },
          ],
          internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' },
        },
      },
      {
        timestamp: T1,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-1',
          item: {
            type: 'UserMessage',
            id: 'item-user-1',
            client_id: 'client-1',
            content: [
              { type: 'text', text: '看这张截图', text_elements: [] },
              { type: 'local_image', path: missingPath },
            ],
          },
        },
      },
    ],
    id,
  );

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  const users = userItems(detail);
  assert.equal(users.length, 1);
  assert.equal(users[0].text, '看这张截图');
  assert.equal(users[0].images?.length, 1);
  const ref = users[0].images?.[0];
  assert.ok(ref);
  assert.equal(ref.mediaType, 'image/png');
  assert.equal(ref.byteLength, image.length);
  assert.equal(ref.id, createHash('sha256').update(image).digest('hex'));
  assert.match(ref.url, /^\/api\/attachments\//);
  assert.deepEqual(fs.readFileSync(path.join(ATTACHMENTS_DIR, ref.id)), image);
});

test('a response_item user message drops image wrapper tags and keeps the image', () => {
  const id = randomUUID();
  const image = png('response-item');
  const file = writeRollout(
    [
      sessionMeta(id),
      {
        timestamp: T1,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-user-2',
          role: 'user',
          content: [
            { type: 'input_text', text: '这是问题' },
            { type: 'input_text', text: '<image name=[Image #1] path="/tmp/gone.png">' },
            { type: 'input_image', image_url: dataUrl(image) },
            { type: 'input_text', text: '</image>' },
          ],
        },
      },
    ],
    id,
  );

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  const users = userItems(detail);
  assert.equal(users.length, 1);
  assert.equal(users[0].text, '这是问题');
  assert.equal(users[0].images?.length, 1);
  assert.equal(users[0].images?.[0]?.byteLength, image.length);
});

test('an image-only message still creates a user item and counts for the index', async () => {
  const id = randomUUID();
  const image = png('image-only');
  const file = writeRollout(
    [
      sessionMeta(id),
      {
        timestamp: T1,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-user-3',
          role: 'user',
          content: [{ type: 'input_image', image_url: dataUrl(image) }],
        },
      },
    ],
    id,
  );

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  const users = userItems(detail);
  assert.equal(users.length, 1);
  assert.equal(users[0].text, '');
  assert.equal(users[0].images?.length, 1);

  const parsed = await parseCodexForIndex(file, id, false);
  assert.ok(parsed);
  assert.equal(parsed.substantive, true);
  assert.equal(parsed.summary.messageCount, 1);
});

test('an image-only item_completed message survives a missing local_image file', async () => {
  const id = randomUUID();
  const file = writeRollout(
    [
      sessionMeta(id),
      {
        timestamp: T1,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-1',
          item: {
            type: 'UserMessage',
            id: 'item-user-3b',
            content: [{ type: 'local_image', path: path.join(dataDir, 'gone.png') }],
          },
        },
      },
    ],
    id,
  );

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  const users = userItems(detail);
  assert.equal(users.length, 1);
  assert.equal(users[0].text, '');
  assert.equal(users[0].images, undefined);

  const parsed = await parseCodexForIndex(file, id, false);
  assert.ok(parsed);
  assert.equal(parsed.substantive, true);
  assert.equal(parsed.summary.messageCount, 1);
});

test('every user turn keeps its own images, not only the first', async () => {
  const id = randomUUID();
  const first = png('first-turn');
  const second = png('second-turn');
  const file = writeRollout(
    [
      sessionMeta(id),
      {
        timestamp: T1,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-turn-1-user',
          role: 'user',
          content: [
            { type: 'input_text', text: '第一张图' },
            { type: 'input_text', text: `<image name=[Image #1] path="${path.join(dataDir, 'gone-1.png')}">` },
            { type: 'input_image', image_url: dataUrl(first) },
            { type: 'input_text', text: '</image>' },
          ],
          internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' },
        },
      },
      {
        timestamp: T1,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-1',
          item: {
            type: 'UserMessage',
            id: 'item-turn-1-user',
            content: [
              { type: 'text', text: '第一张图' },
              { type: 'local_image', path: path.join(dataDir, 'gone-1.png') },
            ],
          },
        },
      },
      {
        timestamp: T1,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-turn-2-user',
          role: 'user',
          content: [{ type: 'input_image', image_url: dataUrl(second) }],
          internal_chat_message_metadata_passthrough: { turn_id: 'turn-2' },
        },
      },
      {
        timestamp: T1,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-2',
          item: {
            type: 'UserMessage',
            id: 'item-turn-2-user',
            content: [{ type: 'local_image', path: path.join(dataDir, 'gone-2.png') }],
          },
        },
      },
    ],
    id,
  );

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  const users = userItems(detail);
  assert.equal(users.length, 2);
  assert.equal(users[0].text, '第一张图');
  assert.equal(users[0].images?.[0]?.byteLength, first.length);
  assert.equal(users[1].text, '');
  assert.equal(users[1].images?.[0]?.byteLength, second.length);
  assert.notEqual(users[0].images?.[0]?.id, users[1].images?.[0]?.id);

  const parsed = await parseCodexForIndex(file, id, false);
  assert.ok(parsed);
  assert.equal(parsed.substantive, true);
  assert.equal(parsed.summary.messageCount, 2);
  assert.equal(parsed.summary.title, '第一张图');
});

test('a surviving local_image path is readable from item_completed', () => {
  const id = randomUUID();
  const image = png('local-image');
  const imagePath = path.join(dataDir, 'surviving.png');
  fs.writeFileSync(imagePath, image);
  const file = writeRollout(
    [
      sessionMeta(id),
      {
        timestamp: T1,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-1',
          item: {
            type: 'UserMessage',
            id: 'item-user-4',
            content: [
              { type: 'text', text: '本地图' },
              { type: 'local_image', path: imagePath },
            ],
          },
        },
      },
    ],
    id,
  );

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  const users = userItems(detail);
  assert.equal(users.length, 1);
  assert.equal(users[0].images?.length, 1);
  assert.equal(users[0].images?.[0]?.byteLength, image.length);
});

test('the index parse reads user text without materializing attachments', async () => {
  const id = randomUUID();
  const image = png('index-only');
  const file = writeRollout(
    [
      sessionMeta(id),
      {
        timestamp: T1,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg-user-5',
          role: 'user',
          content: [
            { type: 'input_text', text: '索引标题' },
            { type: 'input_text', text: '<image name=[Image #1] path="/tmp/gone.png">' },
            { type: 'input_image', image_url: dataUrl(image) },
            { type: 'input_text', text: '</image>' },
          ],
        },
      },
    ],
    id,
  );

  const parsed = await parseCodexForIndex(file, id, false);
  assert.ok(parsed);
  assert.equal(parsed.summary.title, '索引标题');
  const hash = createHash('sha256').update(image).digest('hex');
  assert.equal(fs.existsSync(path.join(ATTACHMENTS_DIR, hash)), false);
});
