/**
 * 三套页面骨架。
 *
 * 三者共用同一份数据、同一套动作、同一个素材选择器（由外部注入），
 * 只改「功能摆在哪一格」：
 *   A 收纳：一个页面，侧栏分三组折叠，画布独占主舞台
 *   B 分步：准备 / 布局 / 出片 三页，每页只留该步的东西
 *   C 工作台：左导航 + 中舞台（布局 ⇄ 时间轴）+ 右检查器
 */

import { h, fragment } from './dom.js';
import { componentNames, resolvePreset, resolveComponentRect } from './data.js';

const PICKER_LABEL = { a: '双槽位 + 过滤', b: '双槽位 + 目录树', c: '单列表 + 筛选' };
const SKELETON_LABEL = { a: 'A · 收纳', b: 'B · 分步', c: 'C · 工作台' };

// ---------------------------------------------------------------------------
// 共用小件
// ---------------------------------------------------------------------------

function card(title, body, { aside = null, note = null, class: extra = '' } = {}) {
  return h(
    'section',
    { class: `card ${extra}`.trim() },
    h('div', { class: 'card-head' }, h('h3', { text: title }), aside),
    note ? h('p', { class: 'card-note', text: note }) : null,
    body,
  );
}

function kv(label, value, { mono = false } = {}) {
  return h(
    'div',
    { class: 'kv' },
    h('span', { class: 'kv-label', text: label }),
    h('span', { class: `kv-value${mono ? ' mono' : ''}`, text: value }),
  );
}

function presetChips(state, actions) {
  const source = state.project?.layout?.sourcePresetId ?? 'douyin-portrait';
  const targets = state.project?.targetPresets ?? [];
  return fragment(
    h(
      'div',
      { class: 'chip-card source' },
      h('span', { class: 'chip-label', text: '编辑预设' }),
      h('select', {
        class: 'chip-select',
        onchange: (event) => actions.setPreset(event.target.value),
      }, ...Object.entries(state.presets).map(([id, preset]) => h('option', {
        value: id,
        text: preset.displayName,
        selected: id === source,
      }))),
    ),
    h(
      'div',
      { class: 'chip-card target' },
      h('span', { class: 'chip-label', text: '目标预设' }),
      h('div', { class: 'chip-list' }, ...targets.map((id) => h('span', {
        class: 'chip',
        text: state.presets[id]?.displayName ?? id,
      }))),
    ),
  );
}

function mountCanvas(state) {
  const presetId = state.project?.layout?.sourcePresetId ?? 'douyin-portrait';
  const preset = resolvePreset(presetId);
  const canvas = h('canvas', { class: 'hud-canvas', 'aria-label': '布局区示意' });
  canvas.width = preset.width;
  canvas.height = preset.height;
  drawStage(canvas, preset, state);
  return canvas;
}

function drawStage(canvas, preset, state) {
  const ctx = canvas.getContext('2d');
  const { width, height, cellSize, safeArea } = preset;
  ctx.clearRect(0, 0, width, height);

  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, '#0b1220');
  bg.addColorStop(1, '#141d2c');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = 'rgba(255,255,255,0.045)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x <= width; x += cellSize) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  for (let y = 0; y <= height; y += cellSize) {
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  ctx.stroke();

  ctx.setLineDash([cellSize * 0.6, cellSize * 0.4]);
  ctx.strokeStyle = 'rgba(110,200,255,0.55)';
  ctx.lineWidth = Math.max(2, cellSize * 0.08);
  ctx.strokeRect(safeArea.x, safeArea.y, safeArea.width, safeArea.height);
  ctx.setLineDash([]);

  ctx.font = `${Math.round(cellSize * 0.5)}px -apple-system, "PingFang SC", sans-serif`;
  for (const component of state.project?.layout?.components ?? []) {
    if (component.visible === false) continue;
    const rect = resolveComponentRect(component, preset);
    const selected = state.selectedComponentId === component.id;
    ctx.fillStyle = selected ? 'rgba(110,200,255,0.22)' : 'rgba(110,200,255,0.09)';
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    ctx.strokeStyle = selected ? '#6ec8ff' : 'rgba(110,200,255,0.6)';
    ctx.lineWidth = selected ? Math.max(3, cellSize * 0.1) : Math.max(1.5, cellSize * 0.05);
    ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
    ctx.fillStyle = '#cfe6ff';
    ctx.textBaseline = 'top';
    ctx.fillText(componentNames[component.id] ?? component.id, rect.x + cellSize * 0.3, rect.y + cellSize * 0.3);
  }

  ctx.fillStyle = 'rgba(255,255,255,0.16)';
  ctx.font = `${Math.round(cellSize * 0.42)}px -apple-system, "PingFang SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.fillText('布局区示意 · 原型不绘制真实 HUD', width / 2, height - cellSize * 0.9);
  ctx.textAlign = 'left';
}

/** 两个槽位都选定了才算素材就绪：校准与出片都依赖这一步。 */
function assetsReady(state) {
  return Boolean(state.project?.sourceVideo?.path) && Boolean(state.project?.tcx?.path);
}

function stageBox(state, { timeline = false } = {}) {
  const presetId = state.project?.layout?.sourcePresetId ?? 'douyin-portrait';
  const preset = resolvePreset(presetId);
  return h(
    'div',
    { class: 'stage-inner' },
    timeline
      ? h(
        'div',
        { class: 'timeline-strip' },
        h(
          'div',
          { class: 'film-wrap' },
          h('div', { class: 'film' }),
          h('div', { class: 'playhead', style: 'left:38%' }),
        ),
        h(
          'div',
          { class: 'timeline-meta' },
          h('strong', { text: '帧 637 / 49391' }),
          h('span', { text: '视频 00:21.2 · 运动时刻 00:09.7 · 距离 1.42 km' }),
        ),
        h('p', {
          class: 'timeline-note',
          text: '交互式时间轴是独立页面（Q3），舞台这一格只承载入口与当前指针读数 —— 不在工作台里重画一遍。',
        }),
        h('a', {
          class: 'btn mini primary',
          href: '/docs/prototypes/timeline-calibration.html',
          text: '打开交互式时间轴校准 ↗',
        }),
      )
      : h('div', { class: 'canvas-frame', style: `--ratio:${preset.width}/${preset.height}` }, mountCanvas(state)),
    h('p', { class: 'stage-caption', text: `${preset.displayName} · ${preset.width}×${preset.height} · 格位 ${Math.round(preset.cellSize)}px` }),
  );
}

function projectOverview(state) {
  return card('工程概览', h(
    'div',
    { class: 'inspector-body' },
    kv('工程文件', state.projectPath, { mono: true }),
    kv('目标预设', (state.project?.targetPresets ?? []).map((id) => state.presets[id]?.displayName ?? id).join(' / ')),
    kv('成片输出', state.project?.output?.path ?? '—', { mono: true }),
    kv('编码', `${state.project?.output?.codec ?? '—'} · crf ${state.crf ?? 18} · ${state.project?.output?.fps ?? 30} fps`, { mono: true }),
    kv('对齐偏移', `${state.project?.alignmentOffsetMs ?? 0} ms`, { mono: true }),
  ));
}

function componentList(state, actions) {
  return h(
    'ul',
    { class: 'component-list' },
    ...(state.project?.layout?.components ?? []).map((component) => h(
      'li',
      {},
      h(
        'button',
        {
          class: `component-row${state.selectedComponentId === component.id ? ' on' : ''}${component.visible === false ? ' off' : ''}`,
          type: 'button',
          onclick: () => actions.selectComponent(component.id),
        },
        h('span', { class: 'dot', dataset: { visible: String(component.visible !== false) } }),
        h('span', { class: 'component-name', text: componentNames[component.id] ?? component.id }),
        h('span', { class: 'component-geo', text: `${component.anchor} · ${component.col},${component.row} · ${component.colSpan}×${component.rowSpan}` }),
      ),
    )),
  );
}

function validationBlock(state) {
  const warnings = [
    '天气组件距底部安全边距仅 1 格，B 站横屏下会被界面遮挡风险中等',
  ];
  return h(
    'div',
    { class: 'validation' },
    h(
      'div',
      { class: 'validation-sum ok' },
      h('strong', { text: '两个目标预设全部通过' }),
      h('span', { text: '候选布局可保存' }),
    ),
    h('ul', { class: 'msg-list' }, ...warnings.map((text) => h('li', { class: 'warn', text }))),
  );
}

function offsetBlock(state, actions) {
  const suggested = -11500;
  const current = state.project?.alignmentOffsetMs ?? null;
  return card(
    '对齐偏移',
    h(
      'div',
      { class: 'offset' },
      kv('容器创建时刻', '2026-11-24 15:03:53'),
      kv('运动记录首点', '2026-11-24 15:23:10'),
      kv('时间差', '−19 分 17 秒'),
      kv('建议偏移量', `${suggested} ms`),
      h('p', { class: 'card-note', text: '容器时刻只作建议依据，不代表拍摄时刻；采用后仍建议用独立时间轴页做视觉校准。' }),
      h(
        'div',
        { class: 'row' },
        h('label', { class: 'hint', for: `offset-${state.skeleton}`, text: '当前偏移' }),
        h('input', {
          id: `offset-${state.skeleton}`,
          class: 'input mono',
          type: 'number',
          step: '1',
          value: String(current ?? 0),
          onchange: (event) => actions.setOffset(Number(event.target.value)),
        }),
        h('span', { class: 'hint', text: 'ms' }),
        h('button', {
          class: 'btn mini',
          type: 'button',
          text: '采用建议值',
          onclick: () => actions.setOffset(suggested),
        }),
      ),
    ),
    { note: null },
  );
}

function renderBlock(state, actions) {
  const task = state.task.render;
  const running = task.state === 'running';
  return card(
    '渲染',
    h(
      'div',
      { class: 'render' },
      h('div', { class: 'row' }, h('input', {
        class: 'input mono grow',
        type: 'text',
        value: state.project?.output?.path ?? 'out/douyin-portrait.mp4',
        onchange: (event) => actions.setOutputPath(event.target.value),
      })),
      h(
        'div',
        { class: 'row wrap' },
        h('span', { class: 'tag', text: `libx264 · crf ${state.crf ?? 18} · preset ${state.encoderPreset ?? 'slow'}` }),
        h('span', { class: 'tag', text: `${state.project?.output?.fps ?? 30} fps` }),
        h('span', { class: 'tag', text: state.project?.timezone ?? 'Asia/Shanghai' }),
      ),
      h(
        'div',
        { class: 'fade-row' },
        h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: state.project?.fade?.in?.enabled !== false }), '淡入'),
        h('input', { class: 'input narrow mono', type: 'number', value: String(state.project?.fade?.in?.ms ?? 2000) }),
        h('span', { class: 'hint', text: 'ms' }),
        h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: state.project?.fade?.out?.enabled !== false }), '淡出'),
        h('input', { class: 'input narrow mono', type: 'number', value: String(state.project?.fade?.out?.ms ?? 2000) }),
        h('span', { class: 'hint', text: 'ms' }),
      ),
      h('div', { class: 'progress-line' }, h('i', { style: `width:${Math.round(task.pct ?? 0)}%` })),
      h(
        'div',
        { class: 'row between' },
        h('span', { class: `task-text ${running ? 'on' : ''}`, text: taskText(task) }),
        h(
          'div',
          { class: 'row' },
          running
            ? fragment(
              h('button', { class: 'btn mini', type: 'button', text: '暂停', onclick: () => actions.toast('原型里暂停只切文案：真实实现会挂起整个进程组（ADR-0009）') }),
              h('button', { class: 'btn mini danger', type: 'button', text: '取消', onclick: () => actions.stopTask('render') }),
            )
            : h('button', {
              class: 'btn mini primary',
              type: 'button',
              text: '开始渲染（模拟）',
              onclick: () => actions.startTask('render'),
            }),
        ),
      ),
      h('p', { class: 'card-note', text: '原型只跑本地假进度，不启动 CLI、不写临时产物。' }),
    ),
  );
}

function taskText(task) {
  if (task.state === 'idle') return '尚未启动';
  if (task.state === 'done') return `完成 · 耗时 ${Math.round((task.elapsedMs ?? 0) / 1000)} 秒`;
  const stage = { preparing: '准备中', rendering: '渲染中', finalizing: '收尾中' }[task.stage] ?? '进行中';
  return `${stage} · ${Math.round(task.pct ?? 0)}%`;
}

function previewBlock(state, actions, { compact = false } = {}) {
  const task = state.task.preview;
  const total = 7;
  const done = task.done ?? 0;
  return card(
    '抽帧预览',
    h(
      'div',
      { class: 'preview' },
      h(
        'div',
        { class: 'row' },
        h('label', { class: 'hint', text: '张数' }),
        h('input', { class: 'input narrow mono', type: 'number', value: '7' }),
        h('button', {
          class: 'btn mini',
          type: 'button',
          text: '抽帧预览（模拟）',
          onclick: () => actions.startTask('preview'),
        }),
        h('span', { class: 'hint', text: '首帧 / 尾帧 + 中间五张' }),
      ),
      h(
        'div',
        { class: 'segbar' },
        ...[['准备', task.stage === 'preparing' ? 'on' : task.state === 'done' ? 'done' : ''], [`抽帧 ${done}/${total}`, task.stage === 'rendering' ? 'on' : task.state === 'done' ? 'done' : ''], ['收尾', task.stage === 'finalizing' ? 'on' : task.state === 'done' ? 'done' : '']].map(([label, cls]) => h(
          'div',
          { class: `seg ${cls}` },
          h('i', { class: 'fill' }),
          h('span', { text: label }),
        )),
      ),
      h(
        'div',
        { class: `thumbs${compact ? ' compact' : ''}` },
        ...Array.from({ length: total }, (_, index) => h(
          'div',
          { class: `thumb${index < done ? ' ready' : ''}` },
          h('span', { class: 'thumb-idx', text: `#${index + 1}` }),
          h('span', { class: 'thumb-frame', text: index < done ? `帧 ${frameOf(index, total)}` : '等待' }),
        )),
      ),
      h(
        'ul',
        { class: 'feed' },
        ...(task.events ?? []).slice(-6).map((event) => h(
          'li',
          {},
          h('span', { class: 'feed-at mono', text: event.at }),
          h('span', { text: event.text }),
        )),
        (task.events ?? []).length === 0 ? h('li', { class: 'muted', text: '活动流会在预览开始后逐条追加，刷新页面仍可回放' }) : null,
      ),
    ),
  );
}

function frameOf(index, total) {
  const totalFrames = 49391;
  return index === 0 ? 0 : index === total - 1 ? totalFrames - 1 : Math.round((totalFrames - 1) * (index / (total - 1)));
}

function statusbar(state, actions) {
  const render = state.task.render;
  const preview = state.task.preview;
  return h(
    'footer',
    { class: 'statusbar' },
    h(
      'div',
      { class: 'status-group' },
      h('span', { class: `pill ${render.state}`, text: `渲染：${render.state === 'running' ? `${Math.round(render.pct)}%` : render.state === 'done' ? '已完成' : '空闲'}` }),
      h('span', { class: `pill ${preview.state}`, text: `预览：${preview.state === 'running' ? `${preview.done ?? 0}/7` : preview.state === 'done' ? '已完成' : '空闲'}` }),
    ),
    h(
      'div',
      { class: 'status-group' },
      h('span', { class: 'status-note', text: state.dirty ? '有未保存改动（原型不写盘）' : '与磁盘一致' }),
      h('span', { class: `status-note ${state.source === 'sample' ? 'warn' : ''}`, text: state.source === 'sample' ? '示例数据' : '真实数据' }),
      h('span', { class: 'status-note', text: `骨架 ${SKELETON_LABEL[state.skeleton]} · 选择器 ${PICKER_LABEL[state.picker]}` }),
    ),
  );
}

function saveButton(actions, { compact = false } = {}) {
  return h('button', {
    class: `btn${compact ? ' mini' : ''} primary`,
    type: 'button',
    text: '保存',
    onclick: () => actions.save(),
  });
}

// ---------------------------------------------------------------------------
// A · 收纳
// ---------------------------------------------------------------------------

function skeletonA(state, actions, picker) {
  const group = (title, summary, body, open = true) => h(
    'details',
    { class: 'group', open },
    h('summary', {}, h('h2', { text: title }), h('span', { class: 'group-summary', text: summary })),
    h('div', { class: 'group-body' }, body),
  );

  return h(
    'div',
    { class: 'sk sk-a' },
    h(
      'header',
      { class: 'topbar' },
      h(
        'div',
        { class: 'title-block' },
        h('h1', { text: '马拉松 HUD 编辑器' }),
        h('p', { class: 'hint', text: '方案 A · 一个页面，侧栏分三组，画布独占主舞台' }),
      ),
      h('div', { class: 'preset-bar' }, presetChips(state, actions)),
      saveButton(actions),
    ),
    h(
      'div',
      { class: 'workspace' },
      h(
        'aside',
        { class: 'sidebar' },
        group('① 输入', '素材 · 对齐', fragment(
          picker(),
          offsetBlock(state, actions),
        )),
        group('② 布局', '组件 · 校验', fragment(
          componentList(state, actions),
          validationBlock(state),
        )),
        group('③ 出片', '预览 · 渲染', fragment(
          previewBlock(state, actions, { compact: true }),
          renderBlock(state, actions),
        ), false),
      ),
      h('section', { class: 'stage' }, stageBox(state)),
    ),
    statusbar(state, actions),
  );
}

// ---------------------------------------------------------------------------
// B · 分步
// ---------------------------------------------------------------------------

function skeletonB(state, actions, picker) {
  const step = state.step ?? 1;
  const steps = [
    { n: 1, label: '准备', sub: '素材与对齐' },
    { n: 2, label: '布局', sub: '组件与校验' },
    { n: 3, label: '出片', sub: '预览与渲染' },
  ];

  let body;
  if (step === 1) {
    body = h(
      'div',
      { class: 'step-body two-col' },
      h(
        'div',
        { class: 'step-main' },
        card('素材', picker(), { note: '两个槽位分别对应源视频与运动记录，选完即写回工程（原型仅内存）。' }),
        projectOverview(state),
      ),
      h(
        'div',
        { class: 'step-side' },
        offsetBlock(state, actions),
        card('下一步', h(
          'div',
          { class: 'row' },
          h('button', { class: 'btn primary', type: 'button', text: '去布局 →', onclick: () => actions.setStep(2) }),
          h('p', { class: 'hint', text: '素材与偏移都不阻塞布局，可以随时回来改。' }),
        )),
      ),
    );
  } else if (step === 2) {
    body = h(
      'div',
      { class: 'step-body layout-col' },
      h('section', { class: 'stage' }, stageBox(state)),
      h(
        'aside',
        { class: 'step-side narrow' },
        card('组件', componentList(state, actions)),
        card('联合校验', validationBlock(state)),
        card('返回', h('button', { class: 'btn mini', type: 'button', text: '← 回准备', onclick: () => actions.setStep(1) })),
      ),
    );
  } else {
    body = h(
      'div',
      { class: 'step-body two-col' },
      h('div', { class: 'step-main' }, previewBlock(state, actions)),
      h('div', { class: 'step-side' }, renderBlock(state, actions)),
    );
  }

  return h(
    'div',
    { class: 'sk sk-b' },
    h(
      'header',
      { class: 'topbar' },
      h('div', { class: 'title-block' }, h('h1', { text: '马拉松 HUD 编辑器' }), h('p', { class: 'hint', text: '方案 B · 三步一页，每页只留这一步的东西' })),
      h(
        'nav',
        { class: 'stepper' },
        ...steps.map((item) => h(
          'button',
          {
            class: `step${step === item.n ? ' on' : ''}${step > item.n ? ' done' : ''}`,
            type: 'button',
            onclick: () => actions.setStep(item.n),
          },
          h('span', { class: 'step-n', text: String(item.n) }),
          h('span', { class: 'step-label' }, h('strong', { text: item.label }), h('em', { text: item.sub })),
        )),
      ),
      h('div', { class: 'topbar-right' }, presetChips(state, actions), saveButton(actions, { compact: true })),
    ),
    h('main', { class: 'step-wrap' }, body),
    h(
      'footer',
      { class: 'statusbar' },
      h('div', { class: 'status-group' }, h('span', {
        class: `pill ${state.task.render.state}`,
        text: state.task.render.state === 'running'
          ? `后台渲染 ${Math.round(state.task.render.pct)}%`
          : '渲染：空闲',
      }), h('span', { class: 'status-note', text: step === 3 ? '任务状态在主区里展开' : '离开出片页后，任务只剩这条常驻状态' })),
      h('div', { class: 'status-group' }, h('span', { class: `status-note ${state.source === 'sample' ? 'warn' : ''}`, text: state.source === 'sample' ? '示例数据' : '真实数据' }), h('span', { class: 'status-note', text: `骨架 ${SKELETON_LABEL[state.skeleton]} · 选择器 ${PICKER_LABEL[state.picker]}` })),
    ),
  );
}

// ---------------------------------------------------------------------------
// C · 工作台
// ---------------------------------------------------------------------------

function rail(state, actions) {
  const ready = assetsReady(state);
  const items = [
    { key: 'assets', label: '素材', sub: '视频与运动记录' },
    {
      key: 'calibrate',
      label: '校准',
      sub: ready ? '视觉对齐 · 独立页' : '待选齐素材',
      disabled: !ready,
      hint: ready ? null : '先选定源视频与运动记录',
    },
    { key: 'layout', label: '布局', sub: '组件与校验' },
    { key: 'render', label: '出片', sub: '编码与淡入淡出' },
    { key: 'preview', label: '预览', sub: '抽帧与活动流' },
  ];
  return h(
    'nav',
    { class: 'rail' },
    h('p', { class: 'rail-title', text: '工程' }),
    h('p', { class: 'rail-project mono', text: state.projectPath }),
    h(
      'ul',
      { class: 'rail-list' },
      ...items.map((item) => h(
        'li',
        {},
        h(
          'button',
          {
            class: `rail-item${state.inspector === item.key ? ' on' : ''}${item.disabled ? ' disabled' : ''}`,
            type: 'button',
            disabled: item.disabled === true,
            title: item.hint ?? item.sub,
            onclick: () => !item.disabled && actions.setInspector(item.key),
          },
          h('span', { class: 'rail-label', text: item.label }),
          h('span', { class: 'rail-sub', text: item.sub }),
        ),
      )),
    ),
    h('p', { class: 'rail-title', text: '组件' }),
    h(
      'ul',
      { class: 'rail-components' },
      ...(state.project?.layout?.components ?? []).map((component) => h(
        'li',
        {},
        h(
          'button',
          {
            class: `rail-comp${state.selectedComponentId === component.id ? ' on' : ''}`,
            type: 'button',
            onclick: () => actions.selectComponent(component.id),
          },
          h('span', { class: 'dot', dataset: { visible: String(component.visible !== false) } }),
          h('span', { text: componentNames[component.id] ?? component.id }),
        ),
      )),
    ),
  );
}

function inspector(state, actions, picker) {
  if (state.selectedComponentId !== null) {
    const component = (state.project?.layout?.components ?? []).find((item) => item.id === state.selectedComponentId);
    if (component) {
      return card(
        `${componentNames[component.id] ?? component.id} · 位置与尺寸`,
        h(
          'div',
          { class: 'inspector-body' },
          kv('锚点', component.anchor, { mono: true }),
          kv('列 / 行', `${component.col} / ${component.row}`, { mono: true }),
          kv('跨格', `${component.colSpan} × ${component.rowSpan}`, { mono: true }),
          kv('层序', String(component.zIndex), { mono: true }),
          h('div', { class: 'row' }, h('button', {
            class: 'btn mini',
            type: 'button',
            text: component.visible === false ? '显示该组件' : '隐藏该组件',
            onclick: () => actions.toggleComponent(component.id),
          })),
          h('p', { class: 'card-note', text: '检查器跟着「选中的对象」走：选中组件时是几何，选中素材时是槽位。' }),
        ),
      );
    }
  }

  if (state.inspector === 'assets') {
    const ready = assetsReady(state);
    const missing = [
      state.project?.sourceVideo?.path ? null : '源视频',
      state.project?.tcx?.path ? null : '运动记录',
    ].filter(Boolean);
    return card('素材', fragment(
      picker(),
      h(
        'div',
        { class: `next-step${ready ? ' ready' : ''}` },
        h(
          'div',
          { class: 'next-step-text' },
          h('strong', { text: ready ? '下一步：视觉对齐校准' : '还差一步' }),
          h('span', {
            text: ready
              ? '按画面里的公里牌反算偏移，比容器创建时刻可信。'
              : `先选定${missing.join('与')}，校准才有依据。`,
          }),
        ),
        h('button', {
          class: 'btn mini primary',
          type: 'button',
          disabled: !ready,
          text: ready ? '去校准 ↗' : '待选齐素材',
          onclick: () => actions.setInspector('calibrate'),
        }),
      ),
    ), { note: '工作台里素材进检查器，选中槽位才展开浏览；舞台保持全宽。' });
  }
  if (state.inspector === 'calibrate') {
    return card(
      '视觉对齐校准',
      h(
        'div',
        { class: 'inspector-body' },
        kv('当前对齐偏移', `${state.project?.alignmentOffsetMs ?? 0} ms`, { mono: true }),
        kv('建议偏移量', '−11500 ms', { mono: true }),
        kv('依据', '容器创建时刻 vs 首点时刻'),
        h('p', {
          class: 'card-note',
          text: '校准在独立页里做：画面中点出公里牌 → 反算偏移 → 写回工程；这里只显示当前值与入口。',
        }),
        h('a', {
          class: 'btn primary',
          href: '/docs/prototypes/timeline-calibration.html',
          text: '打开交互式时间轴校准 ↗',
        }),
        h('p', { class: 'card-note', text: '两个页面共用同一份 project.json，保存即真源 —— 不靠内存传值。' }),
      ),
    );
  }
  if (state.inspector === 'layout') {
    return fragment(card('组件', componentList(state, actions)), card('联合校验', validationBlock(state)));
  }
  if (state.inspector === 'render') {
    return fragment(renderBlock(state, actions), offsetBlock(state, actions));
  }
  return previewBlock(state, actions, { compact: true });
}

function skeletonC(state, actions, picker) {
  return h(
    'div',
    { class: 'sk sk-c' },
    h(
      'header',
      { class: 'topbar thin' },
      h('div', { class: 'title-block' }, h('h1', { text: '马拉松 HUD' }), h('p', { class: 'hint', text: '方案 C · 左导航 + 中舞台 + 右检查器；校准排在素材之后' })),
      h('div', { class: 'preset-bar' }, presetChips(state, actions)),
      h('div', { class: 'topbar-right' }, saveButton(actions, { compact: true })),
    ),
    h(
      'div',
      { class: 'wb' },
      rail(state, actions),
      h('section', { class: 'stage wb-stage' }, stageBox(state, { timeline: state.inspector === 'calibrate' })),
      h('aside', { class: 'inspector' }, inspector(state, actions, picker)),
    ),
    statusbar(state, actions),
  );
}

const SKELETONS = { a: skeletonA, b: skeletonB, c: skeletonC };

export function renderSkeleton(id, state, actions, picker) {
  return (SKELETONS[id] ?? skeletonA)(state, actions, picker);
}

export { SKELETON_LABEL, PICKER_LABEL };
