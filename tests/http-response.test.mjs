/**
 * 共享 HTTP 响应 helper 的单元测试：通过响应对象的公开写入 seam 断言
 * 状态码、响应头与响应体形状；素材 / 渲染端点后续与 /api/project 复用同一实现。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createResponder } from '../editor/http-response.mjs';

/** 最小响应桩：只记录 writeHead / end 的入参。 */
function fakeResponse() {
  return {
    status: undefined,
    headers: undefined,
    body: undefined,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(body) {
      this.body = body;
    },
  };
}

test('sendJson 写出状态码、JSON 头与原样 payload', () => {
  const response = fakeResponse();
  const { sendJson } = createResponder(response);

  sendJson(200, { ok: true, path: 'project.json', project: { version: 1 } });

  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /^application\/json/);
  assert.match(response.headers['cache-control'], /no-store/);
  assert.deepEqual(JSON.parse(response.body.toString('utf8')), {
    ok: true,
    path: 'project.json',
    project: { version: 1 },
  });
});

test('sendErrors 写出 {ok:false, path, errors} 且保持错误列表顺序', () => {
  const response = fakeResponse();
  const { sendErrors } = createResponder(response);

  sendErrors(422, 'project.json', ['version 必须为 1', 'colSpan 不能小于 1']);

  assert.equal(response.status, 422);
  assert.deepEqual(JSON.parse(response.body.toString('utf8')), {
    ok: false,
    path: 'project.json',
    errors: ['version 必须为 1', 'colSpan 不能小于 1'],
  });
});

test('sendErrors 的 path 为 undefined 时不产生 path 字段', () => {
  const response = fakeResponse();
  const { sendErrors } = createResponder(response);

  sendErrors(404, undefined, ['没有这个接口']);

  assert.equal(response.status, 404);
  assert.deepEqual(JSON.parse(response.body.toString('utf8')), {
    ok: false,
    errors: ['没有这个接口'],
  });
});
