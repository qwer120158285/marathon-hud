/**
 * ScenePackage manifest JSON Schema（Phase 1 工作项 C，ADR-0025「Scene Package」）。
 *
 * 清单必须版本化，并显式记录范围、原点、坐标/高程参考、资源路径与哈希、
 * 版本与构建器版本、数据来源与许可证。校验器只实现本项目用到的 JSON Schema
 * 子集（type/required/properties/additionalProperties/enum/const/pattern/
 * minLength/minItems/minimum/items/format），不引入运行时依赖。
 */

export const SCENE_PACKAGE_SCHEMA_VERSION = '1.0';

const RELATIVE_PATH_PATTERN = '^(?![/\\\\])(?![A-Za-z]+:)(?!.*\\.\\.)[A-Za-z0-9._\\-/]+$';
const SHA256_PATTERN = '^[0-9a-f]{64}$';
const DATE_TIME_PATTERN = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$';

const licenseSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'licenseId', 'licenseUrl', 'attribution', 'source', 'sourceVersion', 'accessedAt',
    'redistributionAllowed', 'modificationAllowed', 'offlineCachingAllowed',
    'shareAlike', 'videoExportAllowed', 'evidence',
  ],
  properties: {
    licenseId: { type: 'string', minLength: 1 },
    licenseUrl: { type: 'string', pattern: '^https?://' },
    attribution: { type: 'string', minLength: 1 },
    source: { type: 'string', minLength: 1 },
    sourceVersion: { type: 'string', minLength: 1 },
    accessedAt: { type: 'string', pattern: DATE_TIME_PATTERN },
    redistributionAllowed: { type: 'boolean' },
    modificationAllowed: { type: 'boolean' },
    offlineCachingAllowed: { type: 'boolean' },
    shareAlike: { type: 'boolean' },
    videoExportAllowed: { type: 'boolean' },
    evidence: { type: 'string', minLength: 1 },
    noticeIncluded: { type: 'boolean' },
    licenseSnapshotPath: { type: 'string', pattern: RELATIVE_PATH_PATTERN },
  },
};

const resourceSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'role', 'path', 'bytes', 'sha256', 'license'],
  properties: {
    id: { type: 'string', minLength: 1 },
    role: { type: 'string', enum: ['roads', 'buildings', 'terrain', 'landmarks', 'attribution', 'other'] },
    path: { type: 'string', pattern: RELATIVE_PATH_PATTERN },
    bytes: { type: 'integer', minimum: 0 },
    sha256: { type: 'string', pattern: SHA256_PATTERN },
    featureCount: { type: 'integer', minimum: 0 },
    license: licenseSchema,
  },
};

export const SCENE_PACKAGE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://github.com/qwer120158285/marathon-hud/blob/main/docs/scene-package.schema.json',
  title: 'ScenePackage manifest',
  type: 'object',
  additionalProperties: false,
  required: [
    'schemaVersion', 'packageId', 'name', 'version', 'generatedAt', 'builder',
    'build', 'extent', 'origin', 'coordinate', 'resources',
  ],
  properties: {
    schemaVersion: { const: SCENE_PACKAGE_SCHEMA_VERSION },
    packageId: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]*$' },
    name: { type: 'string', minLength: 1 },
    version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+' },
    generatedAt: { type: 'string', pattern: DATE_TIME_PATTERN },
    notes: { type: 'string' },
    builder: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'version'],
      properties: {
        name: { type: 'string', minLength: 1 },
        version: { type: 'string', minLength: 1 },
        commit: { type: 'string' },
      },
    },
    build: {
      type: 'object',
      additionalProperties: false,
      required: ['parameters', 'inputVersions', 'deterministic'],
      properties: {
        parameters: { type: 'object' },
        inputVersions: { type: 'object' },
        deterministic: { type: 'boolean' },
      },
    },
    extent: {
      type: 'object',
      additionalProperties: false,
      required: ['minLon', 'minLat', 'maxLon', 'maxLat'],
      properties: {
        minLon: { type: 'number', minimum: -180 },
        minLat: { type: 'number', minimum: -90 },
        maxLon: { type: 'number', maximum: 180 },
        maxLat: { type: 'number', maximum: 90 },
      },
    },
    origin: {
      type: 'object',
      additionalProperties: false,
      required: ['lon', 'lat', 'h', 'verticalDatum', 'verticalOffsetMeters', 'defaultHeightMeters'],
      properties: {
        lon: { type: 'number', minimum: -180, maximum: 180 },
        lat: { type: 'number', minimum: -90, maximum: 90 },
        h: { type: 'number' },
        verticalDatum: { type: 'string', minLength: 1 },
        verticalOffsetMeters: { type: 'number' },
        defaultHeightMeters: { type: 'number', minimum: 0 },
      },
    },
    coordinate: {
      type: 'object',
      additionalProperties: false,
      required: ['inputCRS', 'localCRS', 'unit', 'axes'],
      properties: {
        inputCRS: { const: 'WGS84' },
        localCRS: { const: 'ENU' },
        unit: { const: 'm' },
        axes: { type: 'array', minItems: 3, items: { type: 'string' } },
      },
    },
    resources: { type: 'array', minItems: 1, items: resourceSchema },
  },
};

function jsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(value, expected) {
  const actual = jsonType(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  if (expected === 'integer') return actual === 'integer';
  return actual === expected;
}

function validate(value, schema, path, issues) {
  if (schema.type !== undefined && !matchesType(value, schema.type)) {
    issues.push({ path: path || '/', message: `应为 ${schema.type}，实际为 ${jsonType(value)}` });
    return issues;
  }
  if (schema.const !== undefined && value !== schema.const) {
    issues.push({ path: path || '/', message: `必须等于 ${JSON.stringify(schema.const)}` });
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    issues.push({ path: path || '/', message: `必须是 ${schema.enum.join('/')} 之一` });
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push({ path, message: `长度至少 ${schema.minLength}` });
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      issues.push({ path, message: `字符串不符合格式约束 (${schema.pattern})` });
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({ path, message: `必须 ≥ ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push({ path, message: `必须 ≤ ${schema.maximum}` });
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      issues.push({ path, message: `数组至少 ${schema.minItems} 项` });
    }
    if (schema.items !== undefined) {
      value.forEach((item, index) => validate(item, schema.items, `${path}/${index}`, issues));
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const required of schema.required ?? []) {
      if (!Object.hasOwn(value, required)) {
        issues.push({ path: `${path}/${required}`, message: '缺少必填字段' });
      }
    }
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${path}/${key}`;
      const childSchema = schema.properties?.[key];
      if (childSchema !== undefined) {
        validate(child, childSchema, childPath, issues);
      } else if (schema.additionalProperties === false) {
        issues.push({ path: childPath, message: '不允许的额外字段' });
      }
    }
  }
  return issues;
}

/** @returns {{path: string, message: string}[]} 空数组表示通过。 */
export function validateManifestSchema(manifest) {
  return validate(manifest, SCENE_PACKAGE_SCHEMA, '', []);
}
