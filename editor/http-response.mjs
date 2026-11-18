/**
 * 共享 JSON 响应 helper。
 *
 * 把响应对象绑定一次，得到形状固定的 `sendJson(status, payload)` 与
 * `sendErrors(status, path, errors)`；素材、渲染端点与 /api/project 复用
 * 同一实现，错误形状始终为 `{ ok: false, path, errors: string[] }`。
 */

/**
 * @param {import('node:http').ServerResponse} response
 * @returns {{sendJson: (status: number, payload: object) => void,
 *            sendErrors: (status: number, path: string | undefined, errors: string[]) => void}}
 */
export function createResponder(response) {
  function sendJson(status, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': body.length,
      'cache-control': 'no-store',
    });
    response.end(body);
  }

  function sendErrors(status, requestedPath, errors) {
    sendJson(status, { ok: false, path: requestedPath, errors });
  }

  return { sendJson, sendErrors };
}
