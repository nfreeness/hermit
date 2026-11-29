import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import test from 'node:test';

process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(os.tmpdir(), 'hermit-attachment-sig-'));
process.env.HERMIT_TOKEN = 'attachment-signature-test-token';

const { attachmentUrl, signAttachmentId, verifyAttachmentSignature } = await import('./attachment-signature.js');

const ID = 'a'.repeat(64);

test('a signature verifies for its own attachment', () => {
  assert.equal(verifyAttachmentSignature(ID, signAttachmentId(ID)), true);
  assert.match(attachmentUrl(ID), new RegExp(`^/api/attachments/${ID}\\?sig=`));
});

test('a signature does not verify for another attachment', () => {
  const other = 'b'.repeat(64);
  assert.equal(verifyAttachmentSignature(other, signAttachmentId(ID)), false);
});

test('rejects malformed ids and signatures', () => {
  assert.equal(verifyAttachmentSignature('../etc/passwd', signAttachmentId(ID)), false);
  assert.equal(verifyAttachmentSignature(ID, ''), false);
  assert.equal(verifyAttachmentSignature(ID, 42), false);
  assert.equal(verifyAttachmentSignature(undefined, 'x'), false);
  assert.equal(verifyAttachmentSignature(ID, 'short'), false);
});
