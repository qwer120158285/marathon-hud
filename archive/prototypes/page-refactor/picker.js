/**
 * 素材选择器的三个候选形态。
 *
 * 三者共用同一份数据与同一套写回动作，差别只在「怎么找到那个文件」：
 *   a 双槽位 + 类型过滤 + 面包屑
 *   b 双槽位 + 左侧目录树
 *   c 单列表 + 筛选与分组
 */

import { h, fragment } from './dom.js';
import { kindOf, formatDuration, formatKm } from './data.js';

const SLOTS = {
  video: {
    title: '源视频',
    glyph: '▶',
    empty: '尚未选择源视频',
    accept: '视频（mp4 / mov / mkv / webm）',
  },
  tcx: {
    title: '运动记录（TCX）',
    glyph: '⤴',
    empty: '尚未选择运动记录',
    accept: '运动记录（tcx）',
  },
};

const NOTES = {
  a: '取舍：两个槽位对应两个不同对象，浏览层只列该类型 —— 不会再出现「点在 TCX 上却在选视频」的歧义。代价是多一层展开。',
  b: '取舍：目录树适合深层目录与反复跳转；素材只有两三层时，树占地方且要维护展开状态。',
  c: '取舍：改动最小，一个列表加筛选；但「仍在一个列表里找文件」，混装问题只被缓解、没被消除。',
};

function currentPath(state, slot) {
  return slot === 'video'
    ? state.project?.sourceVideo?.path ?? null
    : state.project?.tcx?.path ?? null;
}

function specLines(state, slot) {
  if (slot === 'video') {
    const probed = state.project?.sourceVideo?.probed;
    if (!probed) return [];
    const bits = [`${probed.width}×${probed.height}`];
    if (probed.rotation) bits.push(`旋转 ${probed.rotation}°`);
    bits.push(formatDuration(probed.durationSec));
    return bits;
  }
  const tcx = state.project?.tcx;
  if (!tcx) return [];
  const bits = [];
  if (Number.isFinite(tcx.distanceMeters)) bits.push(formatKm(tcx.distanceMeters));
  if (Number.isFinite(tcx.trackpoints)) bits.push(`${tcx.trackpoints} 个采样点`);
  if (Number.isFinite(tcx.laps)) bits.push(`${tcx.laps} 圈`);
  return bits;
}

function slotCard(slot, state, actions, { compact = false } = {}) {
  const meta = SLOTS[slot];
  const path = currentPath(state, slot);
  const specs = specLines(state, slot);
  const active = state.browse?.slot === slot;
  const sub = specs.length > 0
    ? specs.join(' · ')
    : path
      ? (slot === 'video' ? '规格待探测' : '距离与采样点待解析')
      : meta.empty;

  return h(
    'article',
    { class: `slot${path ? ' filled' : ' empty'}${active ? ' active' : ''}`, dataset: { slot } },
    h(
      'div',
      { class: 'slot-head' },
      h('span', { class: 'slot-glyph', text: meta.glyph }),
      h(
        'div',
        { class: 'slot-title' },
        h('h4', { text: meta.title }),
        h('p', { class: 'slot-sub', text: sub }),
      ),
      h('span', { class: `slot-state ${path ? 'ok' : 'idle'}`, text: path ? '已就绪' : '待选择' }),
    ),
    h('p', { class: 'slot-path mono', text: path ?? '—' }),
    compact
      ? null
      : h(
        'div',
        { class: 'slot-actions' },
        h('button', {
          class: 'btn mini primary',
          type: 'button',
          text: path ? '更换…' : '选择…',
          onclick: () => actions.openBrowse(slot),
        }),
        h('button', {
          class: 'btn mini',
          type: 'button',
          text: '查看规格',
          onclick: () => actions.toast(`${meta.title}的完整探测规格会在检查器里展开（原型未实现）`),
        }),
      ),
  );
}

function crumbs(state, actions) {
  const dir = state.browse?.dir ?? '';
  const parts = dir === '' ? [] : dir.split('/');
  const nodes = [h('button', {
    class: 'crumb',
    type: 'button',
    text: state.roots[0] ? shortRoot(state.roots[0]) : '素材根',
    onclick: () => actions.navigate(''),
  })];
  let acc = '';
  for (const part of parts) {
    acc = acc === '' ? part : `${acc}/${part}`;
    const target = acc;
    nodes.push(h('span', { class: 'crumb-sep', text: '/' }));
    nodes.push(h('button', { class: 'crumb', type: 'button', text: part, onclick: () => actions.navigate(target) }));
  }
  return h('nav', { class: 'crumbs' }, ...nodes);
}

function shortRoot(root) {
  const parts = String(root).split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : String(root);
}

function slotKind(slot) {
  return slot === 'video' ? 'video' : 'tcx';
}

function visibleRows(state, slot) {
  const entries = state.browse?.entries ?? [];
  const kind = slotKind(slot);
  return entries.filter((entry) => entry.type === 'dir' || kindOf(entry) === kind);
}

function hiddenCount(state, slot) {
  const entries = state.browse?.entries ?? [];
  const kind = slotKind(slot);
  return entries.filter((entry) => entry.type === 'file' && kindOf(entry) !== kind).length;
}

function dirRow(entry, actions) {
  return h(
    'li',
    {},
    h(
      'button',
      { class: 'row dir', type: 'button', onclick: () => actions.navigate(entry.path) },
      h('span', { class: 'row-glyph', text: '▸' }),
      h('span', { class: 'row-name', text: entry.name }),
      h('span', { class: 'row-meta', text: '目录' }),
    ),
  );
}

function fileRow(entry, state, actions) {
  const kind = kindOf(entry);
  const isCurrent = (kind === 'video' ? currentPath(state, 'video') : currentPath(state, 'tcx')) === entry.path;
  const usable = kind !== null;
  return h(
    'li',
    {},
    h(
      'button',
      {
        class: `row file kind-${kind ?? 'other'}${isCurrent ? ' current' : ''}${usable ? '' : ' disabled'}`,
        type: 'button',
        disabled: !usable,
        onclick: () => usable && actions.choose(entry),
      },
      h('span', { class: 'row-glyph', text: kind === 'video' ? '▶' : kind === 'tcx' ? '⤴' : '·' }),
      h('span', { class: 'row-name', text: entry.name }),
      h('span', { class: `row-tag${usable ? '' : ' muted'}`, text: isCurrent ? '当前' : usable ? (kind === 'video' ? '视频' : 'TCX') : '不可选' }),
    ),
  );
}

function browseList(state, actions, slot) {
  const rows = visibleRows(state, slot);
  if (state.browse?.loading) return h('p', { class: 'browse-empty', text: '读取目录…' });
  if (state.browse?.errors?.length > 0) return h('p', { class: 'browse-empty bad', text: state.browse.errors.join('；') });
  if (rows.length === 0) {
    return h('p', {
      class: 'browse-empty',
      text: `这个目录里没有可用的${slot === 'video' ? '视频' : ' TCX 文件'}`,
    });
  }
  return h(
    'ul',
    { class: 'browse-list' },
    ...rows.map((entry) => (entry.type === 'dir' ? dirRow(entry, actions) : fileRow(entry, state, actions))),
  );
}

function browsePanel(state, actions, slot) {
  const hidden = hiddenCount(state, slot);
  return h(
    'section',
    { class: 'browse' },
    h(
      'header',
      { class: 'browse-head' },
      crumbs(state, actions),
      h('button', { class: 'btn ghost mini', type: 'button', text: '关闭', onclick: () => actions.closeBrowse() }),
    ),
    h('p', {
      class: 'browse-note',
      text: `仅列出${SLOTS[slot].accept}与目录${hidden > 0 ? `；本目录另有 ${hidden} 个其他文件已隐藏` : ''}。`,
    }),
    browseList(state, actions, slot),
  );
}

// ---------------------------------------------------------------------------
// a：双槽位 + 类型过滤 + 面包屑
// ---------------------------------------------------------------------------

function variantA(state, actions) {
  const browseSlot = state.browse?.slot ?? null;
  return h(
    'div',
    { class: 'picker picker-a' },
    h('p', { class: 'variant-note', text: NOTES.a }),
    ...Object.keys(SLOTS).map((slot) => fragment(
      slotCard(slot, state, actions),
      browseSlot === slot ? browsePanel(state, actions, slot) : null,
    )),
  );
}

// ---------------------------------------------------------------------------
// b：双槽位 + 左侧目录树
// ---------------------------------------------------------------------------

function treeNode(entry, state, actions, depth) {
  const open = state.treeOpen?.[entry.path] === true;
  const children = state.treeCache?.[entry.path];
  return h(
    'li',
    { class: 'tree-node' },
    h(
      'button',
      {
        class: `tree-row${open ? ' open' : ''}`,
        type: 'button',
        style: `padding-left:${8 + depth * 14}px`,
        onclick: () => actions.expandTree(entry.path),
      },
      h('span', { class: 'tree-caret', text: open ? '▾' : '▸' }),
      h('span', { class: 'tree-name', text: entry.name }),
    ),
    open && children
      ? h(
        'ul',
        { class: 'tree-children' },
        ...children.filter((child) => child.type === 'dir')
          .map((child) => treeNode(child, state, actions, depth + 1)),
        ...children.filter((child) => child.type === 'file' && kindOf(child) !== null)
          .map((child) => h(
            'li',
            {},
            h(
              'button',
              {
                class: 'tree-row file',
                type: 'button',
                style: `padding-left:${8 + (depth + 1) * 14}px`,
                onclick: () => actions.choose(child),
              },
              h('span', { class: 'tree-caret', text: '·' }),
              h('span', { class: 'tree-name', text: child.name }),
            ),
          )),
        children.filter((child) => child.type === 'dir').length === 0
          && children.filter((child) => child.type === 'file' && kindOf(child) !== null).length === 0
          ? h('li', { class: 'tree-empty', text: '（此目录没有可用素材）' })
          : null,
      )
      : null,
  );
}

function variantB(state, actions) {
  const browseSlot = state.browse?.slot ?? null;
  const rootEntries = (state.treeCache?.[''] ?? []).filter((entry) => entry.type === 'dir');
  return h(
    'div',
    { class: 'picker picker-b' },
    h('p', { class: 'variant-note', text: NOTES.b }),
    ...Object.keys(SLOTS).map((slot) => slotCard(slot, state, actions)),
    browseSlot
      ? h(
        'section',
        { class: 'browse split' },
        h(
          'header',
          { class: 'browse-head' },
          h('span', { class: 'browse-title', text: `为「${SLOTS[browseSlot].title}」选择文件` }),
          h('button', { class: 'btn ghost mini', type: 'button', text: '关闭', onclick: () => actions.closeBrowse() }),
        ),
        h(
          'div',
          { class: 'browse-body' },
          h(
            'aside',
            { class: 'tree' },
            h(
              'ul',
              { class: 'tree-root' },
              ...rootEntries.map((entry) => treeNode(entry, state, actions, 0)),
              rootEntries.length === 0 ? h('li', { class: 'tree-empty', text: '没有子目录' }) : null,
            ),
          ),
          h(
            'div',
            { class: 'browse-main' },
            crumbs(state, actions),
            h('p', {
              class: 'browse-note',
              text: hiddenCount(state, browseSlot) > 0
                ? `已隐藏本目录中 ${hiddenCount(state, browseSlot)} 个非${browseSlot === 'video' ? '视频' : ' TCX'}文件`
                : '本目录没有需要隐藏的其他文件',
            }),
            browseList(state, actions, browseSlot),
          ),
        ),
      )
      : null,
  );
}

// ---------------------------------------------------------------------------
// c：单列表 + 筛选与分组
// ---------------------------------------------------------------------------

function variantC(state, actions) {
  const filter = state.filter ?? 'all';
  const entries = state.rootEntries ?? [];
  const groups = [
    { key: 'video', label: '源视频', items: entries.filter((entry) => kindOf(entry) === 'video') },
    { key: 'tcx', label: '运动记录（TCX）', items: entries.filter((entry) => kindOf(entry) === 'tcx') },
    { key: 'other', label: '其他文件', items: entries.filter((entry) => entry.type === 'file' && kindOf(entry) === null) },
  ];
  const dirs = entries.filter((entry) => entry.type === 'dir');

  return h(
    'div',
    { class: 'picker picker-c' },
    h('p', { class: 'variant-note', text: NOTES.c }),
    h('div', { class: 'slot-row' }, ...Object.keys(SLOTS).map((slot) => slotCard(slot, state, actions, { compact: true }))),
    h(
      'div',
      { class: 'filter-bar' },
      h(
        'div',
        { class: 'filter-seg' },
        ...[['all', '全部'], ['video', '视频'], ['tcx', 'TCX']].map(([key, label]) => h(
          'button',
          {
            class: `seg-btn${filter === key ? ' on' : ''}`,
            type: 'button',
            text: `${label}`,
            onclick: () => actions.setFilter(key),
          },
        )),
      ),
      h('span', { class: 'hint', text: `${entries.length} 项` }),
    ),
    h(
      'ul',
      { class: 'grouped' },
      dirs.length > 0
        ? fragment(
          h('li', { class: 'group-head', text: '目录' }),
          ...dirs.map((entry) => dirRow(entry, actions)),
        )
        : null,
      ...groups
        .filter((group) => (filter === 'all' ? true : group.key === filter))
        .filter((group) => group.items.length > 0)
        .map((group) => fragment(
          h('li', { class: 'group-head', text: `${group.label} · ${group.items.length}` }),
          ...group.items.map((entry) => fileRow(entry, state, actions)),
        )),
    ),
  );
}

const VARIANTS = { a: variantA, b: variantB, c: variantC };

export function renderPicker(variant, state, actions) {
  return (VARIANTS[variant] ?? variantA)(state, actions);
}

export { NOTES as PICKER_NOTES };
