/**
 * 子组件注册表（ADR 0018）。
 *
 * 三件事必须同时成立，否则「编辑器能勾、渲染画不出」就会重新出现：
 * 注册表覆盖 Schema 里全部子组件键；每个键都归属正确的父组件；按注册表算出的最小行数
 * 拿去真渲染确实不抛错。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCanvas, registerFonts } from '../cli/adapter.mjs';
import { prepareStatic } from '../shared/hud.js';
import { resolvePreset } from '../shared/presets.js';
import {
  PROFILE_MIN_HEIGHT,
  SUBCOMPONENTS,
  requiredRowSpan,
  subcomponentsOf,
} from '../shared/subcomponents.js';
import { setSubcomponent } from '../editor/layout-edit.js';

await registerFonts();

const schema = JSON.parse(
  readFileSync(new URL('../docs/schema/project.schema.json', import.meta.url), 'utf8'),
);
const SUBCOMPONENT_KEYS = Object.keys(
  schema.$defs.componentLayout.properties.subcomponents.properties,
);

const PRESET = resolvePreset('douyin-portrait');
const sample = JSON.parse(readFileSync(new URL('./fixtures/sample.json', import.meta.url), 'utf8'));
const componentById = (id) => sample.layout.components.find((component) => component.id === id);

test('注册表覆盖 Schema 里的每一个子组件键，且不重复', () => {
  const registered = Object.values(SUBCOMPONENTS).flatMap((entries) => entries.map((entry) => entry.id));
  assert.deepEqual([...registered].sort(), [...SUBCOMPONENT_KEYS].sort());
  assert.equal(new Set(registered).size, registered.length);
});

test('子组件归属正确：进度管刻度与剖面，指标卡管功率与海拔数值', () => {
  assert.deepEqual(subcomponentsOf('progress').map((entry) => entry.id), ['lapMarkers', 'elevationProfile']);
  assert.deepEqual(subcomponentsOf('metrics').map((entry) => entry.id), ['power', 'elevation']);
  assert.deepEqual(subcomponentsOf('route'), []);
  assert.deepEqual(subcomponentsOf('weather'), []);
});

test('最小行数从主题常量现算：格位 40 px 时剖面要 3 行', () => {
  assert.equal(requiredRowSpan('progress', 'elevationProfile', PRESET), 3);
  // 不改变高度的子组件不返回行数，编辑器据此不做撑高。
  assert.equal(requiredRowSpan('progress', 'lapMarkers', PRESET), undefined);
  assert.equal(requiredRowSpan('metrics', 'power', PRESET), undefined);
});

test('按最小行数真渲染不抛错，且剖面确实拿到不低于下限的高度', () => {
  const rowSpan = requiredRowSpan('progress', 'elevationProfile', PRESET);
  const component = {
    ...componentById('progress'),
    rowSpan,
    subcomponents: { ...componentById('progress').subcomponents, elevationProfile: true },
  };
  const activity = {
    ...sample.activity,
    totalDistanceM: 1000,
    samples: [
      { tMs: 0, distanceM: 0, altitudeM: 10, speedMps: null, heartRateBpm: null, cadenceSpm: null, powerWatts: null, lat: null, lon: null },
      { tMs: 1000, distanceM: 500, altitudeM: 60, speedMps: null, heartRateBpm: null, cadenceSpm: null, powerWatts: null, lat: null, lon: null },
      { tMs: 2000, distanceM: 1000, altitudeM: 30, speedMps: null, heartRateBpm: null, cadenceSpm: null, powerWatts: null, lat: null, lon: null },
    ],
  };
  const metrics = {
    ...sample.samples.find((entry) => entry.id === 'full').metrics,
    distanceM: 400,
    availability: { ...sample.samples.find((entry) => entry.id === 'full').metrics.availability, altitude: true },
  };

  const { ctx } = createCanvas({ width: PRESET.width, height: PRESET.height });
  const layer = prepareStatic(ctx, { preset: PRESET, components: [component], metrics, activity });
  const item = layer.plan.find((entry) => entry.componentId === 'progress');

  assert.ok(item.progress.elevation.plot.height >= PROFILE_MIN_HEIGHT);
});

test('勾上剖面自动撑到最小行数，其余字段保持不动', () => {
  const components = [
    { ...componentById('progress'), rowSpan: 2 },
    componentById('route'),
  ];
  const next = setSubcomponent(components, 'progress', 'elevationProfile', true, PRESET);
  const progress = next.find((component) => component.id === 'progress');

  assert.equal(progress.subcomponents.elevationProfile, true);
  assert.equal(progress.rowSpan, 3);
  // 别的组件与自身的其它字段一律不动。
  assert.deepEqual(next.find((component) => component.id === 'route'), componentById('route'));
  assert.equal(progress.col, components[0].col);
  assert.equal(progress.anchor, components[0].anchor);
});

test('已经是 4 行时勾选不回退，关掉也不自动缩回', () => {
  const components = [{ ...componentById('progress'), rowSpan: 4 }];
  const on = setSubcomponent(components, 'progress', 'elevationProfile', true, PRESET);
  assert.equal(on[0].rowSpan, 4);

  const off = setSubcomponent(on, 'progress', 'elevationProfile', false, PRESET);
  assert.equal(off[0].rowSpan, 4);
  assert.equal(off[0].subcomponents.elevationProfile, false);
});
