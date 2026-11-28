/**
 * 可复用的路径守卫：多个授权根目录 + 词法归一化与真实路径双重判定。
 *
 * 默认只有仓库根作为授权根，但守卫本身接受任意多个根目录：请求路径只要
 * 落在其中任一授权根内即算命中。为防止符号链接逃逸，命中后再取 realpath
 * 比对一次——realpath 落在授权根之外同样视为越界。
 *
 * 这里同时收拢三个端点（项目 / 浏览 / 探测）共用的根目录归一化与多根解析，
 * 以及成片输出路径对「最近已存在祖先」的真实路径复核；各端点只负责自己的
 * 状态码与错误文案。
 */
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** 判断绝对路径是否落在授权根集合内（根自身也算）。 */
export function isInsideRoots(roots, absolutePath) {
  return roots.some((root) => absolutePath === root || absolutePath.startsWith(root + path.sep));
}

/**
 * 把一组根目录统一成 `{lexical, real}`，供服务、守卫与启动参数解析共用。
 * 目录尚不存在时保留词法形式，访问时仍按真实路径复核。
 */
export function normalizeRoots(values) {
  return values.map((value) => {
    const lexical = path.resolve(value);
    let real = lexical;
    try {
      real = realpathSync(lexical);
    } catch {
      // 授权根可能尚未创建；此时保留词法形式，等访问时再按真实路径判定。
    }
    return { lexical, real };
  });
}

/** 去重后的真实根路径列表，用于浏览响应里的 roots。 */
export function uniqueRealRoots(roots) {
  return [...new Set(roots.map((root) => root.real))];
}

/**
 * 在多个授权根下解析同一个相对路径：词法归一化命中后，用 realpath 复核。
 *
 * @param {{lexical:string, real:string}[]} roots 已归一化的授权根
 * @param {string} value 已 trim 的相对路径
 * @param {{requireReal?: boolean, fallbackToLexical?: boolean}} [options]
 *   requireReal：目标必须真实存在才命中（浏览目录用）；
 *   fallbackToLexical：所有根下都不存在时退回首个词法命中（探测 / 项目用）。
 * @returns {{ok:true, root:object, absolutePath:string, relativePath:string, realPath:string|null}
 *          | {ok:false, reason:'outside'|'escape'|'missing'}}
 */
export function resolveInRoots(roots, value, { requireReal = false, fallbackToLexical = false } = {}) {
  const realRoots = uniqueRealRoots(roots);
  let lexicalHit = null;

  for (const root of roots) {
    const absolutePath = path.resolve(root.lexical, value);
    if (!isInsideRoots([root.lexical], absolutePath)) continue;

    const hit = {
      root,
      absolutePath,
      relativePath: path.relative(root.lexical, absolutePath),
    };
    if (lexicalHit === null) lexicalHit = hit;

    try {
      const realPath = realpathSync(absolutePath);
      if (!isInsideRoots(realRoots, realPath)) return { ok: false, reason: 'escape' };
      return { ok: true, ...hit, realPath };
    } catch {
      // 该根下不存在这个目标；requireReal 时继续尝试下一个授权根。
    }
  }

  if (fallbackToLexical && lexicalHit !== null) {
    return { ok: true, ...lexicalHit, realPath: null };
  }
  return { ok: false, reason: lexicalHit === null ? 'outside' : 'missing' };
}

/**
 * 成片输出文件通常还不存在：沿父目录找到最近的已存在项，其真实路径必须落在
 * 指定根（按真实路径）内。与上面的多根解析共用同一套真实路径口径。
 *
 * @returns {{ok:true} | {ok:false, reason:'escape'|'error', message:string}}
 */
export function checkRealAncestor(root, absolutePath) {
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
        return { ok: false, reason: 'escape', message: '经真实路径解析后不在仓库目录内' };
      }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: 'error', message: error.message };
  }
}

/**
 * 创建路径守卫。
 *
 * @param {string[]} allowedRoots 授权根目录列表（启动时可声明多个）；调用方决定默认根。
 * @returns {{resolve: (requested: string | null) => object, isInside: (absolutePath: string) => boolean}}
 */
export function createPathGuard(allowedRoots) {
  const roots = normalizeRoots(allowedRoots);
  const lexicalRoots = roots.map((root) => root.lexical);

  /** 仅按词法路径判断，供静态文件服务复用其原有的越界口径。 */
  function isInside(absolutePath) {
    return isInsideRoots(lexicalRoots, absolutePath);
  }

  /**
   * 校验一个相对请求路径。
   *
   * @returns {{ok: true, absolutePath: string, relativePath: string}
   *          | {ok: false, status: number, message: string}}
   */
  function resolve(requested) {
    const value = requested === null || requested === undefined || String(requested).trim() === ''
      ? 'project.json'
      : String(requested).trim();

    if (path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value)) {
      return { ok: false, status: 400, message: `项目路径必须是相对于仓库根的路径，实际为 ${JSON.stringify(value)}` };
    }
    if (value.includes('\0')) {
      return { ok: false, status: 400, message: '项目路径不能包含空字符' };
    }

    const resolved = resolveInRoots(roots, value, { fallbackToLexical: true });
    if (!resolved.ok) {
      const reason = resolved.reason === 'escape'
        ? '经真实路径解析后不在授权目录内'
        : '不在仓库目录内';
      return { ok: false, status: 400, message: `项目路径越界：${JSON.stringify(value)} ${reason}` };
    }

    return {
      ok: true,
      absolutePath: resolved.absolutePath,
      relativePath: resolved.relativePath,
    };
  }

  return { resolve, isInside };
}
