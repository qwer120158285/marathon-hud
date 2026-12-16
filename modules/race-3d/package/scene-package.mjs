/**
 * Scene Package 构建与校验（Phase 1 工作项 C / 验收 1、6、7）。
 *
 * manifest 是场景包的唯一真相：记录范围、原点、坐标/高程参考、资源路径与
 * 哈希、版本、构建器与参数、素材来源与许可。校验把 schema 错误、资源缺失/
 * 篡改和未准入素材一次性报告出来，路径明确到具体资源。
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  SCENE_PACKAGE_SCHEMA_VERSION,
  validateManifestSchema,
} from './manifest-schema.mjs';
import { evaluateResourceLicense } from './license-policy.mjs';

export { SCENE_PACKAGE_SCHEMA_VERSION };
export const MANIFEST_FILENAME = 'manifest.json';

export function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** 构建器入口：先把 manifest 按 schema 校验，再冻结为不可变对象。 */
export function buildScenePackageManifest(manifest) {
  const issues = validateManifestSchema(manifest);
  if (issues.length > 0) {
    const detail = issues.map((i) => `${i.path || '/'}: ${i.message}`).join('; ');
    throw new Error(`Scene Package manifest 校验失败: ${detail}`);
  }
  return deepFreeze(JSON.parse(JSON.stringify({ ...manifest, schemaVersion: SCENE_PACKAGE_SCHEMA_VERSION })));
}

function isSafeRelativePath(resourcePath) {
  if (typeof resourcePath !== 'string' || resourcePath === '') return false;
  if (path.isAbsolute(resourcePath)) return false;
  if (/^[A-Za-z]+:/.test(resourcePath)) return false;
  const normalized = path.normalize(resourcePath);
  return normalized === resourcePath && !normalized.split(path.sep).includes('..');
}

function issue(code, pathValue, message) {
  return { code, path: pathValue, message };
}

/**
 * 校验一个已落盘的场景包。
 * @param {string} packageDir 场景包根目录（含 manifest.json）
 * @returns {Promise<{ok: boolean, issues: object[], resourceCount: number, totalBytes: number}>}
 */
export async function verifyPackageDir(packageDir, { manifestFilename = MANIFEST_FILENAME } = {}) {
  const issues = [];
  const manifestPath = path.join(packageDir, manifestFilename);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      issues: [issue('MANIFEST_UNREADABLE', manifestFilename, `manifest 无法读取或解析: ${error}`)],
      resourceCount: 0,
      totalBytes: 0,
    };
  }

  for (const schemaIssue of validateManifestSchema(manifest)) {
    issues.push(issue('SCHEMA_INVALID', schemaIssue.path, schemaIssue.message));
  }

  const root = path.resolve(packageDir);
  let totalBytes = 0;
  const resources = Array.isArray(manifest.resources) ? manifest.resources : [];
  for (const resource of resources) {
    const label = resource?.path ?? '<missing-path>';
    if (!isSafeRelativePath(label)) {
      issues.push(issue('UNSAFE_RESOURCE_PATH', label, '资源 path 必须是包内安全相对路径'));
      continue;
    }
    const absolute = path.resolve(root, label);
    if (!absolute.startsWith(`${root}${path.sep}`)) {
      issues.push(issue('UNSAFE_RESOURCE_PATH', label, '资源路径逃出场景包目录'));
      continue;
    }
    let bytes;
    try {
      bytes = await readFile(absolute);
    } catch {
      issues.push(issue('MISSING_FILE', label, '资源文件不存在或不可读'));
      continue;
    }
    totalBytes += bytes.length;
    if (typeof resource.bytes === 'number' && bytes.length !== resource.bytes) {
      issues.push(issue('BYTES_MISMATCH', label, `资源字节数 ${bytes.length}，清单记录 ${resource.bytes}`));
    }
    const actualHash = hashBytes(bytes);
    if (typeof resource.sha256 === 'string' && actualHash !== resource.sha256) {
      issues.push(issue('HASH_MISMATCH', label, `资源 SHA-256 ${actualHash}，清单记录 ${resource.sha256}`));
    }
    for (const licenseIssue of evaluateResourceLicense(resource.license)) {
      issues.push(issue(licenseIssue.code, label, licenseIssue.message));
    }

    // 授权证据不能只是非空字符串：声明了快照路径就必须能在包内读到实体文件。
    const snapshotPath = resource.license?.licenseSnapshotPath;
    if (typeof snapshotPath === 'string' && snapshotPath !== '') {
      if (!isSafeRelativePath(snapshotPath)) {
        issues.push(issue('UNSAFE_SNAPSHOT_PATH', label, `licenseSnapshotPath 不是安全相对路径: ${snapshotPath}`));
      } else {
        const snapshotAbsolute = path.resolve(root, snapshotPath);
        if (!snapshotAbsolute.startsWith(`${root}${path.sep}`)) {
          issues.push(issue('UNSAFE_SNAPSHOT_PATH', label, 'licenseSnapshotPath 逃出场景包目录'));
        } else {
          try {
            await readFile(snapshotAbsolute);
          } catch {
            issues.push(issue('SNAPSHOT_MISSING', snapshotPath, '许可快照实体文件不存在或不可读'));
          }
        }
      }
    }
  }

  const requiredRoles = ['roads', 'buildings', 'terrain', 'landmarks'];
  const roles = new Set(resources.map((resource) => resource?.role));
  for (const role of requiredRoles) {
    if (!roles.has(role)) issues.push(issue('ROLE_MISSING', `/resources/${role}`, `缺少 ${role} 资源`));
  }

  return {
    ok: issues.length === 0,
    issues,
    resourceCount: resources.length,
    totalBytes,
  };
}

/** 把校验报告转成人类可读错误；ok 时返回 null。 */
export function formatVerificationIssues(report) {
  if (report.ok) return null;
  return report.issues.map((i) => `[${i.code}] ${i.path || '/'}: ${i.message}`).join('\n');
}
