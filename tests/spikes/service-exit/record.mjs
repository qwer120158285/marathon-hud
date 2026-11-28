/**
 * 独立验证用：落盘监管记录的读写。不属于产品代码。
 *
 * 记录位置定为 `<work>/out/.render-state/runs/<runId>.json`：`out/` 已在 .gitignore，
 * 且与成片、临时文件同文件系统，重启对账只扫这一个目录即可。
 */
import { readFileSync, writeFileSync, renameSync, readdirSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export const RECORD_VERSION = 1;

export function runsDir(workDir) {
  return path.join(workDir, 'out', '.render-state', 'runs');
}

/** 先写临时文件再 rename：服务在写记录时被杀也不会留下半截 JSON。 */
export function writeRecord(file, record) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, file);
}

export function readRecord(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function listRecordFiles(dir) {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/** 记录里允许被对账回收的终态：这些记录不再代表「可能还有进程在跑」。 */
export const SETTLED_PHASES = new Set(['finished', 'reconciled', 'aborted']);

/**
 * 临时文件必须是「同一个目标名 + .partial-<pid> + 原扩展名」。
 * 保留 `.mp4` 不是洁癖：FFmpeg 靠扩展名猜封装格式，`out.mp4.partial-123` 会直接
 * 报「Unable to find a suitable output format」，本 spike 第一轮就是这么失败的。
 */
export function tempNameMatchesTarget(tempPath, targetPath) {
  if (typeof tempPath !== 'string' || typeof targetPath !== 'string') return false;
  const targetName = path.basename(targetPath);
  const tempName = path.basename(tempPath);
  const ext = path.extname(targetName);
  const stem = ext === '' ? targetName : targetName.slice(0, targetName.length - ext.length);
  return tempName.startsWith(`${stem}.partial-`) && tempName.endsWith(ext);
}
