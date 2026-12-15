/**
 * 中间产物清理：只删 `out/preview/`（抽帧预览）与 `out/derived/`（派生素材）下的内容。
 *
 * 成片、`project.json` 与监管记录 `out/.render-state/runs/*.json` 都不在白名单内，
 * 因而永远碰不到。所有路径先做词法归一化，再用真实路径复核：越出仓库根、
 * 或经符号链接逃逸到仓库外的请求一律拒绝，不做任何删除。
 *
 * 本模块没有任务状态：清理不占用渲染 / 预览的单例槽，也不依赖内存里是否有成功成片。
 */
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import { checkRealAncestor, isInsideRoots } from './path-guard.mjs';

/** 允许清理的两类中间产物目录（相对仓库根）。 */
export const CLEANUP_DIRS = ['out/preview', 'out/derived'];

const toPosix = (value) => value.split(path.sep).join('/');

/** 判断相对路径是否严格位于某个白名单目录内——白名单目录本身不能被删。 */
function categoryOf(relativePath) {
  for (const dir of CLEANUP_DIRS) {
    if (relativePath.startsWith(`${dir}/`)) return path.posix.basename(dir);
  }
  return null;
}

/**
 * 校验并解析一个待清理路径。
 *
 * @returns {{ok:true, category:string, absolutePath:string, relativePath:string}
 *          | {ok:false, reason:string}}
 */
function resolveTarget(root, requested) {
  if (typeof requested !== 'string' || requested.trim() === '') {
    return { ok: false, reason: '清理路径不能为空' };
  }
  const value = requested.trim();
  if (value.includes('\0')) return { ok: false, reason: '清理路径不能包含空字符' };

  const absolutePath = path.resolve(root, value);
  if (!isInsideRoots([root], absolutePath)) {
    return { ok: false, reason: `清理路径越界：${JSON.stringify(value)} 解析后不在仓库目录内` };
  }

  const relativePath = toPosix(path.relative(root, absolutePath));
  const category = categoryOf(relativePath);
  if (category === null) {
    return {
      ok: false,
      reason: `清理路径越界：${JSON.stringify(value)} 只允许清理 out/preview/ 与 out/derived/ 下的内容`,
    };
  }

  // 目标可能还不存在（逐条上报删除失败），此时沿父目录做真实路径复核；
  // 目标本身是符号链接且指向仓库外时，realpath 也会在这里被判越界。
  const realCheck = checkRealAncestor(root, absolutePath);
  if (!realCheck.ok) {
    return {
      ok: false,
      reason: realCheck.reason === 'escape'
        ? `清理路径越界：${JSON.stringify(value)} ${realCheck.message}`
        : `清理路径校验失败：${realCheck.message}`,
    };
  }

  return { ok: true, category, absolutePath, relativePath };
}

/**
 * 执行清理，返回按类别汇总的删除结果；越界请求整体拒绝，不做部分删除。
 *
 * @param {{root: string, paths?: string[]}} options `paths` 缺省时清理两个白名单目录的全部内容
 * @returns {{rejected?: {reason:string}, result?: object}}
 */
export function cleanupIntermediateArtifacts({ root, paths } = {}) {
  const absoluteRoot = path.resolve(root);
  const targets = [];

  if (Array.isArray(paths)) {
    for (const requested of paths) {
      const resolved = resolveTarget(absoluteRoot, requested);
      if (!resolved.ok) return { rejected: { reason: resolved.reason } };
      targets.push(resolved);
    }
  } else {
    for (const dir of CLEANUP_DIRS) {
      const base = path.join(absoluteRoot, ...dir.split('/'));
      const baseCheck = checkRealAncestor(absoluteRoot, base);
      if (!baseCheck.ok) {
        return {
          rejected: {
            reason: baseCheck.reason === 'escape'
              ? `清理路径越界：${dir} ${baseCheck.message}`
              : `清理路径校验失败：${baseCheck.message}`,
          },
        };
      }
      if (!existsSync(base)) continue;
      for (const name of readdirSync(base)) {
        const relativePath = toPosix(path.relative(absoluteRoot, path.join(base, name)));
        const resolved = resolveTarget(absoluteRoot, relativePath);
        if (!resolved.ok) return { rejected: resolved };
        targets.push(resolved);
      }
    }
  }

  const result = { preview: { deleted: [], failures: [] }, derived: { deleted: [], failures: [] } };
  for (const target of targets) {
    try {
      rmSync(target.absolutePath, { recursive: true, force: false });
      result[target.category].deleted.push(target.relativePath);
    } catch (error) {
      result[target.category].failures.push({ path: target.relativePath, reason: error.message });
    }
  }
  return { result };
}
