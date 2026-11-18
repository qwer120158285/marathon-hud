/**
 * 编辑器本地服务（Node 内置 http，零依赖）。
 *
 * 作用有两个：
 * 1. 用 HTTP 提供 editor/、shared/、data/ 与示意图，绕开浏览器 `file://` 对 ES module 的限制（ADR 0006）；
 * 2. 承担 project.json 的读写，并在落盘前用与 CLI 完全相同的 Schema 契约校验，
 *    保证「编辑器保存成功」等于「CLI 能读」。
 *
 * 所有路径都限定在 `root` 内：`..` 与绝对路径一律拒绝，防止目录穿越读取仓库外文件。
 */
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadSchema, saveProject, validateProject } from '../cli/project.mjs';
import { jointValidate } from '../shared/layout.js';
import { resolvePreset } from '../shared/presets.js';

import { createResponder } from './http-response.mjs';
import { createPathGuard, isInsideRoots } from './path-guard.mjs';

/** 仓库根目录（文档根）。 */
export const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 允许静态访问的目录前缀；其余路径一律 404，避免把 TCX / 视频等大文件暴露出去。 */
const STATIC_PREFIXES = ['/editor/', '/shared/', '/data/', '/tests/fixtures/'];

/** 默认页面。 */
const INDEX_PATH = '/editor/index.html';

/** 请求体上限：project.json 正常只有几 KB，给 4 MB 足够且能挡住误传的大文件。 */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** 渲染 CLI 只有这一份实现；与注入的文档根无关，始终指向仓库里的 cli/render.mjs。 */
const RENDER_CLI = path.join(REPO_ROOT, 'cli/render.mjs');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

/**
 * 把请求里的项目相对路径解析成绝对路径，并做越界与类型检查。
 * 越界判定复用共享路径守卫（词法归一化 + realpath 双重检查），
 * 响应形状与错误文案保持原样，避免影响现有编辑器与测试。
 *
 * @param {string} root 文档根
 * @param {string | null} requested 请求参数 `path`
 * @returns {{ ok: true, absolutePath: string, relativePath: string }
 *          | { ok: false, status: number, message: string }}
 */
export function resolveProjectPath(root, requested) {
  const resolved = createPathGuard([root]).resolve(requested);
  if (!resolved.ok) {
    return resolved;
  }
  if (path.extname(resolved.absolutePath) !== '.json') {
    const value = requested === null || requested === undefined || String(requested).trim() === ''
      ? 'project.json'
      : String(requested).trim();
    return { ok: false, status: 400, message: `项目路径必须是 .json 文件，实际为 ${JSON.stringify(value)}` };
  }
  return resolved;
}

/**
 * 把成片路径按「项目配置所在目录」解析成绝对路径，并要求最终落在服务根内。
 *
 * 含 `..` 但落点仍在根内的写法照常接受；越界（含符号链接逃逸）返回 403。
 * 成片文件通常还不存在，真实路径检查退到最近的已存在父目录，仍取 realpath 双检。
 *
 * @param {string} root 服务根（仓库根）
 * @param {string} projectDir 项目配置所在目录
 * @param {unknown} requested 请求里的 out（缺省时用配置的 output.path）
 * @returns {{ ok: true, absolutePath: string } | { ok: false, status: number, message: string }}
 */
function resolveRenderOut(root, projectDir, requested) {
  const value = typeof requested === 'string' ? requested.trim() : '';
  if (value === '') {
    return { ok: false, status: 422, message: '未指定成片输出路径：请填写输出路径或在项目配置里设置 output.path' };
  }
  if (value.includes('\0')) {
    return { ok: false, status: 400, message: '输出路径不能包含空字符' };
  }

  const absolutePath = path.resolve(projectDir, value);
  if (!isInsideRoots([root], absolutePath)) {
    return { ok: false, status: 403, message: `输出路径越界：${JSON.stringify(value)} 解析后不在仓库目录内` };
  }

  try {
    const realRoot = realpathSync(root);
    let existing = absolutePath;
    while (!existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
    if (existsSync(existing)) {
      const realExisting = realpathSync(existing);
      if (!isInsideRoots([realRoot], realExisting)) {
        return {
          ok: false,
          status: 403,
          message: `输出路径越界：${JSON.stringify(value)} 经真实路径解析后不在仓库目录内`,
        };
      }
    }
  } catch (error) {
    return { ok: false, status: 403, message: `输出路径校验失败：${error.message}` };
  }

  return { ok: true, absolutePath };
}

/** 读取请求体文本；超限或读失败时抛带中文原因的错误。 */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error(`请求体超过 ${MAX_BODY_BYTES} 字节上限`));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** 静态文件响应。 */
function serveStatic(root, pathname, response, isInside) {
  const target = pathname === '/' ? INDEX_PATH : pathname;

  if (!STATIC_PREFIXES.some((prefix) => target.startsWith(prefix))) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`404 ${pathname}`);
    return;
  }

  let absolutePath;
  try {
    absolutePath = path.join(root, decodeURIComponent(target));
  } catch {
    response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('400 路径编码非法');
    return;
  }

  const inside = isInside(absolutePath);
  if (!inside || !existsSync(absolutePath) || !statSync(absolutePath).isFile()) {
    const status = inside ? 404 : 400;
    response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`${status} ${pathname}`);
    return;
  }

  response.writeHead(200, {
    'content-type': MIME_TYPES[path.extname(absolutePath)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  });
  createReadStream(absolutePath).pipe(response);
}

/** `/api/project` 的 GET：读取并原样返回。 */
function handleGetProject(root, requested, { sendJson, sendErrors }) {
  const resolved = resolveProjectPath(root, requested);
  if (!resolved.ok) {
    sendErrors(resolved.status, requested, [resolved.message]);
    return;
  }

  if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
    sendErrors(404, resolved.relativePath, [`文件不存在：${resolved.relativePath}`]);
    return;
  }

  let project;
  try {
    project = JSON.parse(readFileSync(resolved.absolutePath, 'utf8'));
  } catch (error) {
    sendErrors(422, resolved.relativePath, [`project.json 不是合法 JSON：${error.message}`]);
    return;
  }

  sendJson(200, { ok: true, path: resolved.relativePath, project });
}

/**
 * `/api/project` 的 PUT：先过 Schema，再用同一份候选布局跑**全部目标预设**的联合校验，最后原子落盘。
 *
 * 母票要求「保存布局时系统自动检查所有目标画幅，只要有一个越界就拒绝保存」，
 * 因此这里不能只过 Schema；错误列表的形状与 Schema 失败一致（`errors: string[]`），
 * 编辑器侧不需要两套展示逻辑。落盘复用 `cli/project.mjs` 的 `saveProject`（临时文件 + rename），
 * 不在 HTTP 层写第二套覆盖式写入。
 */
async function handlePutProject(root, requested, request, { sendJson, sendErrors }) {
  const resolved = resolveProjectPath(root, requested);
  if (!resolved.ok) {
    sendErrors(resolved.status, requested, [resolved.message]);
    return;
  }

  let text;
  try {
    text = await readBody(request);
  } catch (error) {
    sendErrors(413, resolved.relativePath, [error.message]);
    return;
  }

  let project;
  try {
    project = JSON.parse(text);
  } catch (error) {
    sendErrors(422, resolved.relativePath, [`project.json 不是合法 JSON：${error.message}`]);
    return;
  }

  const errors = validateProject(project, loadSchema());
  if (errors.length > 0) {
    sendErrors(422, resolved.relativePath, errors);
    return;
  }

  // Schema 已保证 targetPresets 非空且都是已知预设，这里直接解析成同一版本快照。
  const targetPresets = project.targetPresets;
  const joint = jointValidate({
    layout: project.layout,
    targetPresets,
    presets: targetPresets.map((id) => resolvePreset(id)),
  });
  if (!joint.ok) {
    sendErrors(422, resolved.relativePath, joint.errors.map((error) => error.message));
    return;
  }

  try {
    saveProject(resolved.absolutePath, project);
  } catch (error) {
    sendErrors(500, resolved.relativePath, [`写入失败：${error.message}`]);
    return;
  }

  sendJson(200, { ok: true, path: resolved.relativePath, project });
}

/**
 * 创建 HTTP 服务（不监听端口）。
 * @param {{ root?: string }} [options]
 */
export function createEditorServer({ root = REPO_ROOT } = {}) {
  const absoluteRoot = path.resolve(root);
  const { isInside } = createPathGuard([absoluteRoot]);

  /** 服务进程级单例渲染任务；进程重启即清空，结束后的报告保留到下一次启动。 */
  let renderTask = null;

  /** GET /api/render：没有任务时明确返回 null；三态之外的进度字段一律不提供。 */
  function handleGetRender({ sendJson }) {
    sendJson(200, { ok: true, task: renderTask });
  }

  /**
   * 以参数数组启动真正出片的 CLI，并持续消费两个输出流，避免长报告填满管道缓冲后卡死。
   * 进程 close 后才把报告、退出码与三态一次性写回任务；不复制、不迁移任何渲染逻辑。
   */
  function launchRender(task, absoluteProjectPath, absoluteOut) {
    const child = spawn(process.execPath, [
      RENDER_CLI,
      '--project', absoluteProjectPath,
      '--preset', task.preset,
      '--out', absoluteOut,
    ], { shell: false, cwd: REPO_ROOT });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    function settle(exitCode, fallbackError) {
      task.report = stdout;
      task.exitCode = exitCode;
      task.finishedAt = new Date().toISOString();
      if (exitCode === 0) {
        task.status = 'success';
      } else {
        task.status = 'failure';
        task.error = fallbackError || stderr.trim() || `渲染 CLI 以退出码 ${exitCode} 结束`;
      }
    }

    child.on('error', (error) => settle(null, `渲染 CLI 启动失败：${error.message}`));
    child.on('close', (code) => {
      // 启动失败时 error 会先落定一次，紧随其后的 close 不再覆盖结果。
      if (task.status === 'running') settle(code, '');
    });
  }

  /** POST /api/render：先校验项目 / 预设 / 输出，再原子占用单例并启动 CLI。 */
  async function handlePostRender(payload, { sendJson, sendErrors }) {
    let body;
    try {
      body = JSON.parse(payload);
    } catch (error) {
      sendErrors(422, undefined, [`请求体不是合法 JSON：${error.message}`]);
      return;
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      sendErrors(422, undefined, ['请求体必须是 JSON 对象']);
      return;
    }

    const resolved = resolveProjectPath(absoluteRoot, body.project ?? null);
    if (!resolved.ok) {
      sendErrors(resolved.status, body.project, [resolved.message]);
      return;
    }
    if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
      sendErrors(404, resolved.relativePath, [`文件不存在：${resolved.relativePath}`]);
      return;
    }
    let project;
    try {
      project = JSON.parse(readFileSync(resolved.absolutePath, 'utf8'));
    } catch (error) {
      sendErrors(422, resolved.relativePath, [`project.json 不是合法 JSON：${error.message}`]);
      return;
    }

    const preset = typeof body.preset === 'string' ? body.preset.trim() : '';
    const targets = Array.isArray(project.targetPresets) ? project.targetPresets : [];
    if (preset === '') {
      sendErrors(422, resolved.relativePath, ['缺少目标预设：请指定 preset']);
      return;
    }
    if (!targets.includes(preset)) {
      sendErrors(422, resolved.relativePath, [
        `目标预设 ${JSON.stringify(preset)} 不属于项目的目标预设集合：${targets.join('、') || '（空）'}`,
      ]);
      return;
    }

    const requestedOut = body.out === undefined || body.out === null || body.out === ''
      ? project.output?.path
      : body.out;
    const out = resolveRenderOut(absoluteRoot, path.dirname(resolved.absolutePath), requestedOut);
    if (!out.ok) {
      sendErrors(out.status, resolved.relativePath, [out.message]);
      return;
    }

    // 检查与占用之间没有 await：singleton 原子占用；已有 running 任务直接 409、不排队。
    if (renderTask !== null && renderTask.status === 'running') {
      sendJson(409, {
        ok: false,
        errors: ['已有渲染任务正在运行，请等待当前任务结束后再启动'],
        task: renderTask,
      });
      return;
    }

    const task = {
      status: 'running',
      project: resolved.relativePath,
      preset,
      out: out.absolutePath,
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      exitCode: undefined,
      report: '',
    };
    const accepted = { ...task };
    renderTask = task;
    try {
      launchRender(task, resolved.absolutePath, out.absolutePath);
    } catch (error) {
      renderTask = null;
      throw error;
    }
    sendJson(202, { ok: true, task: accepted });
  }

  return createServer(async (request, response) => {
    const responder = createResponder(response);
    const { sendErrors } = responder;
    try {
      const url = new URL(request.url, 'http://127.0.0.1');

      if (url.pathname === '/api/project') {
        const requested = url.searchParams.get('path');
        if (request.method === 'GET') {
          handleGetProject(absoluteRoot, requested, responder);
          return;
        }
        if (request.method === 'PUT') {
          await handlePutProject(absoluteRoot, requested, request, responder);
          return;
        }
        sendErrors(405, requested, [`不支持的请求方法 ${request.method}，只允许 GET / PUT`]);
        return;
      }

      if (url.pathname === '/api/render') {
        if (request.method === 'GET') {
          handleGetRender(responder);
          return;
        }
        if (request.method === 'POST') {
          let payload;
          try {
            payload = await readBody(request);
          } catch (error) {
            sendErrors(413, undefined, [error.message]);
            return;
          }
          await handlePostRender(payload, responder);
          return;
        }
        sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET / POST`]);
        return;
      }

      if (url.pathname.startsWith('/api/')) {
        sendErrors(404, undefined, [`没有这个接口：${url.pathname}`]);
        return;
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('405 只支持 GET');
        return;
      }

      serveStatic(absoluteRoot, url.pathname, response, isInside);
    } catch (error) {
      sendErrors(500, undefined, [`服务内部错误：${error.message}`]);
    }
  });
}

/**
 * 启动服务。
 * @param {{ root?: string, port?: number, host?: string }} [options]
 * @returns {Promise<{ server: import('node:http').Server, port: number, host: string,
 *                     url: string, close: () => Promise<void> }>}
 */
export async function startEditorServer({ root = REPO_ROOT, port = 0, host = '127.0.0.1' } = {}) {
  const server = createEditorServer({ root });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const actualPort = server.address().port;
  return {
    server,
    port: actualPort,
    host,
    url: `http://${host}:${actualPort}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  const args = process.argv.slice(2);
  const valueOf = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };

  if (args.includes('--help')) {
    console.log('用法：node editor/serve.mjs [--port 8000] [--host 127.0.0.1] [--root .]');
    process.exit(0);
  }

  const portArg = valueOf('--port');
  const port = portArg === undefined ? 8000 : Number(portArg);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`端口无效：${portArg}`);
    process.exit(2);
  }

  const root = path.resolve(valueOf('--root') ?? REPO_ROOT);
  try {
    const handle = await startEditorServer({ root, port, host: valueOf('--host') ?? '127.0.0.1' });
    console.log(`编辑器已启动：${handle.url}/（文档根 ${root}）`);
    console.log('按 Ctrl+C 停止。');
  } catch (error) {
    console.error(`启动失败：${error.message}`);
    process.exit(1);
  }
}
