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
  createReadStream, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync,
  unlinkSync,
} from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  loadSchema,
  saveProject,
  stripLegacySourcePreset,
  validateProject,
} from '../cli/project.mjs';
import { probeVideoDetails } from '../cli/ffprobe.mjs';
import { preparePlan } from '../cli/prepare.mjs';
import {
  PROBED_DURATION_TOLERANCE_SEC,
  resolveCompositingSource,
} from '../cli/validate-pipeline.mjs';
import { tempOutputPath, discardTempOutput } from '../cli/output-file.mjs';
import {
  DEFAULT_PREVIEW_FRAMES,
  previewTimestamp,
} from '../cli/preview-naming.mjs';
import { readTcx } from '../data/tcx.mjs';
import { buildMotion } from '../data/interpolate.mjs';
import { classifyAsset, isSelectableAsset } from '../shared/asset-types.js';
import { jointValidate } from '../shared/layout.js';
import { projectPreset, resolvePreset } from '../shared/presets.js';

import {
  listRemoteDirectories,
  TransferCanceledError,
  TransferCancelFailedError,
  uploadFinalVideo,
} from './ftp-transfer.mjs';
import { cleanupIntermediateArtifacts } from './cleanup.mjs';
import { createResponder } from './http-response.mjs';
import {
  appendActivityEvent,
  applyPreviewActivityToTask,
} from './preview-activity.mjs';
import { createProbeCache } from './probe-cache.mjs';
import { createProgressSnapshot, settleProgress } from './render-progress.mjs';
import {
  applyProgressToTask,
  beginTaskSettlement,
  createLineBuffer,
  settleTaskFailure,
  settleTaskSuccess,
  STDERR_TAIL_CHARS,
} from './supervised-task.mjs';
import {
  checkRealAncestor,
  createPathGuard,
  isInsideRoots,
  normalizeRoots,
  resolveInRoots,
  uniqueRealRoots,
} from './path-guard.mjs';
import {
  RUN_RECORD_VERSION,
  newRunId,
  runRecordPathOf,
  updateRunRecord,
  writeRunRecord,
} from './render-runs.mjs';
import { reconcileRuns } from './render-reconcile.mjs';
import { createRenderPause } from './render-pause.mjs';
import { signalGroup, sleep, waitGroupGone } from './proc-inspect.mjs';

/** 仓库根目录（文档根）。 */
export const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 允许静态访问的目录前缀；其余路径一律 404，避免把 TCX / 视频等大文件暴露出去。 */
const STATIC_PREFIXES = [
  '/editor/', '/core/', '/shared/', '/data/', '/tests/fixtures/', '/docs/prototypes/', '/archive/',
];

/** 默认页面。 */
const INDEX_PATH = '/editor/index.html';

/** 请求体上限：project.json 正常只有几 KB，给 4 MB 足够且能挡住误传的大文件。 */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * 自动删除进入 deleting 阶段后的短暂让出窗口（#64）：
 * 让 UI 能看到删除阶段，也让删除阶段到达的取消请求先取到 cancelRequestedAt；
 * 取消一旦先行，后续绝不执行 unlink。窗口结束仍以 signal.aborted 再判一次。
 */
const AUTO_DELETE_CANCEL_GRACE_MS = 150;

/**
 * 取消的信号时序（ADR-0009 取消一节 / docs/service-supervision.md §4）：
 * SIGTERM 整组 → 等 3 s → SIGKILL 整组 → 再等 2 s → 确认消失才删临时文件。
 */
const CANCEL_TERM_WAIT_MS = 3000;
const CANCEL_KILL_WAIT_MS = 2000;

/** 进程组消失后等 CLI 的 close 事件（拿退出码与日志）的兜底上限。 */
const CANCEL_CLOSE_WAIT_MS = 2000;

/** 渲染 CLI 只有这一份实现；与注入的文档根无关，始终指向仓库里的 cli/render.mjs。 */
const RENDER_CLI = path.join(REPO_ROOT, 'cli/render.mjs');

/** 8 bit 派生物的独立 CLI（ticket #51）；与渲染任务分开，不占渲染单例。 */
const PREPARE_CLI = path.join(REPO_ROOT, 'cli/prepare.mjs');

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
  const stream = createReadStream(absolutePath);
  // 读盘失败时响应头已经发出，只能断开连接；但要留日志，否则表现为「页面空白且没有错误」。
  stream.on('error', (error) => {
    console.error(`静态资源读取失败：${absolutePath}：${error.message}`);
    response.destroy();
  });
  stream.pipe(response);
}

/** `/api/project` 的 GET：读取工程；下发前丢弃 ADR 0019 之前的遗留画幅字段（ADR 0021）。 */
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

  sendJson(200, { ok: true, path: resolved.relativePath, project: stripLegacySourcePreset(project) });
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

  // 工程只有一个画布预设（ADR 0019）；Schema 已保证它是已知预设，这里直接解析成同一版本快照。
  const targetPresets = [projectPreset(project)];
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

/** 建议偏移量的数据来源（展示用，明确「哪两个时刻相减」）。 */
const CREATION_TIME_SOURCE = 'ffprobe format.tags.creation_time';
const FIRST_SAMPLE_SOURCE = 'TCX activity startTimeUtc';

/**
 * 从当前工程的 TCX 读首点时刻，作为建议偏移量的另一半依据。
 *
 * 读取失败不算探测失败：视频本身是好的，调用方只需要拿到具体原因并给出「不可信」。
 * 工程不在授权根内、TCX 缺失或损坏都各给一条可诊断的中文原因。
 *
 * @returns {{ok:true, firstSampleTime:string} | {ok:false, firstSampleTime:null, reason:string}}
 */
function readProjectFirstSampleTime(assetRoots, realRoots, projectAbsolutePath) {
  let project;
  try {
    project = JSON.parse(readFileSync(projectAbsolutePath, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      firstSampleTime: null,
      reason: `当前工程配置无法读取（${error.message}），取不到运动记录首点时刻`,
    };
  }

  const tcxPath = project?.tcx?.path;
  if (typeof tcxPath !== 'string' || tcxPath.trim() === '') {
    return { ok: false, firstSampleTime: null, reason: '当前工程没有指定运动记录文件（TCX），取不到首点时刻' };
  }

  const absoluteTcx = path.resolve(path.dirname(projectAbsolutePath), tcxPath.trim());
  if (!isInsideRoots(assetRoots.map((root) => root.lexical), absoluteTcx)) {
    return { ok: false, firstSampleTime: null, reason: '当前工程的运动记录文件不在授权根目录内，无法读取首点时刻' };
  }

  // 词法命中后再用真实路径复核，避免工程里的路径经由符号链接读到授权范围外。
  let realTcx;
  try {
    realTcx = realpathSync(absoluteTcx);
  } catch {
    return { ok: false, firstSampleTime: null, reason: `无法读取当前工程的运动记录文件（TCX）：${tcxPath}（文件不存在）` };
  }
  if (!isInsideRoots(realRoots, realTcx)) {
    return { ok: false, firstSampleTime: null, reason: '当前工程的运动记录文件经真实路径解析后不在授权根目录内，无法读取首点时刻' };
  }

  try {
    return { ok: true, firstSampleTime: readTcx(realTcx).startTimeUtc };
  } catch (error) {
    return {
      ok: false,
      firstSampleTime: null,
      reason: `无法读取当前工程的运动记录文件（TCX）：${error.message}`,
    };
  }
}

/**
 * 由创建时刻与运动记录首点时刻推导建议偏移量（Q37）。
 *
 * 符号口径：`creationTime − firstSampleTime`，即视频 0 秒对应的运动时刻。
 * 视频开始早于运动记录 → 负数，晚于 → 正数。
 * 只有三项条件同时满足才可信：创建时刻可解析、首点存在、|差值| ≤ 视频时长；
 * 否则只回原始时刻与具体不可信原因，绝不给出建议值。
 */
function buildOffsetSuggestion({ creationTime, probed, firstSample }) {
  const suggestion = {
    creationTime,
    firstSampleTime: firstSample.ok ? firstSample.firstSampleTime : null,
    deltaMs: null,
    videoDurationMs: Math.round(probed.durationSec * 1000),
    source: `${CREATION_TIME_SOURCE} − ${FIRST_SAMPLE_SOURCE}`,
    trustworthy: false,
    suggestedOffsetMs: null,
    reason: null,
  };

  // 创建时刻只是建议依据，缺了就没什么可算的；这里不把它当「拍摄时刻」宣传。
  if (creationTime === null) {
    return { ...suggestion, reason: '容器创建时刻缺失或无法解析，无法推导建议偏移量' };
  }
  if (!firstSample.ok) {
    return { ...suggestion, reason: `${firstSample.reason}，无法推导建议偏移量` };
  }

  const creationMs = Date.parse(creationTime);
  const firstSampleMs = Date.parse(suggestion.firstSampleTime);
  if (!Number.isFinite(creationMs) || !Number.isFinite(firstSampleMs)) {
    return { ...suggestion, reason: '创建时刻或运动记录首点时刻无法解析为时间，无法推导建议偏移量' };
  }

  const deltaMs = Math.round(creationMs - firstSampleMs);
  if (Math.abs(deltaMs) > suggestion.videoDurationMs) {
    return {
      ...suggestion,
      deltaMs,
      reason: `创建时刻与运动记录首点时刻相差 ${Math.round(deltaMs / 1000)} s，`
        + `超过视频时长 ${(suggestion.videoDurationMs / 1000).toFixed(3)} s，超出合理范围`,
    };
  }

  return { ...suggestion, deltaMs, trustworthy: true, suggestedOffsetMs: deltaMs };
}

/**
 * 探测结果里值得写进工程的那部分。
 *
 * `probed` 是「画幅 + 时长」的记录值（SPEC：不参与规格校验，出片以 ffprobe 实测为准），
 * 所以只保留这六个字段。编码、像素格式、色深、帧率是素材事实，随响应交给界面展示，
 * 不进 `project.json`。
 *
 * @param {{ width: number, height: number, sar: string, dar: string,
 *           rotation: number, durationSec: number }} spec
 */
function pickProbeRecord(spec) {
  const { width, height, sar, dar, rotation, durationSec } = spec;
  return { width, height, sar, dar, rotation, durationSec };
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
  assetRoots, realRoots, root, requestedAsset, requestedProject, { sendJson, sendErrors },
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
    let creationTime;
    let spec;
    try {
      const details = probeVideoDetails(resolved.absolutePath);
      const { creationTime: parsedCreationTime, ...probedSpec } = details;
      // 写回工程的 probed 只保留「画幅 + 时长」这组记录值（SPEC：probed 是探测记录，
      // 不参与规格校验）。编码 / 色深 / 帧率是素材事实，随响应返回给界面看，
      // 但不落盘——它们因素材而异，落盘只会让工程文件产生与布局无关的 diff。
      spec = probedSpec;
      probed = pickProbeRecord(probedSpec);
      creationTime = parsedCreationTime;
    } catch (error) {
      sendErrors(422, resolved.path, [`源视频探测失败：${error.message}`]);
      return;
    }
    // 建议值需要视频与 TCX 两条信息；TCX 读不到只降级为「不可信」，不让整个探测失败。
    const firstSample = readProjectFirstSampleTime(
      assetRoots, realRoots, projectResolved.absolutePath,
    );
    sendJson(200, {
      ok: true,
      path: resolved.path,
      relativePath,
      kind: 'video',
      probed,
      // 完整规格（含 codecName / pixFmt / bitDepth / frameRate），供界面提示素材事实；
      // 其中 bitDepth > 8 会在出片校验里被拒，编辑器提前说出来。
      spec,
      offsetSuggestion: buildOffsetSuggestion({ creationTime, probed, firstSample }),
    });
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
    sendJson(200, {
      ok: true,
      path: resolved.path,
      relativePath,
      kind: 'tcx',
      probed,
      // 首点时刻是建议偏移量的依据之一；展示在探测结果里，供使用者核对原始来源。
      firstSampleTime: activity.startTimeUtc,
      firstSampleSource: `TCX 首个 Trackpoint 时刻（${FIRST_SAMPLE_SOURCE}）`,
    });
    return;
  }

  sendErrors(422, resolved.path, [`暂不支持探测这种素材类型：${extension || '未知'}`]);
}

/**
 * 素材准入的只读事实：工程 → 源视频（含授权守卫）→ 实测规格 → 与 CLI 同源的转码计划。
 *
 * 估时不另造一套：`preparePlan` 是 CLI 自己的纯函数，端点只喂它真实探测结果与文件大小。
 * 派生物新鲜度同样复用合成源判定（1 s 容差），所以「已准备」与出片用的是同一把尺子。
 *
 * @returns {{ok:true, project:object, projectPath:string, projectDir:string,
 *            sourcePath:string, sourceProbe:object, plan:object,
 *            prepared:object} | {ok:false, status:number, message:string}}
 */
function resolvePrepareContext(assetRoots, realRoots, root, requestedProject, probeCache) {
  const resolved = resolveProjectPath(root, requestedProject);
  if (!resolved.ok) return resolved;
  if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
    return { ok: false, status: 404, message: `文件不存在：${resolved.relativePath}` };
  }
  // 工程文件一变（保存、CLI 写入 prepared），派生物新鲜度就必须重算，不能复用旧探测。
  probeCache?.noteProject(resolved.absolutePath);
  const probe = probeCache === undefined
    ? probeVideoDetails
    : (filePath) => probeCache.probe(filePath);

  let project;
  try {
    project = JSON.parse(readFileSync(resolved.absolutePath, 'utf8'));
  } catch (error) {
    return { ok: false, status: 422, message: `project.json 不是合法 JSON：${error.message}` };
  }
  if (typeof project?.sourceVideo?.path !== 'string' || project.sourceVideo.path.trim() === '') {
    return { ok: false, status: 422, message: '当前工程没有指定源视频，无法准备 8 bit 副本' };
  }

  const video = resolveProjectVideo(assetRoots, realRoots, resolved.absolutePath);
  if (!video.ok) return video;

  let sourceProbe;
  let sourceSizeBytes;
  try {
    sourceProbe = probe(video.absolutePath);
    sourceSizeBytes = statSync(video.absolutePath).size;
  } catch (error) {
    return { ok: false, status: 422, message: `源视频探测失败：${error.message}` };
  }

  const projectDir = path.dirname(resolved.absolutePath);
  let plan;
  try {
    plan = preparePlan({ project, projectDir, sourceProbe, sourceSizeBytes });
  } catch (error) {
    return { ok: false, status: 422, message: error.message };
  }

  let composite;
  try {
    composite = resolveCompositingSource({
      project, projectDir, sourcePath: project.sourceVideo.path, probe,
    });
  } catch (error) {
    return { ok: false, status: 422, message: `派生物新鲜度判定失败：${error.message}` };
  }
  const record = project.sourceVideo.prepared ?? null;
  const ready = composite.videoSource === 'prepared';
  const prepared = {
    status: ready ? 'ready' : record === null ? 'none' : 'stale',
    ready,
    record,
    reason: composite.warnings.length > 0 ? composite.warnings.join('；') : null,
    toleranceSec: PROBED_DURATION_TOLERANCE_SEC,
  };

  return {
    ok: true,
    project,
    projectPath: resolved.absolutePath,
    projectDir,
    relativePath: resolved.relativePath,
    sourcePath: video.absolutePath,
    sourceProbe,
    sourceSizeBytes,
    plan,
    prepared,
  };
}

/** GET /api/prepare 的响应里只放界面需要的事实，不把内部 pid / 临时文件名透出去。 */
function prepareSnapshot(context) {
  const { plan, sourceProbe, prepared, relativePath } = context;
  return {
    project: relativePath,
    source: context.project.sourceVideo.path,
    spec: {
      codecName: sourceProbe.codecName ?? null,
      pixFmt: sourceProbe.pixFmt ?? null,
      bitDepth: sourceProbe.bitDepth ?? null,
      frameRateText: sourceProbe.frameRateText ?? null,
      durationSec: sourceProbe.durationSec ?? null,
    },
    probed: pickProbeRecord(sourceProbe),
    action: plan.action,
    reason: plan.reason,
    estimate: plan.estimate,
    derivedPath: plan.derivedRelativePath,
    command: plan.command,
    prepared,
  };
}

// ---------------------------------------------------------------------------
// 交互式时间轴原型（Q5–Q8）：真实数据下发 + 源视频 Range 流。
// 这两个端点只服务 docs/prototypes/timeline-calibration.html，不改正式编辑器行为。
// ---------------------------------------------------------------------------

/**
 * 从工程配置解析源视频绝对路径，并做授权根 + 真实路径双重守卫。
 * @returns {{ok:true, absolutePath:string} | {ok:false, status:number, message:string}}
 */
function resolveProjectVideo(assetRoots, realRoots, projectAbsolutePath) {
  let project;
  try {
    project = JSON.parse(readFileSync(projectAbsolutePath, 'utf8'));
  } catch (error) {
    return { ok: false, status: 422, message: `工程配置无法读取：${error.message}` };
  }
  const videoPath = project?.sourceVideo?.path;
  if (typeof videoPath !== 'string' || videoPath.trim() === '') {
    return { ok: false, status: 422, message: '当前工程没有指定源视频' };
  }
  const absolute = path.resolve(path.dirname(projectAbsolutePath), videoPath.trim());
  if (!isInsideRoots(assetRoots.map((root) => root.lexical), absolute)) {
    return { ok: false, status: 403, message: '源视频不在授权根目录内' };
  }
  let real;
  try {
    real = realpathSync(absolute);
  } catch {
    return { ok: false, status: 404, message: `源视频不存在：${videoPath}` };
  }
  if (!isInsideRoots(realRoots, real)) {
    return { ok: false, status: 403, message: '源视频经真实路径解析后不在授权根目录内' };
  }
  return { ok: true, absolutePath: real };
}

/**
 * `GET /api/timeline/data`：把当前工程的真实活动数据一次性下发到浏览器。
 *
 * 浏览器端据此调用 `buildMotion` + `createHudRenderer` 本地插值与绘制，
 * 拖动时间轴和偏移滑块都不产生网络往返——这是 Q7「零延迟」的前提。
 * 视频本体走 `/api/timeline/video`，数据端点只给 URL，不下发大文件。
 */
function handleTimelineData(root, requestedProject, assetRoots, realRoots, { sendJson, sendErrors }) {
  const resolved = resolveProjectPath(root, requestedProject);
  if (!resolved.ok) {
    sendErrors(resolved.status, requestedProject ?? undefined, [resolved.message]);
    return;
  }

  let project;
  try {
    project = JSON.parse(readFileSync(resolved.absolutePath, 'utf8'));
  } catch (error) {
    sendErrors(422, resolved.relativePath, [`工程配置无法读取：${error.message}`]);
    return;
  }
  // 校准页把 config 原样 spread 进 PUT；这里先丢弃遗留字段，保存才不会被 Schema 拒绝（ADR 0021）。
  project = stripLegacySourcePreset(project);

  const tcxPath = project?.tcx?.path;
  if (typeof tcxPath !== 'string' || tcxPath.trim() === '') {
    sendErrors(422, resolved.relativePath, ['当前工程没有指定运动记录文件（TCX）']);
    return;
  }
  const absoluteTcx = path.resolve(path.dirname(resolved.absolutePath), tcxPath.trim());
  if (!isInsideRoots(assetRoots.map((assetRoot) => assetRoot.lexical), absoluteTcx)) {
    sendErrors(403, tcxPath, ['运动记录文件不在授权根目录内']);
    return;
  }
  let realTcx;
  try {
    realTcx = realpathSync(absoluteTcx);
  } catch {
    sendErrors(404, tcxPath, [`运动记录文件不存在：${tcxPath}`]);
    return;
  }
  if (!isInsideRoots(realRoots, realTcx)) {
    sendErrors(403, tcxPath, ['运动记录文件经真实路径解析后不在授权根目录内']);
    return;
  }

  let activity;
  try {
    activity = readTcx(realTcx);
  } catch (error) {
    sendErrors(422, tcxPath, [`运动记录文件（TCX）解析失败：${error.message}`]);
    return;
  }

  const video = resolveProjectVideo(assetRoots, realRoots, resolved.absolutePath);
  if (!video.ok) {
    sendErrors(video.status, resolved.relativePath, [video.message]);
    return;
  }

  const fps = project?.output?.fps;
  const durationSec = project?.sourceVideo?.probed?.durationSec;
  if (!Number.isFinite(fps) || fps <= 0 || !Number.isFinite(durationSec) || durationSec <= 0) {
    sendErrors(422, resolved.relativePath, ['工程缺少有效的 output.fps 或 sourceVideo.probed.durationSec']);
    return;
  }

  sendJson(200, {
    ok: true,
    projectPath: resolved.relativePath,
    config: project,
    // ADR 0019：校准页 / 时间轴下发的画幅就是工程唯一的画布预设。
    preset: resolvePreset(projectPreset(project)),
    activity,
    fps,
    durationSec,
    // 与 cli/render.mjs:254 同一定义：totalFrames = round(durationSec × fps)。
    totalFrames: Math.round(durationSec * fps),
    alignmentOffsetMs: project.alignmentOffsetMs ?? 0,
    videoUrl: `/api/timeline/video?project=${encodeURIComponent(resolved.relativePath)}`,
  });
}

/**
 * `GET /api/timeline/video`：支持 Range 的源视频流。
 *
 * 浏览器拖动时间轴靠 HTTP Range 定位，不支持 Range 就只能整片下载（本样本 6.6 GB），
 * 拖动会完全不可用。响应严格按 RFC 9110：单段 `bytes=start-end`，否则 416 并在 Content-Range 里给出总长。
 */
function handleTimelineVideo(
  root, requestedProject, assetRoots, realRoots, request, response, sendErrors,
) {
  const resolved = resolveProjectPath(root, requestedProject);
  if (!resolved.ok) {
    sendErrors(resolved.status, requestedProject ?? undefined, [resolved.message]);
    return;
  }
  const video = resolveProjectVideo(assetRoots, realRoots, resolved.absolutePath);
  if (!video.ok) {
    sendErrors(video.status, resolved.relativePath, [video.message]);
    return;
  }

  const total = statSync(video.absolutePath).size;
  let start = 0;
  let end = total - 1;
  const rangeHeader = request.headers.range;

  if (rangeHeader !== undefined) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (match === null || (match[1] === '' && match[2] === '')) {
      response.writeHead(416, { 'content-range': `bytes */${total}` });
      response.end();
      return;
    }
    if (match[1] !== '') start = Number(match[1]);
    if (match[2] !== '') end = Number(match[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end)
      || start < 0 || end < start || start >= total) {
      response.writeHead(416, { 'content-range': `bytes */${total}` });
      response.end();
      return;
    }
    end = Math.min(end, total - 1);
  }

  const headers = {
    'content-type': 'video/mp4',
    'accept-ranges': 'bytes',
    'content-length': end - start + 1,
    'cache-control': 'no-store',
  };
  if (rangeHeader !== undefined) headers['content-range'] = `bytes ${start}-${end}/${total}`;
  response.writeHead(rangeHeader === undefined ? 200 : 206, headers);
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  // 浏览器 seek 会取消上一个未读完的 Range 请求；流与响应互相转发错误并静默清理，
  // 避免 EPIPE / ERR_STREAM_WRITE_AFTER_END 冒泡到全局 catch。
  const stream = createReadStream(video.absolutePath, { start, end });
  stream.on('error', () => response.destroy());
  response.on('close', () => stream.destroy());
  stream.pipe(response);
}

/**
 * 创建 HTTP 服务（不监听端口）。
 * @param {{ root?: string, allowRoots?: string[],
 *           probe?: (filePath: string) => object }} [options]
 *   `probe` 只为测试注入计数 / 假探测；生产默认真实的 `probeVideoDetails`。
 */
export function createEditorServer({ root = REPO_ROOT, allowRoots, probe = probeVideoDetails } = {}) {
  const absoluteRoot = path.resolve(root);
  const assetRoots = normalizeRoots(allowRoots === undefined ? [absoluteRoot] : allowRoots);
  const realRoots = uniqueRealRoots(assetRoots);
  const { isInside } = createPathGuard([absoluteRoot]);

  /**
   * 素材准入的探测缓存：GET /api/prepare 每秒轮询，不能再每次都 spawn ffprobe。
   * 源视频 / 派生物按 mtime 缓存；project.json 一变就整体失效。
   */
  const prepareProbes = createProbeCache({ probe });

  /** 服务进程级单例渲染任务；进程重启即清空，结束后的报告保留到下一次启动。 */
  let renderTask = null;

  /** 当前任务的进程组控制面（只有在跑的任务才有）；取消、收尾与记录落定都用它。 */
  let renderRun = null;

  /** `/api/shutdown` 的幂等闸门：重复点击不重复收尾。 */
  let shuttingDown = false;

  /**
   * 暂停 / 恢复控制面（#38）：对 `renderRun.pgid` 整组投递信号，确认生效后才改任务状态。
   * 无内部状态（串行队列挂在 `renderRun` 上），一个服务实例一份即可。
   */
  const renderPause = createRenderPause();

  /**
   * 抽帧预览任务（#42）：轻量、无暂停、不落监管记录。
   * 与正式渲染共用同一个「同时只跑一个」的槽位；预览失败不碰 renderTask。
   */
  let previewTask = null;

  /**
   * 8 bit 派生物转码任务（#51 / #52）：**独立单例**。
   *
   * 刻意不进 `runningTask()`：转码读源视频、写 out/derived/，与预览的抽帧和正式渲染互不占用。
   * 转码期间预览与出片照常启动，出片门禁自行判断合成源是否已就绪。
   */
  let prepareTask = null;
  let prepareRun = null;

  /**
   * 成片交付（#61）：与渲染 / 预览 / 转码都无关的独立单例槽。
   *
   * 只有 `transferRun` 持有本次连接的 host / port / user / password，任务一终态就清空；
   * `transferTask` 只放可展示的任务快照，绝不回显凭据。两者都只存在进程内存，重启即空。
   */
  let transferTask = null;
  let transferRun = null;

  function runningPrepare() {
    if (prepareTask !== null && prepareTask.status === 'running') return prepareTask;
    return null;
  }

  /** 当前在跑的任务（渲染或预览）：单例互斥只认这一个判断，转码不占这个槽。 */
  function runningTask() {
    if (renderTask !== null && renderTask.status === 'running') return renderTask;
    if (previewTask !== null && previewTask.status === 'running') return previewTask;
    return null;
  }

  /** 本服务实例的启动时刻：写进监管记录，用于识别「已死的上一代服务」留下的记录。 */
  const serviceStartedAt = new Date().toISOString();

  /**
   * 启动对账（ADR-0008）：只做一次，且**在第一个渲染请求被接受之前**必须完成。
   *
   * 放在第一次 POST 而不是 listen 之前，是为了不拖慢页面打开；对账本身幂等，
   * 重复调用共用同一个 promise。
   */
  let reconcilePromise = null;
  function ensureReconciled() {
    if (reconcilePromise === null) {
      reconcilePromise = reconcileRuns({
        root: absoluteRoot,
        currentServicePid: process.pid,
        currentServiceStartedAt: serviceStartedAt,
      }).catch((error) => {
        // 对账失败不能把服务变成不可用：留下日志，仍允许新任务启动。
        console.error(`启动对账失败：${error.message}`);
        return null;
      });
    }
    return reconcilePromise;
  }

  /** GET /api/render：没有任务时明确返回 null；任务字段以服务端内存为唯一事实来源。 */
  function handleGetRender({ sendJson }) {
    sendJson(200, { ok: true, task: renderTask });
  }

  /** GET /api/preview：当前 / 最近一次预览任务；没有则 task:null（与 /api/render 同形状）。 */
  function handleGetPreview({ sendJson }) {
    sendJson(200, { ok: true, task: previewTask });
  }

  /** GET /api/prepare：任务快照 + 当前素材准入结论（含与 CLI 同源的估时）。 */
  function handleGetPrepare(requestedProject, { sendJson, sendErrors }) {
    const context = resolvePrepareContext(
      assetRoots, realRoots, absoluteRoot, requestedProject, prepareProbes,
    );
    if (!context.ok) {
      sendErrors(context.status, requestedProject ?? undefined, [context.message]);
      return;
    }
    sendJson(200, { ok: true, task: prepareTask, snapshot: prepareSnapshot(context) });
  }

  /** 预览图的可读 URL：写入时按仓库根算相对路径，读取时只认 `out/preview/` 之下。 */
  function previewImageUrl(absolutePngPath) {
    const relative = path.relative(absoluteRoot, absolutePngPath).split(path.sep).join('/');
    return `/api/preview/image?path=${encodeURIComponent(relative)}`;
  }

  /**
   * 启动抽帧预览 CLI：进度协议、受管启动与渲染一致，但不写监管记录、不占临时成片。
   *
   * 预览没有暂停 / 取消：它以 `--supervised` 随服务进程组存活，服务被强杀时由 CLI 的
   * 父进程看门狗整组退出；正常结束时只保留产物目录与 manifest。
   */
  function launchPreview(task, absoluteProjectPath, absolutePreviewDir) {
    const child = spawn(process.execPath, [
      RENDER_CLI,
      '--progress',
      '--supervised',
      '--preview',
      '--project', absoluteProjectPath,
      '--preset', task.preset,
      '--preview-frames', String(task.frames),
      '--preview-dir', absolutePreviewDir,
    ], {
      shell: false, cwd: REPO_ROOT, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pid = child.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error('预览 CLI 启动失败：没有拿到进程 pid');
    }
    task.pgid = pid;

    child.stdin.on('error', () => { /* CLI 退出后写管道失败属正常收尾 */ });
    child.stdin.end('\n');

    let stderr = '';
    let settled = false;

    const lines = createLineBuffer((line) => {
      applyProgressToTask(task, line);
      // 活动流与逐张图片走独立投影：preview-frame 不能混进 progress（ADR-0013）。
      applyPreviewActivityToTask(task, line, {
        toImageUrl: (frameIndex) => previewImageUrl(
          path.join(absolutePreviewDir, `frame-${String(frameIndex).padStart(6, '0')}.png`),
        ),
      });
    });
    child.stdout.on('data', (chunk) => lines.push(chunk));
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    /** 成功时把 manifest 读成任务快照：帧号、时间点与可读 URL 都由产物决定。 */
    function attachManifest() {
      const manifest = JSON.parse(
        readFileSync(path.join(absolutePreviewDir, 'manifest.json'), 'utf8'),
      );
      task.manifest = manifest;
      task.dir = path.relative(absoluteRoot, absolutePreviewDir).split(path.sep).join('/');
      task.images = manifest.frames.map((frame, index) => ({
        ...frame,
        index: index + 1,
        total: manifest.frames.length,
        url: previewImageUrl(frame.path),
      }));
    }

    function settle(exitCode, fallbackError, signal = null) {
      if (settled) return;
      settled = true;

      // 预览没有 `lastProgress` 字段，也不设 `cancelRequestedAt`（没有取消入口）；
      // 共用前缀仍会识别取消态，只是为了三份 settle 保持同一形状（ADR-0009）。
      const { canceled } = beginTaskSettlement(task, {
        lines, stderr, exitCode, snapshotProgress: false,
      });
      if (canceled) return;

      if (exitCode === 0) {
        try {
          attachManifest();
          settleTaskSuccess(task);
          appendActivityEvent(task, {
            at: task.finishedAt, kind: 'success',
            text: `完成：${task.images.length} 张预览图 · ${task.dir}`,
          });
        } catch (error) {
          task.progress = settleProgress(task, 'failure').progress;
          task.status = 'failure';
          task.error = `预览完成但产物读取失败：${error.message}`;
          appendActivityEvent(task, {
            at: task.finishedAt, kind: 'failure',
            text: `失败：预览完成但产物读取失败：${error.message}`,
          });
        }
        return;
      }

      settleTaskFailure(task, {
        stderr, fallbackError, exitCode, cliLabel: '预览 CLI',
      });
      appendActivityEvent(task, {
        at: task.finishedAt, kind: 'failure',
        text: `失败：${String(task.error).split('\n')[0]}`,
      });
    }

    child.on('error', (error) => {
      settle(null, `预览 CLI 启动失败：${error.message}`);
    });
    child.on('close', (code, signal) => {
      settle(code, '', signal);
    });
  }

  /**
   * POST /api/preview：`{project, preset?, frames?}`。
   *
   * 忙检查与原子占用必须 FIRST（与 /api/render 同一套单例）：渲染在跑、预览在跑都 409，
   * 不排队。占用之后的校验失败会归还槽位，上一次正式渲染任务与报告完全不受影响。
   */
  async function handlePostPreview(payload, { sendJson, sendErrors }) {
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

    // 与渲染共用启动对账：上一代服务留下的进程组不能和本次预览抢同一个工程目录。
    await ensureReconciled();

    const running = runningTask();
    if (running !== null) {
      sendJson(409, {
        ok: false,
        errors: ['已有渲染或预览任务正在运行，请等待当前任务结束后再启动'],
        task: running,
      });
      return;
    }

    const previousTask = previewTask;
    const task = { status: 'running' };
    previewTask = task;
    const reject = (status, requestedPath, errors) => {
      previewTask = previousTask;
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

      // 工程只有一个画布预设（ADR 0019）：请求里带 preset 时只作一致性断言，不再有「选一个」的余地。
      const projectPresetId = projectPreset(project);
      const requested = typeof body.preset === 'string' ? body.preset.trim() : '';
      if (requested !== '' && requested !== projectPresetId) {
        reject(422, resolved.relativePath, [
          `请求的 preset ${JSON.stringify(requested)} 与工程画布预设 ${JSON.stringify(projectPresetId)} 不一致`,
        ]);
        return;
      }
      const preset = projectPresetId;

      const frames = body.frames === undefined ? DEFAULT_PREVIEW_FRAMES : Number(body.frames);
      if (!Number.isInteger(frames) || frames < 1) {
        reject(422, resolved.relativePath, [
          `抽帧数量必须是正整数，实际为 ${JSON.stringify(body.frames)}`,
        ]);
        return;
      }

      // 产物目录固定按 project.json 所在目录解析；仍要求最终落在服务根内。
      const previewDir = path.join(
        path.dirname(resolved.absolutePath), 'out/preview', previewTimestamp(),
      );
      if (!isInsideRoots([absoluteRoot], previewDir)) {
        reject(403, resolved.relativePath, ['预览目录越界：解析后不在仓库目录内']);
        return;
      }
      const realCheck = checkRealAncestor(absoluteRoot, previewDir);
      if (!realCheck.ok) {
        reject(403, resolved.relativePath, [`预览目录校验失败：${realCheck.message}`]);
        return;
      }

      const snapshot = createProgressSnapshot();
      Object.assign(task, {
        project: resolved.relativePath,
        preset,
        frames,
        dir: path.relative(absoluteRoot, previewDir).split(path.sep).join('/'),
        startedAt: new Date().toISOString(),
        finishedAt: undefined,
        exitCode: undefined,
        stage: snapshot.stage,
        progress: snapshot.progress,
        report: snapshot.report,
        manifest: null,
        images: [],
        events: [],
      });
      appendActivityEvent(task, {
        at: task.startedAt,
        kind: 'start',
        text: `开始抽帧预览 · 预设 ${preset} · 数量 ${frames}`,
      });

      try {
        launchPreview(task, resolved.absolutePath, previewDir);
      } catch (error) {
        previewTask = previousTask;
        throw error;
      }
      sendJson(202, { ok: true, task: { ...task } });
    } catch (error) {
      previewTask = previousTask;
      throw error;
    }
  }

  /**
   * 启动独立的 8 bit 转码 CLI。
   *
   * 与渲染同构：detached 进程组 + `--supervised` 启动闸门 + 落盘监管记录 + NDJSON 行缓冲。
   * 唯一差别是它有自己的单例槽（转码期间预览仍可启动）与自己的临时派生物清理。
   */
  function launchPrepare(task, context) {
    const child = spawn(process.execPath, [
      PREPARE_CLI,
      '--progress',
      '--supervised',
      '--project', context.projectPath,
    ], {
      shell: false, cwd: REPO_ROOT, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pid = child.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error('转码 CLI 启动失败：没有拿到进程 pid');
    }
    const pgid = pid;

    // 临时派生物名带 CLI 的 pid；必须按 child.pid 重算，才能与 CLI 实际写的文件一致。
    const plan = preparePlan({
      project: context.project,
      projectDir: context.projectDir,
      sourceProbe: context.sourceProbe,
      sourceSizeBytes: context.sourceSizeBytes,
      pid: pgid,
    });
    const runId = newRunId();
    const recordFile = runRecordPathOf(absoluteRoot, runId);
    const startedAt = new Date().toISOString();
    const run = {
      task,
      child,
      runId,
      pgid,
      targetPath: plan.derivedPath,
      tempPath: plan.tempPath,
      recordFile,
      settled: false,
      closed: new Promise((resolve) => {
        child.once('close', (code, signal) => resolve({ code, signal }));
        child.once('error', () => resolve({ code: null, signal: null }));
      }),
    };
    task.pgid = pgid;

    try {
      writeRunRecord(recordFile, {
        version: RUN_RECORD_VERSION,
        runId,
        kind: 'prepare',
        phase: 'running',
        servicePid: process.pid,
        serviceStartedAt,
        cliPid: pid,
        pgid,
        startedAt,
        commandMatch: PREPARE_CLI,
        projectPath: context.projectPath,
        targetPath: run.targetPath,
        tempPath: run.tempPath,
      });
    } catch (error) {
      try { process.kill(-pgid, 'SIGKILL'); } catch { /* 组已经空了 */ }
      throw new Error(`转码监管记录写入失败：${error.message}（${recordFile}）`);
    }

    prepareRun = run;

    child.stdin.on('error', () => { /* CLI 退出后写管道失败属正常收尾 */ });
    child.stdin.end('\n');

    let stderr = '';
    const lines = createLineBuffer((line) => applyProgressToTask(task, line));
    child.stdout.on('data', (chunk) => lines.push(chunk));
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    function writeRunPhase(phase, patch = {}) {
      try {
        updateRunRecord(recordFile, { phase, ...patch });
      } catch (error) {
        console.error(`转码监管记录落定失败（${phase}）：${error.message}（${recordFile}）`);
      }
    }

    function settle(exitCode, fallbackError, signal = null) {
      const { canceled } = beginTaskSettlement(task, { lines, stderr, exitCode });
      // 取消进行中只有取消流程能把终态落定为 canceled：这里只吸收输出与退出事实。
      if (canceled) return;

      if (exitCode === 0) {
        settleTaskSuccess(task);
        try {
          const saved = JSON.parse(readFileSync(context.projectPath, 'utf8'));
          task.prepared = saved.sourceVideo?.prepared ?? null;
        } catch {
          task.prepared = null;
        }
        writeRunPhase('finished', { exit: { code: 0, signal }, finishedAt: task.finishedAt });
        return;
      }

      settleTaskFailure(task, {
        stderr, fallbackError, exitCode, cliLabel: '转码 CLI',
      });
      writeRunPhase('failed', { exit: { code: exitCode, signal }, finishedAt: task.finishedAt });
    }

    run.settle = settle;
    run.stderrTail = () => stderr.trim().slice(-STDERR_TAIL_CHARS);
    run.writeRunPhase = writeRunPhase;

    child.on('error', (error) => {
      if (run.settled) return;
      run.settled = true;
      settle(null, `转码 CLI 启动失败：${error.message}`);
    });
    child.on('close', (code, signal) => {
      if (run.settled) return;
      run.settled = true;
      settle(code, '', signal);
    });
  }

  /**
   * 取消的进程组部分：SIGTERM 整组 → 等 ≤ 3 s → 仍未消失则 SIGKILL 整组 → 再等 ≤ 2 s。
   *
   * 渲染与转码共用这段信号升级顺序（ADR-0009 / Q32）；差异只在调用前的准备
   * （渲染要先从暂停态 SIGCONT）与调用后的终态字段 / 清理目标，留在各自的函数里。
   *
   * @returns {Promise<{ release: object|null, term: object, clearedMs: number|null, forcedKill: boolean }>}
   */
  async function terminateRunGroup({ pgid, beforeTerm = null }) {
    const release = beforeTerm === null ? null : await beforeTerm();
    const term = signalGroup(pgid, 'SIGTERM');
    let clearedMs = term.alreadyGone === true ? 0 : await waitGroupGone(pgid, CANCEL_TERM_WAIT_MS);
    let forcedKill = false;
    if (clearedMs === null) {
      forcedKill = true;
      signalGroup(pgid, 'SIGKILL');
      clearedMs = await waitGroupGone(pgid, CANCEL_KILL_WAIT_MS);
    }
    return { release, term, clearedMs, forcedKill };
  }

  /**
   * 取消转码：SIGTERM 整组 → 等 → 必要时 SIGKILL → 确认消失 → 删临时派生物 → canceled。
   * 任一步没达成都不谎报取消；正常退出赢了竞速时如实报成功。
   *
   * 与渲染的 `finishCancel` 的刻意差异（ADR-0009 要求同类规则只有一份，差异必须写下来）：
   * - 转码没有暂停能力，因此没有 `releaseForCancel` / `pausedAt` 一类的字段；
   * - 转码任务快照没有 `lastProgress`，清理目标来自 `run.targetPath` 而不是 `task.out`；
   * - 错误文案点名「转码 / 派生物」，监管记录字段保持一致。
   */
  async function finishPrepareCancel(run) {
    const { task, pgid } = run;
    const { term, clearedMs, forcedKill } = await terminateRunGroup({ pgid });
    if (!run.settled) await Promise.race([run.closed, sleep(CANCEL_CLOSE_WAIT_MS)]);

    if (task.exitCode === 0) {
      task.status = 'success';
      task.finishedAt = task.finishedAt ?? new Date().toISOString();
      task.progress = settleProgress(task, 'success').progress;
      run.writeRunPhase('finished', {
        exit: { code: 0, signal: null },
        finishedAt: task.finishedAt,
        cancel: { requestedAt: task.cancelRequestedAt, lostRaceToSuccess: true },
      });
      return;
    }

    const finishedAt = task.finishedAt ?? new Date().toISOString();
    const exitFacts = {
      finishedAt,
      exit: { code: task.exitCode ?? null, signal: forcedKill ? 'SIGKILL' : 'SIGTERM' },
      cancel: {
        requestedAt: task.cancelRequestedAt,
        termSent: term.ok,
        alreadyGone: term.alreadyGone === true,
        forcedKill,
        clearedAfterMs: clearedMs,
      },
    };
    if (clearedMs === null) {
      task.status = 'failure';
      task.finishedAt = finishedAt;
      task.lastProgress = task.lastProgress ?? { ...task.progress };
      task.error = `取消失败：转码进程组 ${pgid} 在 SIGTERM / SIGKILL 之后仍未退出，`
        + `临时派生物未清理：${run.tempPath}`;
      run.writeRunPhase('cleanup-failed', exitFacts);
      return;
    }

    const cleanup = discardTempOutput({ tempPath: run.tempPath, outputPath: run.targetPath });
    if (cleanup.error !== null) {
      task.status = 'failure';
      task.finishedAt = finishedAt;
      task.lastProgress = task.lastProgress ?? { ...task.progress };
      task.error = `转码进程已终止，但临时派生物清理失败：${cleanup.error.message}（${run.tempPath}）`;
      run.writeRunPhase('cleanup-failed', {
        ...exitFacts,
        cleanup: { removed: false, reason: cleanup.error.message, path: run.tempPath },
      });
      return;
    }

    task.status = 'canceled';
    task.canceledAt = new Date().toISOString();
    task.finishedAt = finishedAt;
    task.progress = settleProgress(task, 'failure').progress;
    task.lastProgress = task.lastProgress ?? { ...task.progress };
    run.writeRunPhase('aborted', {
      ...exitFacts,
      canceledAt: task.canceledAt,
      cleanup: { removed: cleanup.removed, path: run.tempPath },
    });
  }

  /** POST /api/prepare/cancel：无请求体；没任务 / 已终态 / 取消中都是 200 + 当前快照。 */
  function handlePostPrepareCancel({ sendJson }) {
    const task = prepareTask;
    if (task === null || task.status !== 'running' || task.cancelRequestedAt !== undefined) {
      sendJson(200, { ok: true, task });
      return;
    }
    task.cancelRequestedAt = new Date().toISOString();
    const run = prepareRun;
    if (run === null || run.task !== task) {
      task.status = 'failure';
      task.finishedAt = new Date().toISOString();
      task.error = '取消失败：找不到当前转码任务的进程组记录，请检查是否仍有 FFmpeg 在写文件';
      sendJson(200, { ok: true, task });
      return;
    }
    run.cancelPromise = finishPrepareCancel(run).catch((error) => {
      task.status = 'failure';
      task.finishedAt = task.finishedAt ?? new Date().toISOString();
      task.error = `取消失败：${error.message}`;
    });
    sendJson(200, { ok: true, task });
  }

  /**
   * POST /api/prepare：`{project}`。独立单例：并发第二次 409；校验失败归还槽位。
   * 明确拒绝「已是 8 bit」与 HDR 等不支持范围，不让界面误以为任务已经启动。
   */
  async function handlePostPrepare(payload, { sendJson, sendErrors }) {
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

    await ensureReconciled();

    const running = runningPrepare();
    if (running !== null) {
      sendJson(409, {
        ok: false,
        errors: ['已有 8 bit 副本转码任务正在运行，请等待当前任务结束后再启动'],
        task: running,
      });
      return;
    }

    const previousTask = prepareTask;
    const task = { status: 'running' };
    prepareTask = task;
    const reject = (status, requestedPath, errors) => {
      prepareTask = previousTask;
      sendErrors(status, requestedPath, errors);
    };

    try {
      const context = resolvePrepareContext(
        assetRoots, realRoots, absoluteRoot, body.project ?? null, prepareProbes,
      );
      if (!context.ok) {
        reject(context.status, body.project, [context.message]);
        return;
      }
      if (context.plan.action === 'reject' || context.plan.action === 'skip') {
        reject(422, body.project, [context.plan.reason ?? '当前源视频不满足转码条件']);
        return;
      }

      const snapshot = createProgressSnapshot();
      Object.assign(task, {
        project: context.relativePath,
        source: context.project.sourceVideo.path,
        derivedPath: context.plan.derivedRelativePath,
        estimate: context.plan.estimate,
        plan: {
          action: context.plan.action,
          reason: context.plan.reason,
          derivedPath: context.plan.derivedRelativePath,
          command: context.plan.command,
        },
        startedAt: new Date().toISOString(),
        finishedAt: undefined,
        exitCode: undefined,
        stage: snapshot.stage,
        progress: snapshot.progress,
        report: snapshot.report,
      });

      try {
        launchPrepare(task, context);
      } catch (error) {
        prepareTask = previousTask;
        throw error;
      }
      sendJson(202, { ok: true, task: { ...task } });
    } catch (error) {
      prepareTask = previousTask;
      throw error;
    }
  }

  /**
   * 预览图只允许来自 `…/out/preview/` 之下。
   *
   * 只靠「仓库根内」不够：那会把 project.json、基准图、使用者任意 PNG 都变成可读资源。
   * 预览产物目录是唯一合法的图源，所以按路径段判定（`..` 已经在解析时归一化掉），
   * 且要求 `preview` 之后还有至少一段（目录本身不可读）。
   */
  function isInsidePreviewDir(relativePath) {
    const segments = relativePath.split(path.sep);
    for (let index = 0; index + 2 < segments.length; index += 1) {
      if (segments[index] === 'out' && segments[index + 1] === 'preview') return true;
    }
    return false;
  }

  /** GET /api/preview/image?path=<相对仓库根>：只读预览产物 PNG 的端点。 */
  function handlePreviewImage(requestedPath, response, sendErrors) {
    const requested = requestedPath === null || requestedPath === undefined
      ? ''
      : String(requestedPath).trim();
    const outside = () => sendErrors(403, requested || undefined, [
      '预览图越界：只允许读取 out/preview/ 下的预览图',
    ]);

    if (requested === '') {
      outside();
      return;
    }

    // 通用守卫仍先跑一遍：绝对路径、空字符、符号链接逃逸都由同一套规则挡下；
    // 但本端点的答复统一成 403，不靠状态码差异透露仓库里有什么。
    const guard = createPathGuard([absoluteRoot]);
    const resolved = guard.resolve(requested);
    if (!resolved.ok) {
      outside();
      return;
    }
    if (!isInsidePreviewDir(resolved.relativePath)) {
      outside();
      return;
    }
    if (path.extname(resolved.absolutePath).toLowerCase() !== '.png') {
      sendErrors(400, requestedPath, ['预览图只允许 PNG 文件']);
      return;
    }
    if (!existsSync(resolved.absolutePath) || !statSync(resolved.absolutePath).isFile()) {
      sendErrors(404, requestedPath, [`文件不存在：${resolved.relativePath}`]);
      return;
    }
    response.writeHead(200, {
      'content-type': 'image/png',
      'cache-control': 'no-store',
    });
    createReadStream(resolved.absolutePath).pipe(response);
  }

  /**
   * 以参数数组启动真正出片的 CLI，并持续消费两个输出流，避免长报告填满管道缓冲后卡死。
   *
   * `--progress` 让 CLI 在 stdout 上逐行发 NDJSON 事件：这里按行解析，只把 stage / progress /
   * report 三类事件应用到一个纯状态模块（editor/render-progress.mjs），非法、未知、重复、
   * 乱序的行一律由模块忽略。进程 close 后才把报告、退出码与终态写回任务；不复制任何渲染逻辑。
   *
   * 进程形态（ADR-0008）：`detached: true` 让 CLI 自建进程组（pid === pgid），FFmpeg 继承同组，
   * 这样「按组终止」既不会连服务一起杀，也能收走 FFmpeg。`--supervised` 是两件事：
   * 1) CLI 先等 stdin 的一行启动信号再渲染；本函数在**写完监管记录之后**才放行，
   *    因此「记录先于第一帧」是硬保证（服务在放行前死掉，CLI 读到 EOF 就自行退出）；
   * 2) CLI 内嵌父进程存活看门狗（服务被 SIGKILL 时整组自杀）。
   */
  function launchRender(task, absoluteProjectPath, absoluteOut) {
    const runId = newRunId();
    const recordFile = runRecordPathOf(absoluteRoot, runId);
    const child = spawn(process.execPath, [
      RENDER_CLI,
      '--progress',
      '--supervised',
      '--project', absoluteProjectPath,
      '--preset', task.preset,
      '--out', absoluteOut,
    ], {
      shell: false, cwd: REPO_ROOT, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pid = child.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error('渲染 CLI 启动失败：没有拿到进程 pid');
    }

    // detached 下 CLI 自己就是组长，pid 即 pgid；临时成片名里的 pid 与它一致。
    const pgid = pid;
    const tempPath = tempOutputPath(absoluteOut, pgid);
    const startedAt = new Date().toISOString();
    const run = {
      task,
      child,
      runId,
      pgid,
      tempPath,
      recordFile,
      settled: false,
      closed: new Promise((resolve) => {
        child.once('close', (code, signal) => resolve({ code, signal }));
        child.once('error', () => resolve({ code: null, signal: null }));
      }),
    };
    // `runId` 只进落盘记录与内部 run 句柄，不进对外任务快照（规格 Out of Scope：不引入任务 ID）；
    // `pgid` 保留：它是进程组诊断信息，取消与暂停都要靠它，不是任务标识。
    task.pgid = pgid;

    // 记录必须在这一刻同步落盘：202 与新任务的第一帧都排在它之后。
    try {
      writeRunRecord(recordFile, {
        version: RUN_RECORD_VERSION,
        runId,
        phase: 'running',
        servicePid: process.pid,
        serviceStartedAt,
        cliPid: pid,
        pgid,
        startedAt,
        // 对账时的命令行标识：组长命令行必须包含它（这里是 CLI 的绝对路径）。
        commandMatch: RENDER_CLI,
        projectPath: absoluteProjectPath,
        preset: task.preset,
        targetPath: absoluteOut,
        tempPath,
      });
    } catch (error) {
      try { process.kill(-pgid, 'SIGKILL'); } catch { /* 组已经空了 */ }
      throw new Error(`渲染监管记录写入失败：${error.message}（${recordFile}）`);
    }

    renderRun = run;

    // 放行：CLI 收到这一行才开始校验与渲染；服务在放行前死掉时 stdin 直接 EOF，CLI 自行退出。
    child.stdin.on('error', () => { /* CLI 退出后写管道失败属正常收尾 */ });
    child.stdin.end('\n');

    let stderr = '';

    // 行缓冲与「一行进、快照出」的解析与预览共用同一份实现（editor/supervised-task.mjs）。
    const lines = createLineBuffer((line) => applyProgressToTask(task, line));
    child.stdout.on('data', (chunk) => lines.push(chunk));
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    /** stderr 尾部：终态要能诊断「为什么停的」，但不必把整段日志塞进任务快照。 */
    const stderrTail = () => stderr.trim().slice(-STDERR_TAIL_CHARS);

    /** 落定监管记录；失败只写日志，不影响任务状态（记录是诊断资产，不是正确性依赖）。 */
    function writeRunPhase(phase, patch = {}) {
      try {
        updateRunRecord(recordFile, { phase, ...patch });
      } catch (error) {
        console.error(`渲染监管记录落定失败（${phase}）：${error.message}（${recordFile}）`);
      }
    }

    function settle(exitCode, fallbackError, signal = null) {
      const { canceled } = beginTaskSettlement(task, { lines, stderr, exitCode });
      // 取消进行中：终态只能由取消流程在「确认进程组退出 + 清理完成」后落定（ADR-0009 取消一节）。
      // 这里保留退出码、日志与最后进度，但绝不改 status、也不落记录终态。
      if (canceled) return;

      if (exitCode === 0) {
        // 成功：百分比 100 只在这里落定（CLI 已完成成片检查与报告），报告来自 report 事件。
        settleTaskSuccess(task);
        writeRunPhase('finished', { exit: { code: 0, signal }, finishedAt: task.finishedAt });
        return;
      }

      // 失败：CLI 按协议不发 report 事件，错误全文在 stderr；stdout 是 NDJSON，不能当报告。
      settleTaskFailure(task, {
        stderr, fallbackError, exitCode, cliLabel: '渲染 CLI',
      });
      writeRunPhase('failed', { exit: { code: exitCode, signal }, finishedAt: task.finishedAt });
    }

    run.settle = settle;
    run.stderrTail = stderrTail;
    run.writeRunPhase = writeRunPhase;

    child.on('error', (error) => {
      if (run.settled) return;
      run.settled = true;
      settle(null, `渲染 CLI 启动失败：${error.message}`);
    });
    child.on('close', (code, signal) => {
      // 启动失败时 error 会先落定一次，紧随其后的 close 不再覆盖结果。
      if (run.settled) return;
      run.settled = true;
      settle(code, '', signal);
    });
  }

  /**
   * 取消一个正在跑的渲染（后台执行，HTTP 只返回当前快照）。
   *
   * 顺序是硬要求：`SIGTERM` 整组（给 CLI 落取消状态的机会）→ 等 ≤ 3 s → 仍未消失则 `SIGKILL`
   * 整组 → 再等 ≤ 2 s → **确认整组消失** → 删本次临时成片 → 才把任务置 `canceled`。
   * 任一步没达成都不进 `canceled`：清理失败进 `failure` 并写明原因，进程杀不掉也进 `failure`，
   * 都不删临时文件、不谎报取消完成（ADR-0009、Q32）。
   */
  async function finishCancel(run) {
    const { task, pgid } = run;

    // 暂停中取消必须先唤醒：停在 T 状态的进程只会把 SIGTERM 挂着，直到恢复才处理
    // （不先 SIGCONT 的话，下面必然白等 3 s 再 SIGKILL，丢掉 CLI 优雅清理的机会）。
    // 信号升级顺序与转码共用 `terminateRunGroup`，渲染只多这一步唤醒。
    const { release, term, clearedMs, forcedKill } = await terminateRunGroup({
      pgid,
      beforeTerm: () => renderPause.releaseForCancel(run),
    });

    // 整组消失后 close 一般紧随其后；给 2 s 兜底，避免状态永远卡在 running。
    if (!run.settled) await Promise.race([run.closed, sleep(CANCEL_CLOSE_WAIT_MS)]);

    // 取消请求与正常收尾撞车：CLI 已经以退出码 0 结束（成片已 rename、临时文件已消失），
    // 这时如实报成功，不能把一次正常完成谎报成取消。
    if (task.exitCode === 0) {
      task.status = 'success';
      task.finishedAt = task.finishedAt ?? new Date().toISOString();
      task.progress = settleProgress(task, 'success').progress;
      task.lastProgress = { ...task.progress };
      run.writeRunPhase('finished', {
        exit: { code: 0, signal: null },
        finishedAt: task.finishedAt,
        cancel: { requestedAt: task.cancelRequestedAt, lostRaceToSuccess: true },
      });
      return;
    }

    const settleFacts = {
      finishedAt: task.finishedAt ?? new Date().toISOString(),
      exit: { code: task.exitCode ?? null, signal: forcedKill ? 'SIGKILL' : 'SIGTERM' },
      cancel: {
        requestedAt: task.cancelRequestedAt,
        termSent: term.ok,
        alreadyGone: term.alreadyGone === true,
        resumedFromPause: release.resumed === true,
        forcedKill,
        forcedKillWaitMs: CANCEL_KILL_WAIT_MS,
        clearedAfterMs: clearedMs,
      },
    };

    if (clearedMs === null) {
      task.status = 'failure';
      task.finishedAt = settleFacts.finishedAt;
      task.lastProgress = task.lastProgress ?? { ...task.progress };
      task.error = `取消失败：渲染进程组 ${pgid} 在 SIGTERM（${CANCEL_TERM_WAIT_MS} ms）与 `
        + `SIGKILL（${CANCEL_KILL_WAIT_MS} ms）之后仍未退出，临时产物未清理，需人工处理：${run.tempPath}`;
      run.writeRunPhase('cleanup-failed', settleFacts);
      return;
    }

    // 只删本次临时成片：与目标成片同路径时 `discardTempOutput` 会拒绝，绝不误删已有成片。
    const cleanup = discardTempOutput({ tempPath: run.tempPath, outputPath: task.out });
    if (cleanup.error !== null) {
      task.status = 'failure';
      task.finishedAt = settleFacts.finishedAt;
      task.lastProgress = task.lastProgress ?? { ...task.progress };
      task.error = `渲染进程已终止，但临时产物清理失败：${cleanup.error.message}（${run.tempPath}）`;
      run.writeRunPhase('cleanup-failed', {
        ...settleFacts,
        cleanup: { removed: false, reason: cleanup.error.message, path: run.tempPath },
      });
      return;
    }

    task.status = 'canceled';
    task.canceledAt = new Date().toISOString();
    task.finishedAt = settleFacts.finishedAt;
    // 取消不是成功：百分比保持取消那一刻的值（绝不补到 100）。
    task.progress = settleProgress(task, 'failure').progress;
    task.lastProgress = task.lastProgress ?? { ...task.progress };
    run.writeRunPhase('aborted', {
      ...settleFacts,
      canceledAt: task.canceledAt,
      cleanup: { removed: cleanup.removed, path: run.tempPath },
    });
  }

  /**
   * POST /api/render/cancel：无请求体。
   *
   * 幂等是这一层的全部难点：没任务 / 已终态 / 已在取消中，都只返回当前快照，
   * **不投递任何信号、不推进状态**。真正的终止在后台按 `finishCancel` 的顺序执行。
   */
  function handlePostRenderCancel({ sendJson }) {
    const task = renderTask;
    if (task === null || task.status !== 'running' || task.cancelRequestedAt !== undefined) {
      sendJson(200, { ok: true, task });
      return;
    }

    task.cancelRequestedAt = new Date().toISOString();
    const run = renderRun;
    if (run === null || run.task !== task) {
      // 理论不可达：running 却没握住进程组句柄。绝不谎报取消，直接给可诊断的失败。
      task.status = 'failure';
      task.finishedAt = new Date().toISOString();
      task.lastProgress = task.lastProgress ?? { ...task.progress };
      task.error = '取消失败：找不到当前任务的进程组记录，请人工检查是否仍有渲染进程在写文件';
      sendJson(200, { ok: true, task });
      return;
    }

    run.cancelPromise = finishCancel(run).catch((error) => {
      task.status = 'failure';
      task.finishedAt = task.finishedAt ?? new Date().toISOString();
      task.error = `取消失败：${error.message}`;
    });
    sendJson(200, { ok: true, task });
  }

  /**
   * POST /api/render/pause 与 POST /api/render/resume：无请求体。
   *
   * 幂等与「确认后才改状态」都由 `editor/render-pause.mjs` 负责：
   * 没任务 / 已终态 / 取消中 / 已是目标状态 → 200 + 当前快照，不投递任何信号；
   * 信号确认失败 → 500 + 可诊断原因，任务状态保持原样（绝不谎报已暂停 / 已恢复）。
   */
  async function handlePostRenderPause(paused, { sendJson }) {
    const task = renderTask;
    const result = paused
      ? await renderPause.pause(task, renderRun)
      : await renderPause.resume(task, renderRun);
    if (result.ok !== true) {
      sendJson(result.status, { ok: false, errors: result.errors, task });
      return;
    }
    sendJson(200, { ok: true, task });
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

    // 启动对账必须先于任何新任务被接受：上一代服务留下的进程组还在写同一个目录时，
    // 开一个新渲染只会让两份临时文件互相踩（ADR-0008）。对账幂等，这里只会真正执行一次。
    await ensureReconciled();

    // 已有 running 任务（渲染或预览）：直接 409 并带回当前任务；校验非法与否都不重要。
    const running = runningTask();
    if (running !== null) {
      sendJson(409, {
        ok: false,
        errors: ['已有渲染或预览任务正在运行，请等待当前任务结束后再启动'],
        task: running,
      });
      return;
    }

    // 检查与占用之间没有 await：singleton 原子占用，后到请求立刻看到 running。
    const previousTask = renderTask;
    // `paused` 从第一份快照就存在（缺省 false）：GET / 202 / 409 的形状一致，前端无需猜字段。
    const task = { status: 'running', paused: false };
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
      const projectPresetId = projectPreset(project);
      if (preset === '') {
        reject(422, resolved.relativePath, ['缺少目标预设：请指定 preset']);
        return;
      }
      if (preset !== projectPresetId) {
        reject(422, resolved.relativePath, [
          `目标预设 ${JSON.stringify(preset)} 与工程画布预设 ${JSON.stringify(projectPresetId)} 不一致`,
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

      // 初始快照就带 stage/progress：POST 返回与紧随其后的 GET 都不会缺字段；
      // 准备阶段没有帧，percent 必须是 null，不能靠阶段编造百分比。
      const snapshot = createProgressSnapshot();
      Object.assign(task, {
        project: resolved.relativePath,
        preset,
        out: out.absolutePath,
        startedAt: new Date().toISOString(),
        finishedAt: undefined,
        exitCode: undefined,
        stage: snapshot.stage,
        progress: snapshot.progress,
        report: snapshot.report,
      });
      try {
        launchRender(task, resolved.absolutePath, out.absolutePath);
      } catch (error) {
        renderTask = previousTask;
        throw error;
      }
      // 快照在 launchRender 之后取：pgid 必须出现在 202 响应里（取消与诊断都要用）。
      sendJson(202, { ok: true, task: { ...task } });
    } catch (error) {
      renderTask = previousTask;
      throw error;
    }
  }

  /** 交付快照只放可展示字段；凭据从不进入这里，也就不会进响应或监管记录。 */
  function transferSnapshot() {
    return transferTask === null ? null : { ...transferTask };
  }

  /** GET /api/transfer：没有任务时明确 task:null，形状与 /api/render 一致。 */
  function handleGetTransfer({ sendJson }) {
    sendJson(200, { ok: true, task: transferSnapshot() });
  }

  /**
   * POST /api/transfer/cancel：与渲染取消同构的幂等入口。
   *
   * 无任务 / 已终态 / 已请求过取消，都只回 200 + 当前快照，不重复投递取消动作。
   * 首次请求立刻写 cancelRequestedAt，再由 AbortSignal 在后台中止上传、清理半成品；
   * 终态只有 canceled（清理成功）或 failure（清理失败且写明原因）两种。
   */
  function handlePostTransferCancel({ sendJson }) {
    const task = transferTask;
    if (task === null || task.status !== 'running' || task.cancelRequestedAt !== undefined) {
      sendJson(200, { ok: true, task });
      return;
    }

    task.cancelRequestedAt = new Date().toISOString();
    const run = transferRun;
    if (run === null || run.task !== task) {
      // running 却没握住连接句柄：绝不谎报取消，显式失败。
      task.status = 'failure';
      task.phase = 'done';
      task.finishedAt = new Date().toISOString();
      task.error = '取消失败：找不到当前 FTP 连接记录，请人工检查服务器端半成品';
      transferRun = null;
      sendJson(200, { ok: true, task });
      return;
    }
    run.controller.abort();
    sendJson(200, { ok: true, task });
  }

  /** 交付与目录浏览共用的请求参数校验；凭据只在返回的临时对象里。 */
  function parseTransferTarget(body) {
    const host = typeof body?.host === 'string' ? body.host.trim() : '';
    if (host === '') return { ok: false, status: 422, message: '缺少 FTP 服务器 IP' };
    const port = body.port === undefined || body.port === null || body.port === ''
      ? 21
      : Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, status: 422, message: 'FTP 端口必须是 1–65535 的整数' };
    }
    // 缺省即关闭；只认真正的布尔值，避免字符串 "false" 被误当成开启删除。
    if (body?.autoDelete !== undefined && typeof body.autoDelete !== 'boolean') {
      return { ok: false, status: 422, message: 'autoDelete 必须是布尔值' };
    }
    return {
      ok: true,
      host,
      port,
      autoDelete: body?.autoDelete === true,
      remoteDir: body.remoteDir === undefined || body.remoteDir === null || body.remoteDir === ''
        ? '/'
        : String(body.remoteDir),
      user: typeof body.user === 'string' ? body.user : undefined,
      password: typeof body.password === 'string' ? body.password : undefined,
    };
  }

  /** POST /api/transfer/browse：只读列目录，绝不占用交付槽。 */
  async function handlePostTransferBrowse(payload, { sendJson, sendErrors }) {
    let body;
    try {
      body = JSON.parse(payload);
    } catch (error) {
      sendErrors(422, undefined, [`请求体不是合法 JSON：${error.message}`]);
      return;
    }
    const target = parseTransferTarget(body);
    if (!target.ok) {
      sendErrors(target.status, undefined, [target.message]);
      return;
    }
    try {
      const listing = await listRemoteDirectories(target);
      sendJson(200, { ok: true, ...listing });
    } catch (error) {
      sendErrors(502, undefined, [`浏览 FTP 目录失败：${error.message}`]);
    }
  }

  /** 终态统一收口：阶段进 done、写终态时间、释放本次连接参数（含凭据）。 */
  function settleTransfer(status, error, deletedLocal) {
    if (transferTask !== null && transferTask.status === 'running') {
      Object.assign(transferTask, {
        status,
        phase: 'done',
        bytes: status === 'success' ? transferTask.total : transferTask.bytes,
        finishedAt: new Date().toISOString(),
        error,
        deletedLocal,
        // 只有清理成功的取消才给 canceledAt；清理失败落在 failure，不谎报已取消。
        canceledAt: status === 'canceled' ? new Date().toISOString() : undefined,
      });
    }
    transferRun = null;
  }

  /**
   * #64：自动删除只认本次交付的那一份成片。先核对它就是 transferRun.finalVideo
   * 与 task.out 指向的同一个文件，再核对真实路径仍落在授权根内；只 unlink 这一个文件，
   * 绝不递归、绝不碰其他成片或中间产物。失败返回带路径的独立错误文案。
   */
  function deleteDeliveredFinalVideo(run, task) {
    const candidate = run.finalVideo;
    if (typeof candidate !== 'string' || candidate === '' || candidate !== task.out
      || path.resolve(candidate) !== path.resolve(task.out)) {
      return {
        ok: false,
        error: `自动删除失败：本地成片路径与本次交付的成片不一致：${String(candidate)}`,
      };
    }
    try {
      if (lstatSync(candidate).isDirectory()) {
        return { ok: false, error: `自动删除失败：成片路径是目录，拒绝删除：${candidate}` };
      }
      if (!isInsideRoots(realRoots, realpathSync(candidate))) {
        return { ok: false, error: `自动删除失败：成片真实路径越界，拒绝删除：${candidate}` };
      }
      unlinkSync(candidate);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: `自动删除失败：本地成片 ${candidate} 删除失败：${error.message}` };
    }
  }

  /**
   * 上传成功后才进入 deleting：先给取消请求一个进入窗口，再删本地成片。
   * 删除成功或跳过都进 done；删除失败仍报交付 success，但 error 单独写明删除失败与路径。
   * 取消一旦先行（含 deleting 窗口内），直接跳过删除并落成 canceled。
   */
  async function finishSuccessfulUpload(transferRunHandle, task) {
    if (transferTask !== task || task.status !== 'running') return;
    if (transferRunHandle.controller.signal.aborted) {
      settleTransfer('canceled', undefined);
      return;
    }
    if (!transferRunHandle.autoDelete) {
      settleTransfer('success', undefined);
      return;
    }

    task.phase = 'deleting';
    // #64 要求「取消（含删除阶段）时绝不执行自动删除」：这个短暂窗口让 deleting 阶段可被观察到，
    // 也给删除阶段到达的取消请求留出进入时间；取消一旦先行，下面再次判定 signal 即跳过 unlink。
    // 切勿移除该延迟——移除后 deleting 阶段取消的验收条件无法满足。
    await new Promise((resolve) => { setTimeout(resolve, AUTO_DELETE_CANCEL_GRACE_MS); });
    if (transferTask !== task || task.status !== 'running') return;
    if (transferRunHandle.controller.signal.aborted) {
      settleTransfer('canceled', undefined);
      return;
    }

    const outcome = deleteDeliveredFinalVideo(transferRunHandle, task);
    if (outcome.ok) settleTransfer('success', undefined, true);
    else settleTransfer('success', outcome.error, false);
  }

  /** 在占用的槽内异步上传；进度只更新任务快照，不碰渲染 / 预览槽。 */
  function launchTransfer() {
    const run = transferRun;
    const task = transferTask;
    uploadFinalVideo(
      { ...run, localPath: run.finalVideo },
      {
        signal: run.controller.signal,
        onProgress: (bytes) => {
          if (transferTask === task && task.status === 'running') task.bytes = bytes;
        },
      },
    ).then(
      () => { void finishSuccessfulUpload(run, task); },
      (error) => {
        if (error instanceof TransferCanceledError) {
          settleTransfer('canceled', undefined);
        } else if (error instanceof TransferCancelFailedError) {
          settleTransfer('failure', error.message);
        } else {
          settleTransfer('failure', `FTP 传送失败：${error.message}`);
        }
      },
    );
  }

  /**
   * POST /api/transfer：独立单例槽；占用后异步上传，立即回 202 与初始快照。
   * 成片只认最近一次成功渲染任务的 `out`，绝不扫描目录猜文件。
   */
  function handlePostTransfer(payload, { sendJson, sendErrors }) {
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

    // 忙检查 FIRST：与渲染 / 预览的单例口径一致，后到请求立刻 409。
    if (transferTask !== null && transferTask.status === 'running') {
      sendJson(409, {
        ok: false,
        errors: ['已有 FTP 交付任务正在进行，请等待本次交付结束后再发送'],
        task: transferSnapshot(),
      });
      return;
    }

    const target = parseTransferTarget(body);
    if (!target.ok) {
      sendErrors(target.status, undefined, [target.message]);
      return;
    }
    const { host, port, remoteDir, user, password, autoDelete } = target;

    const finalVideo = renderTask?.status === 'success' && typeof renderTask.out === 'string'
      ? renderTask.out
      : null;
    if (finalVideo === null || !existsSync(finalVideo)) {
      sendErrors(409, undefined, ['没有可交付的成片：请先渲染并等待成功，再发送到 FTP']);
      return;
    }

    const total = statSync(finalVideo).size;
    transferTask = {
      status: 'running',
      phase: 'uploading',
      bytes: 0,
      total,
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      error: undefined,
      deletedLocal: undefined,
      cancelRequestedAt: undefined,
      canceledAt: undefined,
      out: finalVideo,
      file: path.basename(finalVideo),
      remoteDir,
    };
    // 连接参数、取消句柄与自动删除开关只进 transferRun，任务终态立即释放；
    // 不写入 task / 日志 / 监管记录；task 上只保留最终的 deletedLocal 结果。
    transferRun = {
      task: transferTask,
      controller: new AbortController(),
      host, port, user, password, remoteDir, finalVideo, autoDelete,
    };
    launchTransfer();
    sendJson(202, { ok: true, task: transferSnapshot() });
  }

  /**
   * POST /api/cleanup：清理中间产物。请求体可省略；带 `paths` 时只清指定路径。
   * 删除失败逐条带路径与原因返回，`ok` 只在实际没有失败时为 true。
   */
  async function handlePostCleanup(payload, { sendJson, sendErrors }) {
    let paths;
    if (payload !== undefined && payload.trim() !== '') {
      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        sendErrors(422, undefined, ['请求体不是合法 JSON']);
        return;
      }
      if (parsed !== null && typeof parsed === 'object' && parsed.paths !== undefined) {
        if (!Array.isArray(parsed.paths)) {
          sendErrors(422, undefined, ['paths 必须是字符串数组']);
          return;
        }
        paths = parsed.paths;
      }
    }

    const outcome = cleanupIntermediateArtifacts({ root: absoluteRoot, paths });
    if (outcome.rejected) {
      sendErrors(403, undefined, [outcome.rejected.reason]);
      return;
    }

    const { result } = outcome;
    const deleted = [...result.preview.deleted, ...result.derived.deleted];
    const failures = [...result.preview.failures, ...result.derived.failures];
    sendJson(202, {
      ok: failures.length === 0,
      result,
      deleted,
      failures,
      errors: failures.map(({ path: failedPath, reason }) => `${failedPath}：${reason}`),
    });
  }

  const server = createServer(async (request, response) => {
    const responder = createResponder(response);
    const { sendErrors, sendJson } = responder;
    try {
      const url = new URL(request.url, 'http://127.0.0.1');

      // 启动器用它判断「这个端口上是不是我」，也是单实例与端口回退的唯一依据。
      if (url.pathname === '/api/ping') {
        if (request.method !== 'GET') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET`]);
          return;
        }
        const address = server.address();
        sendJson(200, {
          ok: true,
          app: 'marathon-hud',
          pid: process.pid,
          port: typeof address === 'object' && address !== null ? address.port : null,
          root: absoluteRoot,
        });
        return;
      }

      // 页面上的「退出」按钮走这里：先回 202，再把收尾交给宿主进程（见 server.shutdown）。
      if (url.pathname === '/api/shutdown') {
        if (request.method !== 'POST') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 POST`]);
          return;
        }
        // 跨站防线：自定义请求头不在「简单请求」集合内，未授权的跨源请求会在预检阶段被浏览器拦下。
        // 本站不返回任何 CORS 头，因此别的页面发不出这个请求。
        if (request.headers['x-editor-command'] !== 'shutdown') {
          sendErrors(403, undefined, ['缺少 x-editor-command: shutdown 请求头']);
          return;
        }
        if (shuttingDown) {
          sendJson(202, { ok: true, message: '已经在关闭中' });
          return;
        }
        shuttingDown = true;
        sendJson(202, { ok: true, message: '正在关闭编辑器' });
        // 留一拍让 202 写完再收尾，避免响应被 close 截断。
        setTimeout(() => server.emit('shutdown-requested'), 50);
        return;
      }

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

      // 交互式时间轴原型端点（docs/prototypes/timeline-calibration.html）。
      if (url.pathname === '/api/timeline/data') {
        if (request.method !== 'GET') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET`]);
          return;
        }
        handleTimelineData(
          absoluteRoot, url.searchParams.get('project'), assetRoots, realRoots, responder,
        );
        return;
      }

      if (url.pathname === '/api/timeline/video') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET / HEAD`]);
          return;
        }
        handleTimelineVideo(
          absoluteRoot, url.searchParams.get('project'), assetRoots, realRoots,
          request, response, sendErrors,
        );
        return;
      }

      if (url.pathname === '/api/asset/probe') {
        if (request.method !== 'GET') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET`]);
          return;
        }
        handleAssetProbe(
          assetRoots, realRoots, absoluteRoot,
          url.searchParams.get('path'), url.searchParams.get('project'), responder,
        );
        return;
      }

      // 素材准入：查询（含与 CLI 同源的估时）/ 发起 / 取消，转码有独立单例槽。
      if (url.pathname === '/api/prepare/cancel') {
        if (request.method !== 'POST') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 POST`]);
          return;
        }
        handlePostPrepareCancel(responder);
        return;
      }

      if (url.pathname === '/api/prepare') {
        if (request.method === 'GET') {
          handleGetPrepare(url.searchParams.get('project'), responder);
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
          await handlePostPrepare(payload, responder);
          return;
        }
        sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET / POST`]);
        return;
      }

      // 中间产物清理是独立动作：不读任务状态、不占渲染 / 预览单例槽。
      if (url.pathname === '/api/cleanup') {
        if (request.method !== 'POST') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 POST`]);
          return;
        }
        let payload;
        try {
          payload = await readBody(request);
        } catch (error) {
          sendErrors(413, undefined, [error.message]);
          return;
        }
        await handlePostCleanup(payload, responder);
        return;
      }

      if (url.pathname === '/api/preview/image') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET`]);
          return;
        }
        handlePreviewImage(url.searchParams.get('path'), response, sendErrors);
        return;
      }

      if (url.pathname === '/api/preview') {
        if (request.method === 'GET') {
          handleGetPreview(responder);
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
          await handlePostPreview(payload, responder);
          return;
        }
        sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET / POST`]);
        return;
      }

      // 成片交付（#61）：独立单例槽，不占渲染 / 预览 / 转码。
      if (url.pathname === '/api/transfer/cancel') {
        if (request.method !== 'POST') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 POST`]);
          return;
        }
        handlePostTransferCancel(responder);
        return;
      }

      if (url.pathname === '/api/transfer/browse') {
        if (request.method !== 'POST') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 POST`]);
          return;
        }
        let payload;
        try {
          payload = await readBody(request);
        } catch (error) {
          sendErrors(413, undefined, [error.message]);
          return;
        }
        await handlePostTransferBrowse(payload, responder);
        return;
      }

      if (url.pathname === '/api/transfer') {
        if (request.method === 'GET') {
          handleGetTransfer(responder);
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
          handlePostTransfer(payload, responder);
          return;
        }
        sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 GET / POST`]);
        return;
      }

      if (url.pathname === '/api/render/cancel') {
        if (request.method !== 'POST') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 POST`]);
          return;
        }
        handlePostRenderCancel(responder);
        return;
      }

      if (url.pathname === '/api/render/pause' || url.pathname === '/api/render/resume') {
        if (request.method !== 'POST') {
          sendErrors(405, undefined, [`不支持的请求方法 ${request.method}，只允许 POST`]);
          return;
        }
        await handlePostRenderPause(url.pathname === '/api/render/pause', responder);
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
      console.error(`请求处理异常：${request.method} ${request.url}：${error?.stack ?? error}`);
      // 响应头一旦发出（例如 Range 视频流已被浏览器 seek 打断），就不能再写错误响应，
      // 否则 ERR_HTTP_HEADERS_SENT 会把整个服务进程打崩。此时直接断开连接即可。
      if (response.headersSent || response.writableEnded || response.destroyed) {
        response.destroy();
        return;
      }
      sendErrors(500, undefined, [`服务内部错误：${error.message}`]);
    }
  });

  /**
   * 优雅关闭前释放暂停：暂停中的 CLI 停在 `T` 状态，它的父进程看门狗也在同组被停，
   * 服务关掉之后既不会自尽也不会继续跑，只能等下次启动对账。这里先 `SIGCONT`
   * 把组放回运行态，让它按既有路径（看门狗发现父进程消失 / 渲染自然完成）收尾。
   */
  server.releasePausedRender = () => renderPause.releaseForCancel(renderRun);

  /**
   * 干净退出：释放暂停 → 按组终止在跑的 CLI → 关监听。
   *
   * 三条顺序约束，任一条漏掉都会留下僵尸进程或挂死：
   * 1) 暂停中的渲染组停在 `T` 状态，`SIGTERM` 只会挂在队列里，必须先 `SIGCONT` 才有机会优雅收尾；
   * 2) 渲染、预览与转码都以 `detached` 启动（自建进程组），必须按 `-pgid` 打，才能连 FFmpeg 一起收走；
   * 3) 页面每 1 s 轮询一次且走 keep-alive，`close()` 不会自己返回，关完监听还得兜底强断。
   *
   * 这里不调用 `process.exit`：本模块被测试直接引入，退出码属于调用方（CLI 入口、启动器）。
   * @returns {Promise<Array<{kind:'render'|'preview'|'prepare', pgid:number, forced:boolean}>>} 被终止的进程组
   */
  server.shutdown = async ({ termWaitMs = 3000, killWaitMs = 2000 } = {}) => {
    shuttingDown = true;
    const stopped = [];

    const stopGroup = async (pgid, kind) => {
      if (!Number.isInteger(pgid) || pgid <= 0) return;
      if (signalGroup(pgid, 'SIGTERM').alreadyGone === true) return;
      let cleared = await waitGroupGone(pgid, termWaitMs);
      if (cleared === null) {
        signalGroup(pgid, 'SIGKILL');
        cleared = await waitGroupGone(pgid, killWaitMs);
      }
      stopped.push({ kind, pgid, forced: cleared === null });
    };

    if (renderRun !== null && renderRun.settled !== true) {
      // 幂等：未暂停时是空操作；暂停中会先 SIGCONT 把组放回运行态。
      await Promise.resolve(renderPause.releaseForCancel(renderRun)).catch(() => {});
      await stopGroup(renderRun.pgid, 'render');
    }
    if (previewTask !== null && previewTask.status === 'running') {
      await stopGroup(previewTask.pgid, 'preview');
    }
    // 转码是独立进程组：退出时也要收走 FFmpeg，否则会留下仍在写 out/derived/ 的孤儿。
    if (prepareRun !== null && prepareRun.settled !== true) {
      await stopGroup(prepareRun.pgid, 'prepare');
    }

    await new Promise((resolve) => {
      server.close(resolve);
      server.closeIdleConnections?.();
      // 轮询中的连接不算 idle，close 会一直等；1 s 后强制断开，退出不被页面拖住。
      const force = setTimeout(() => server.closeAllConnections?.(), 1000);
      force.unref?.();
    });

    return stopped;
  };

  return server;
}

/**
 * 启动服务。
 * @param {{ root?: string, allowRoots?: string[], port?: number, host?: string,
 *           probe?: (filePath: string) => object }} [options]
 * @returns {Promise<{ server: import('node:http').Server, port: number, host: string,
 *                     url: string, close: () => Promise<void> }>}
 */
export async function startEditorServer({
  root = REPO_ROOT, allowRoots, port = 0, host = '127.0.0.1', probe = probeVideoDetails,
} = {}) {
  const server = createEditorServer({ root, allowRoots, probe });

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
    /** 干净收尾（终止在跑的 CLI + 关监听），供启动器与退出按钮复用。 */
    shutdown: (options) => server.shutdown(options),
    close: () => new Promise((resolve) => {
      // 先释放暂停（幂等，未暂停时是空操作），再关监听；两层都不会因对账/信号失败阻断关闭。
      Promise.resolve()
        .then(() => server.releasePausedRender?.())
        .catch(() => {})
        .then(() => server.close(resolve));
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
    handle.server.on('shutdown-requested', async () => {
      console.log('收到退出请求，正在关闭…');
      try {
        const stopped = await handle.server.shutdown();
        for (const item of stopped) {
          const label = item.kind === 'render' ? '渲染' : item.kind === 'prepare' ? '转码' : '预览';
          console.log(`已终止${label}进程组 ${item.pgid}${item.forced ? '（强制）' : ''}`);
        }
      } catch (error) {
        console.error(`关闭时出错：${error.message}`);
      } finally {
        process.exit(0);
      }
    });
    console.log('按 Ctrl+C 停止，或在页面右上角点「退出」。');
  } catch (error) {
    console.error(`启动失败：${error.message}`);
    process.exit(1);
  }
}
