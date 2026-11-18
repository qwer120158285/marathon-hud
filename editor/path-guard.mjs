/**
 * 可复用的路径守卫：多个授权根目录 + 词法归一化与真实路径双重判定。
 *
 * 默认只有仓库根作为授权根，但守卫本身接受任意多个根目录：请求路径只要
 * 落在其中任一授权根内即算命中。为防止符号链接逃逸，命中后再取 realpath
 * 比对一次——realpath 落在授权根之外同样视为越界。
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';

/** 判断绝对路径是否落在授权根集合内（根自身也算）。 */
export function isInsideRoots(roots, absolutePath) {
  return roots.some((root) => absolutePath === root || absolutePath.startsWith(root + path.sep));
}

/**
 * 创建路径守卫。
 *
 * @param {string[]} allowedRoots 授权根目录列表（启动时可声明多个）；调用方决定默认根。
 * @returns {{resolve: (requested: string | null) => object, isInside: (absolutePath: string) => boolean}}
 */
export function createPathGuard(allowedRoots) {
  const roots = allowedRoots.map((root) => {
    const lexical = path.resolve(root);
    let real = lexical;
    try {
      real = realpathSync(lexical);
    } catch {
      // 授权根可能尚未创建；此时保留词法形式，等访问时再按真实路径判定。
    }
    return { lexical, real };
  });
  const lexicalRoots = roots.map((root) => root.lexical);
  const realRoots = [...new Set(roots.map((root) => root.real))];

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

    let hit;
    for (const root of roots) {
      const absolutePath = path.resolve(root.lexical, value);
      if (isInsideRoots([root.lexical], absolutePath)) {
        hit = { root, absolutePath };
        break;
      }
    }
    if (!hit) {
      return { ok: false, status: 400, message: `项目路径越界：${JSON.stringify(value)} 不在仓库目录内` };
    }

    try {
      const realPath = realpathSync(hit.absolutePath);
      if (!isInsideRoots(realRoots, realPath)) {
        return {
          ok: false,
          status: 400,
          message: `项目路径越界：${JSON.stringify(value)} 经真实路径解析后不在授权目录内`,
        };
      }
    } catch {
      // 目标不存在（如写入新文件）时取不到 realpath，交给调用方按「文件不存在」处理。
    }

    return {
      ok: true,
      absolutePath: hit.absolutePath,
      relativePath: path.relative(hit.root.lexical, hit.absolutePath),
    };
  }

  return { resolve, isInside };
}
