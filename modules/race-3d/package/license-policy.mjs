/**
 * 素材准入策略（issue #66 用户确认评论 / ADR-0025 决策 6）。
 *
 * 第一版 Scene Package 可能公开分享，因此只接受许可明确且允许再分发、修改、
 * 视频导出的来源；ODbL 与来源/许可链不清的数据一律拒绝，不从受限在线瓦片
 * 反向提取。本策略是工程准入规则，不构成法律意见。
 */

/** 宽松许可白名单；逐数据集核验，不以平台整体开放推断具体资产许可。 */
export const ALLOWED_LICENSE_IDS = Object.freeze([
  'CC0-1.0',
  'CC-BY-4.0',
  'Apache-2.0',
  'CDLA-Permissive-2.0',
  /** 项目自建几何：必须附来源、依据与精度说明，不能冒用外部数据许可。 */
  'SELF-AUTHORED',
]);

/** 明确排除：ODbL 会让可分享的场景包承担衍生数据库义务。 */
const DENIED_LICENSE_PATTERN = /^ODbL/i;

const REQUIRED_NONEMPTY = [
  ['licenseId', 'LICENSE_MISSING'],
  ['attribution', 'ATTRIBUTION_MISSING'],
  ['source', 'SOURCE_MISSING'],
  ['sourceVersion', 'SOURCE_VERSION_MISSING'],
  ['accessedAt', 'ACCESSED_AT_MISSING'],
  ['evidence', 'EVIDENCE_MISSING'],
];

/**
 * 评估单个资源的许可与归属元数据。
 * @returns {{code: string, message: string}[]} 空数组表示准入通过。
 */
export function evaluateResourceLicense(license) {
  const issues = [];
  if (!license || typeof license !== 'object') {
    return [{ code: 'LICENSE_MISSING', message: '资源缺少 license 元数据' }];
  }

  for (const [field, code] of REQUIRED_NONEMPTY) {
    if (typeof license[field] !== 'string' || license[field].trim() === '') {
      issues.push({ code, message: `license.${field} 不能为空` });
    }
  }

  const id = license.licenseId;
  if (typeof id === 'string' && id.trim() !== '') {
    if (DENIED_LICENSE_PATTERN.test(id)) {
      issues.push({ code: 'LICENSE_DENIED', message: `拒绝 ODbL 许可资源: ${id}` });
    } else if (id.startsWith('COPERNICUS-DEM')) {
      // Copernicus DEM 不是 CC0：必须随包附带专用来源声明/免责声明快照文件，
      // 且该快照的路径必须由 licenseSnapshotPath 指向（verifyPackageDir 会验实体）。
      if (license.noticeIncluded !== true || !license.evidence
        || typeof license.licenseSnapshotPath !== 'string' || license.licenseSnapshotPath === '') {
        issues.push({
          code: 'LICENSE_NOTICE_REQUIRED',
          message: 'Copernicus DEM 必须附带来源声明快照 (noticeIncluded + evidence + licenseSnapshotPath)',
        });
      }
    } else if (!ALLOWED_LICENSE_IDS.includes(id)) {
      issues.push({ code: 'LICENSE_NOT_ALLOWED', message: `许可 ${id} 不在第一版白名单内` });
    }
  }

  if (typeof license.licenseUrl !== 'string' || !/^https?:\/\//.test(license.licenseUrl)) {
    issues.push({ code: 'LICENSE_URL_INVALID', message: 'license.licenseUrl 必须是 http(s) 地址' });
  }
  if (license.redistributionAllowed !== true) {
    issues.push({ code: 'REDISTRIBUTION_DENIED', message: '资源不允许随 Scene Package 再分发' });
  }
  if (license.modificationAllowed !== true) {
    issues.push({ code: 'MODIFICATION_DENIED', message: '资源不允许裁剪/修改' });
  }
  if (license.offlineCachingAllowed !== true) {
    issues.push({ code: 'OFFLINE_CACHE_DENIED', message: '资源不允许离线缓存（Scene Package 的必要用途）' });
  }
  if (license.videoExportAllowed !== true) {
    issues.push({ code: 'VIDEO_EXPORT_DENIED', message: '资源未明确允许视频导出' });
  }
  if (license.shareAlike === true) {
    issues.push({ code: 'SHARE_ALIKE', message: 'shareAlike 会引入额外分发义务，第一版不准入' });
  }
  return issues;
}
