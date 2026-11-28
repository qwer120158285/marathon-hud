/**
 * 落盘监管记录（#36 / ADR-0008、docs/service-supervision.md §3）。
 *
 * 记录只有一个用途：**服务进程不在了，磁盘上还能说清「刚才在跑什么、怎么核对它、删哪个临时文件」**。
 * 因此记录必须写在接受渲染请求之前、写完才放行渲染；写入走「临时文件 + rename」，
 * 服务在写记录的一瞬间被杀也不会留下半截 JSON。
 *
 * 位置固定在 `<文档根>/out/.render-state/runs/<runId>.json`：`out/` 已在 .gitignore，
 * 且与成片、临时文件同文件系统，启动对账只扫这一个目录。
 */
import {
  mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';

/** 记录格式版本；不认识版本的记录由对账跳过并留诊断，不做猜测性解释。 */
export const RUN_RECORD_VERSION = 1;

/** 记录目录相对文档根的路径片段。 */
export const RUNS_DIR_SEGMENTS = Object.freeze(['out', '.render-state', 'runs']);

/**
 * 不再代表「可能还有进程在跑」的终态。
 *
 * `cleanup-failed` 也算终态：它已经是「查清了、处理不了、等人工」的结论，
 * 重复对账只会把现场越擦越乱，所以跳过但保留记录。
 */
export const SETTLED_PHASES = Object.freeze(new Set([
  'finished', 'failed', 'aborted', 'reconciled', 'cleanup-failed',
]));

/**
 * 可以按保留条数回收的终态：只有「正常完成」与「对账收尾」两种。
 *
 * 与 `SETTLED_PHASES` 同名容易混：后者是「不再有进程在跑」的全集（含 `cleanup-failed` 等
 * 诊断资产），本集合是其中**可以删**的子集——`cleanup-failed` 必须留到人工确认。
 */
export const PRUNABLE_PHASES = Object.freeze(new Set(['finished', 'reconciled']));

/** `<文档根>/out/.render-state/runs`。 */
export function runsDirOf(root) {
  return path.join(root, ...RUNS_DIR_SEGMENTS);
}

/** 某个 run 的记录文件路径。 */
export function runRecordPathOf(root, runId) {
  return path.join(runsDirOf(root), `${runId}.json`);
}

/**
 * 生成 runId：时间前缀可按文件名排序，随机后缀避免同一毫秒内两个任务撞名。
 * @param {Date} [now]
 */
export function newRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const random = Math.random().toString(36).slice(2, 8);
  return `run-${stamp}-${random}`;
}

/**
 * 原子写记录：先写同目录临时文件再 rename，读者永远看不到半截 JSON。
 *
 * @param {string} file 记录文件路径
 * @param {object} record 记录内容
 */
export function writeRunRecord(file, record) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(temp, file);
}

/** 读记录；非法 JSON 由调用方决定如何记录诊断。 */
export function readRunRecord(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** 列出记录文件（不含临时文件），按文件名排序便于复现。 */
export function listRunRecordFiles(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/**
 * 只改记录里的若干字段（终态、对账证据）；读不到记录时抛错，由调用方留下诊断。
 * @param {string} file
 * @param {object} patch
 */
export function updateRunRecord(file, patch) {
  const record = readRunRecord(file);
  const next = { ...record, ...patch };
  writeRunRecord(file, next);
  return next;
}

/**
 * 临时成片是否属于目标成片：同目录、同目标名、`.partial-` 前缀、带本进程 pid。
 *
 * 清理路径只认这一种形态，绝不按通配符擦目录——这是「已有成片一个字节都不动」的最后一道守卫。
 * 命名口径与 `cli/output-file.mjs` 的 `tempOutputPath` 一致（`.<目标名>.partial-<pid>`）。
 *
 * @param {string} tempPath
 * @param {string} targetPath
 * @param {number} [pid]
 */
export function isTempOfTarget(tempPath, targetPath, pid = undefined) {
  if (typeof tempPath !== 'string' || typeof targetPath !== 'string') return false;
  const tempDir = path.dirname(tempPath);
  const targetDir = path.dirname(targetPath);
  if (path.resolve(tempDir) !== path.resolve(targetDir)) return false;

  const prefix = `.${path.basename(targetPath)}.partial-`;
  const name = path.basename(tempPath);
  if (!name.startsWith(prefix)) return false;
  if (name === prefix) return false;
  const suffix = name.slice(prefix.length);
  return pid === undefined ? /^\d+$/.test(suffix) : suffix === String(pid);
}
