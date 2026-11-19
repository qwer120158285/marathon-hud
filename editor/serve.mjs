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
import {
  createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync,
} from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadSchema, saveProject, validateProject } from '../cli/project.mjs';
import { probeVideo } from '../cli/ffprobe.mjs';
import { parseProgressEvents } from '../cli/progress.mjs';
import { readTcx } from '../data/tcx.mjs';
import { classifyAsset, isSelectableAsset } from '../shared/asset-types.js';
import { jointValidate } from '../shared/layout.js';
import { resolvePreset } from '../shared/presets.js';

import { createResponder } from './http-response.mjs';
import {
  checkRealAncestor,
  createPathGuard,
  isInsideRoots,
  normalizeRoots,
  resolveInRoots,
  uniqueRealRoots,
} from './path-guard.mjs';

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

/** 每次渲染任务的临时进度目录都建在仓库 out/ 下，任务结束（成功或失败）即删除。 */
const RENDER_PROGRESS_ROOT = path.join(REPO_ROOT, 'out');

/** 临时进度目录名前缀；测试据此断言按任务清理，不与其它渲染产物混淆。 */
const RENDER_PROGRESS_PREFIX = 'render-progress-';

/**
 * 从启动参数解析可重复的 `--allow-root <目录>`，统一解析为真实路径。
 * 未声明时回落到 `defaultRoots`（CLI 分支传入当前文档根，默认即仓库根）。
 *
 * @param {string[]} argv
 * @param {string[]} [defaultRoots]
 * @returns {string[]} 去重后的真实路径
 */
export function parseAllowRoots(argv, defaultRoots = [REPO_ROOT]) {
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== '--allow-root') continue;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error('--allow-root 需要一个目录参数');
    }
    values.push(value);
    index += 1;
  }

  // 显式声明的根是「额外授权」：追加到默认列表之后，绝不替换默认仓库根。
  const source = [...defaultRoots, ...values];
  return uniqueRealRoots(normalizeRoots(source));
}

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

  const realCheck = checkRealAncestor(root, absolutePath);
  if (!realCheck.ok) {
    return realCheck.reason === 'escape'
      ? {
        ok: false,
        status: 403,
        message: `输出路径越界：${JSON.stringify(value)} ${realCheck.message}`,
      }
      : { ok: false, status: 403, message: `输出路径校验失败：${realCheck.message}` };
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
 * 把浏览请求里的相对目录解析到某个授权根内。
 *
 * 词法归一化与 realpath 双重判定，与 #13 的路径守卫同口径：
 * `..` 跑出所有根、绝对路径、以及真实路径落在授权范围外的符号链接都判越界。
 * 多个根依次尝试，因此某个根下不存在的相对目录可以命中另一个根。
 *
 * @returns {{ok:true, absoluteDir:string, dir:string} | {ok:false, message:string}}
 */
function resolveAssetDir(assetRoots, requestedDir) {
  const value = requestedDir === null || requestedDir === undefined || String(requestedDir).trim() === ''
    ? ''
    : String(requestedDir).trim();

  if (path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value)) {
    return { ok: false, message: `浏览路径越界：${JSON.stringify(value)} 不是授权根内的相对路径` };
  }
  if (value.includes('\0')) {
    return { ok: false, message: '浏览路径不能包含空字符' };
  }

  // 目录必须真实存在；多个根依次尝试，词法命中后还要过 realpath 复核。
  const resolved = resolveInRoots(assetRoots, value, { requireReal: true });
  if (!resolved.ok) {
    const reason = resolved.reason === 'escape'
      ? '经真实路径解析后不在授权目录内'
      : '不在授权目录内';
    return { ok: false, message: `浏览路径越界：${JSON.stringify(value)} ${reason}` };
  }

  return {
    ok: true,
    absoluteDir: resolved.absolutePath,
    dir: resolved.relativePath.split(path.sep).join('/'),
  };
}

/** `GET /api/asset/browse`：只读列举授权根内的目录项，不触碰项目配置。 */
function handleAssetBrowse(assetRoots, realRoots, requestedDir, { sendJson, sendErrors }) {
  const resolved = resolveAssetDir(assetRoots, requestedDir);
  if (!resolved.ok) {
    sendErrors(403, requestedDir ?? undefined, [resolved.message]);
    return;
  }

  let names;
  try {
    names = readdirSync(resolved.absoluteDir);
  } catch (error) {
    sendErrors(404, resolved.dir, [`目录读取失败：${error.message}`]);
    return;
  }

  const entries = names.map((name) => {
    const absolutePath = path.join(resolved.absoluteDir, name);
    const entryPath = path.join(resolved.dir, name).split(path.sep).join('/');
    let stats;
    try {
      stats = lstatSync(absolutePath);
    } catch {
      return null;
    }
    // 符号链接等特殊项也列出来（不让人以为被漏掉），但永不可选、不可进入。
    const isDir = stats.isDirectory();
    const isFile = stats.isFile();
    return {
      name,
      path: entryPath,
      type: isDir ? 'dir' : 'file',
      selectable: isFile && isSelectableAsset(path.extname(name).toLowerCase()),
    };
  }).filter((entry) => entry !== null);

  entries.sort((left, right) => {
    if (left.type !== right.type) return left.type === 'dir' ? -1 : 1;
    return left.name.localeCompare(right.name, 'zh-CN');
  });

  sendJson(200, { ok: true, roots: realRoots, dir: resolved.dir, entries });
}

/**
 * 把探测请求里的素材相对路径解析到某个授权根内的文件。
 *
 * 与浏览端点共用「词法归一化 + realpath」双检：绝对路径、`..` 跑出所有根、
 * 以及真实路径落在授权范围外的符号链接都判越界（403）。文件不存在时不在此判越界，
 * 而是交给调用方的探测步骤报「无法读取」——那属于探测失败，不是授权失败。
 *
 * @returns {{ok:true, absolutePath:string, path:string}
 *          | {ok:false, status:number, message:string}}
 */
function resolveAssetFile(assetRoots, requestedPath) {
  const value = requestedPath === null || requestedPath === undefined
    || String(requestedPath).trim() === '' ? '' : String(requestedPath).trim();

  if (value === '') {
    return { ok: false, status: 403, message: '素材路径不能为空' };
  }
  if (path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value)) {
    return { ok: false, status: 403, message: `素材路径越界：${JSON.stringify(value)} 不是授权根内的相对路径` };
  }
  if (value.includes('\0')) {
    return { ok: false, status: 403, message: '素材路径不能包含空字符' };
  }

  // realpath 成功且落在授权根内的命中优先；若所有根下都不存在，退回首个词法命中，
  // 让探测步骤报「文件不存在」——那属于探测失败，不是授权失败。
  const resolved = resolveInRoots(assetRoots, value, { fallbackToLexical: true });
  if (!resolved.ok) {
    const reason = resolved.reason === 'escape'
      ? '经真实路径解析后不在授权目录内'
      : '不在授权目录内';
    return { ok: false, status: 403, message: `素材路径越界：${JSON.stringify(value)} ${reason}` };
  }

  return {
    ok: true,
    absolutePath: resolved.absolutePath,
    path: resolved.relativePath.split(path.sep).join('/'),
  };
}

/**
 * `GET /api/asset/probe`：只读探测授权根内的素材，返回规格与相对项目配置的路径。
 *
 * 规格直接复用 `cli/ffprobe.mjs` 的 `probeVideo` 与 `data/tcx.mjs` 的 `readTcx`，
 * 服务端不另造一套探测实现；
 * `relativePath` 以「当前项目配置所在目录」为基准（项目路径由 `project` 查询参数给出，
 * 缺省 `project.json`），允许向上回退，因此素材可以来自仓库之外的授权根。
 * 端点完全不写项目配置——写回仍走编辑器现有的 `saveProject()` → `PUT /api/project`。
 */
function handleAssetProbe(
  assetRoots, root, requestedAsset, requestedProject, { sendJson, sendErrors },
) {
  const resolved = resolveAssetFile(assetRoots, requestedAsset);
  if (!resolved.ok) {
    sendErrors(resolved.status, requestedAsset ?? undefined, [resolved.message]);
    return;
  }

  const projectResolved = resolveProjectPath(root, requestedProject);
  if (!projectResolved.ok) {
    sendErrors(projectResolved.status, requestedProject ?? undefined, [projectResolved.message]);
    return;
  }
  const relativePath = path
    .relative(path.dirname(projectResolved.absolutePath), resolved.absolutePath)
    .split(path.sep).join('/');

  const extension = path.extname(resolved.absolutePath).toLowerCase();
  const kind = classifyAsset(extension);

  if (kind === 'video') {
    let probed;
    try {
      probed = probeVideo(resolved.absolutePath);
    } catch (error) {
      sendErrors(422, resolved.path, [`源视频探测失败：${error.message}`]);
      return;
    }
    sendJson(200, { ok: true, path: resolved.path, relativePath, kind: 'video', probed });
    return;
  }

  // TCX 复用现有解析链，只取写回项目所需的三个统计值，不做 buildMotion。
  if (kind === 'tcx') {
    let activity;
    try {
      activity = readTcx(resolved.absolutePath);
    } catch (error) {
      sendErrors(422, resolved.path, [`运动记录文件（TCX）探测失败：${error.message}`]);
      return;
    }
    const probed = {
      distanceMeters: activity.totalDistanceM,
      trackpoints: activity.trackpointCount,
      laps: activity.laps.length,
    };
    sendJson(200, { ok: true, path: resolved.path, relativePath, kind: 'tcx', probed });
    return;
  }

  sendErrors(422, resolved.path, [`暂不支持探测这种素材类型：${extension || '未知'}`]);
}

/**
 * 创建 HTTP 服务（不监听端口）。
 * @param {{ root?: string, allowRoots?: string[], progressRoot?: string }} [options]
 */
export function createEditorServer({
  root = REPO_ROOT, allowRoots, progressRoot = RENDER_PROGRESS_ROOT,
} = {}) {
  const absoluteRoot = path.resolve(root);
  const assetRoots = normalizeRoots(allowRoots === undefined ? [absoluteRoot] : allowRoots);
  const realRoots = uniqueRealRoots(assetRoots);
  const { isInside } = createPathGuard([absoluteRoot]);

  /** 服务进程级单例渲染任务；进程重启即清空，结束后的报告保留到下一次启动。 */
  let renderTask = null;

  /** 当前任务的临时进度文件；每个任务独立，终态读取最后快照后立刻删除。 */
  let renderProgress = null;

  /** 当前任务派生的 CLI 子进程；服务关闭时据此中止未完成任务。 */
  let renderChild = null;

  /** 当前 CLI 子进程的退出信号；服务关闭时等它退干净再让调用方收尾。 */
  let renderChildClosed = Promise.resolve();

  /**
   * 读取 NDJSON 进度文件的最后一份完整快照。
   * 文件还没创建 / 正被 CLI 重写 / 一行都没写完时返回 null，轮询照旧可用。
   */
  function readLatestProgress(filePath) {
    let text;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
    const events = parseProgressEvents(text);
    return events.length === 0 ? null : events[events.length - 1];
  }

  /**
   * 把最新完整快照挂到任务对象上。
   * 单调性由 CLI 保证（文件内的 overallPct 永不倒退），UI 侧仍取 max，
   * 服务端不再重复维护一份单调量，只负责转发最后一份完整快照。
   */
  function attachProgress(task, snapshot) {
    if (snapshot === null || typeof snapshot !== 'object') return;
    task.progress = snapshot;
  }

  /** 删除本任务独占的临时进度目录；成功、失败、异常路径都必须走到这里。 */
  function cleanupRenderProgress() {
    if (renderProgress === null) return;
    const { dir } = renderProgress;
    renderProgress = null;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理尽力而为：删不掉也不影响任务结果，下次启动仍会新建独立目录。
    }
  }

  /** 为一次渲染任务建独立临时目录；进度根不存在时递归创建。 */
  function createRenderProgressWorkspace() {
    mkdirSync(progressRoot, { recursive: true });
    const dir = mkdtempSync(path.join(progressRoot, RENDER_PROGRESS_PREFIX));
    return { dir, filePath: path.join(dir, 'progress.ndjson') };
  }

  /**
   * 服务关闭 / 进程收到停止信号时中止未完成任务。
   *
   * 只负责结束 CLI 子进程；临时目录由子进程 `close` 后的 `settle()` 清理。
   * 不能在子进程退出前删目录：CLI 启动时会递归创建进度文件父目录，
   * 先删会被它重新创建，留下 `out/render-progress-*` 残留。
   */
  function shutdownRender() {
    if (renderChild !== null && renderChild.exitCode === null && !renderChild.killed) {
      renderChild.kill('SIGTERM');
    }
    renderChild = null;
  }

  /**
   * GET /api/render：运行中的任务顺带读取临时进度文件，挂上最新完整快照。
   * 没有任务时明确返回 null；status 三态与其余字段不变，旧客户端可忽略 progress。
   */
  function handleGetRender({ sendJson }) {
    if (renderTask !== null && renderTask.status === 'running' && renderProgress !== null) {
      attachProgress(renderTask, readLatestProgress(renderProgress.filePath));
    }
    sendJson(200, { ok: true, task: renderTask });
  }

  /**
   * 以参数数组启动真正出片的 CLI，并持续消费两个输出流，避免长报告填满管道缓冲后卡死。
   * 进程 close 后才把报告、退出码与三态一次性写回任务；不复制、不迁移任何渲染逻辑。
   * `--progress-file` 指向本任务独占的临时文件，绝不与上一次渲染共用。
   */
  function launchRender(task, absoluteProjectPath, absoluteOut, progressFile) {
    const child = spawn(process.execPath, [
      RENDER_CLI,
      '--project', absoluteProjectPath,
      '--preset', task.preset,
      '--out', absoluteOut,
      '--progress-file', progressFile,
    ], { shell: false, cwd: REPO_ROOT });
    renderChild = child;
    renderChildClosed = new Promise((resolve) => { child.once('close', resolve); });

    let stdout = '';
    let stderr = '';
    let settled = false;
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    function settle(exitCode, fallbackError) {
      if (settled) return;
      settled = true;
      renderChild = null;
      // 先取最后一份完整快照再删文件：终态任务仍能返回 done 供机器可读通道查看。
      if (renderProgress !== null) {
        attachProgress(task, readLatestProgress(renderProgress.filePath));
      }
      cleanupRenderProgress();
      task.exitCode = exitCode;
      task.finishedAt = new Date().toISOString();
      if (exitCode === 0) {
        // 成功报告沿用 stdout（stderr 只可能有「提示」等非报告内容）。
        task.report = stdout;
        task.status = 'success';
      } else {
        // 配置 / 画幅校验失败时 CLI 把报告写在 stderr，stdout 可能完全为空；
        // 两流都 drain 后合并呈现，失败报告才不会变成空字符串。
        task.report = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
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

  /**
   * POST /api/render：忙检查与原子占用必须 FIRST——在 JSON 解析后、任何校验之前。
   * 校验拒绝时归还占用并恢复原有任务（上一次的报告不能被清掉）。
   */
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

    // 已有 running 任务：直接 409 并带回当前任务；校验非法与否都不重要。
    if (renderTask !== null && renderTask.status === 'running') {
      sendJson(409, {
        ok: false,
        errors: ['已有渲染任务正在运行，请等待当前任务结束后再启动'],
        task: renderTask,
      });
      return;
    }

    // 检查与占用之间没有 await：singleton 原子占用，后到请求立刻看到 running。
    const previousTask = renderTask;
    const task = { status: 'running' };
    renderTask = task;
    const reject = (status, requestedPath, errors) => {
      renderTask = previousTask;
      sendErrors(status, requestedPath, errors);
    };

    try {
      const resolved = resolveProjectPath(absoluteRoot, body.project ?? null);
      if (!resolved.ok) {
        reject(resolved.status, body.project, [resolved.message]);
        return;
      }
      if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
        reject(404, resolved.relativePath, [`文件不存在：${resolved.relativePath}`]);
        return;
      }
      let project;
      try {
        project = JSON.parse(readFileSync(resolved.absolutePath, 'utf8'));
      } catch (error) {
        reject(422, resolved.relativePath, [`project.json 不是合法 JSON：${error.message}`]);
        return;
      }

      const preset = typeof body.preset === 'string' ? body.preset.trim() : '';
      const targets = Array.isArray(project.targetPresets) ? project.targetPresets : [];
      if (preset === '') {
        reject(422, resolved.relativePath, ['缺少目标预设：请指定 preset']);
        return;
      }
      if (!targets.includes(preset)) {
        reject(422, resolved.relativePath, [
          `目标预设 ${JSON.stringify(preset)} 不属于项目的目标预设集合：${targets.join('、') || '（空）'}`,
        ]);
        return;
      }

      const requestedOut = body.out === undefined || body.out === null || body.out === ''
        ? project.output?.path
        : body.out;
      const out = resolveRenderOut(absoluteRoot, path.dirname(resolved.absolutePath), requestedOut);
      if (!out.ok) {
        reject(out.status, resolved.relativePath, [out.message]);
        return;
      }

      // 每个任务独占一个临时进度文件：不与上一次渲染共用，也不复用旧 NDJSON。
      try {
        renderProgress = createRenderProgressWorkspace();
      } catch (error) {
        reject(500, resolved.relativePath, [`无法创建渲染进度文件：${error.message}`]);
        return;
      }

      Object.assign(task, {
        project: resolved.relativePath,
        preset,
        out: out.absolutePath,
        startedAt: new Date().toISOString(),
        finishedAt: undefined,
        exitCode: undefined,
        report: '',
      });
      const accepted = { ...task };
      try {
        launchRender(task, resolved.absolutePath, out.absolutePath, renderProgress.filePath);
      } catch (error) {
        cleanupRenderProgress();
        renderTask = previousTask;
        throw error;
      }
      sendJson(202, { ok: true, task: accepted });
    } catch (error) {
      cleanupRenderProgress();
      renderTask = previousTask;
      throw error;
    }
  }

  const server = createServer(async (request, response) => {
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

      if (url.pathname === '/api/asset/browse') {
        if (request.method !== 'GET') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET`]);
          return;
        }
        handleAssetBrowse(assetRoots, realRoots, url.searchParams.get('dir'), responder);
        return;
      }

      if (url.pathname === '/api/asset/probe') {
        if (request.method !== 'GET') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET`]);
          return;
        }
        handleAssetProbe(
          assetRoots, absoluteRoot,
          url.searchParams.get('path'), url.searchParams.get('project'), responder,
        );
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

  // 关闭服务（测试的 after 钩子、真实进程的信号处理）都要回收未完成任务。
  server.on('close', shutdownRender);
  /** 等当前 CLI 子进程退干净（目录清理在 settle 里完成）；调用方随后可安全删自己的目录。 */
  server.waitForRenderChild = () => renderChildClosed;
  return server;
}

/**
 * 启动服务。
 * @param {{ root?: string, allowRoots?: string[], progressRoot?: string, port?: number,
 *           host?: string }} [options]
 * @returns {Promise<{ server: import('node:http').Server, port: number, host: string,
 *                     url: string, close: () => Promise<void> }>}
 */
export async function startEditorServer({
  root = REPO_ROOT, allowRoots, progressRoot, port = 0, host = '127.0.0.1',
} = {}) {
  const server = createEditorServer({ root, allowRoots, progressRoot });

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
    close: () => new Promise((resolve) => {
      server.close(() => {
        // shutdownRender 已发出终止信号；等 CLI 退出、settle 清完目录再 resolve。
        server.waitForRenderChild().then(resolve, resolve);
      });
    }),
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
    console.log('用法：node editor/serve.mjs [--port 8000] [--host 127.0.0.1] [--root .] [--allow-root <目录>]…');
    process.exit(0);
  }

  const portArg = valueOf('--port');
  const port = portArg === undefined ? 8000 : Number(portArg);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`端口无效：${portArg}`);
    process.exit(2);
  }

  const root = path.resolve(valueOf('--root') ?? REPO_ROOT);
  const allowRoots = parseAllowRoots(args, [root]);
  try {
    const handle = await startEditorServer({
      root, allowRoots, port, host: valueOf('--host') ?? '127.0.0.1',
    });
    console.log(`编辑器已启动：${handle.url}/（文档根 ${root}）`);
    console.log('按 Ctrl+C 停止。');

    // 进程被中断时先让服务走关闭钩子：中止未完成的渲染并删掉临时进度目录。
    const stop = () => {
      handle.close().finally(() => process.exit(0));
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    console.error(`启动失败：${error.message}`);
    process.exit(1);
  }
}
