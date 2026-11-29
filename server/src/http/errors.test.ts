import assert from 'node:assert/strict';
import test from 'node:test';
import type { Response } from 'express';
import { errorBody, sendError } from './errors.js';

test('errorBody carries the stable code next to the fallback text', () => {
  assert.deepEqual(errorBody('project_required', '请选择一个已添加的项目'), {
    error: '请选择一个已添加的项目',
    code: 'project_required',
  });
});

test('sendError merges extra fields without dropping error or code', () => {
  let status = 0;
  let payload: unknown;
  const res = {
    status(value: number) {
      status = value;
      return this;
    },
    json(value: unknown) {
      payload = value;
      return this;
    },
  } as unknown as Response;

  sendError(res, 409, 'settings_conflict', '设置文件已被修改', {
    expectedVersion: 'a',
    actualVersion: 'b',
  });

  assert.equal(status, 409);
  assert.deepEqual(payload, {
    error: '设置文件已被修改',
    code: 'settings_conflict',
    expectedVersion: 'a',
    actualVersion: 'b',
  });
});
