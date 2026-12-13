/**
 * 素材准入的 ffprobe 短缓存（#52 评审）。
 *
 * `GET /api/prepare` 被编辑器每秒轮询一次，而一次快照要探测源视频与派生物
 * （`resolvePrepareContext` 一次、`resolveCompositingSource` 再算新鲜度）；
 * 每次都 spawn ffprobe 会在一小时的转码里留下数千个子进程。
 *
 * 缓存键是「路径 + mtime + size」：文件被替换或重写就自动失效。
 * 工程文件变化时由调用方 `noteProject` 主动清空全部条目——`prepared` 记录换了，
 * 派生物的新鲜度结论必须重算，不能复用上一次探测。
 */
import { statSync } from 'node:fs';

import { probeVideoDetails } from '../cli/ffprobe.mjs';

/** stat 变化即视为新文件；mtimeMs + size 足以覆盖替换 / 截断 / 追加。 */
function fileStamp(filePath) {
  const stat = statSync(filePath);
  return `${stat.mtimeMs}:${stat.size}`;
}

/**
 * @param {{ probe?: (filePath: string) => object }} [options]
 */
export function createProbeCache({ probe = probeVideoDetails } = {}) {
  let entries = new Map();
  const projectStamps = new Map();

  return {
    /**
     * 与注入的 probe 同签名：命中缓存就不 spawn ffprobe。
     * 文件读不到时清掉该条目并原样抛出，让调用方按「数据源缺失」处理。
     */
    probe(filePath) {
      let stamp;
      try {
        stamp = fileStamp(filePath);
      } catch (error) {
        entries.delete(filePath);
        throw error;
      }
      const cached = entries.get(filePath);
      if (cached !== undefined && cached.stamp === stamp) return cached.value;
      const value = probe(filePath);
      entries.set(filePath, { stamp, value });
      return value;
    },

    /**
     * 工程文件变了就整体失效（派生物记录可能刚被 CLI 写入）。
     * @returns {boolean} 本次调用是否清空了缓存
     */
    noteProject(projectPath) {
      let stamp;
      try {
        stamp = fileStamp(projectPath);
      } catch {
        return false;
      }
      if (projectStamps.get(projectPath) === stamp) return false;
      projectStamps.set(projectPath, stamp);
      entries = new Map();
      return true;
    },

    clear() {
      entries = new Map();
    },

    /** 诊断 / 测试用：当前缓存条目数。 */
    get size() {
      return entries.size;
    },
  };
}
