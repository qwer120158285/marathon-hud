# 共享绘制模块与两端薄适配层接口约定

依据 ADR 0001「共享绘制逻辑，不共享运行环境」。本文件是接口契约，不是实现说明；
真正的画布创建与绘制实现分别落在 `editor/preview.js`（浏览器）与 `cli/adapter.mjs`（Node，后续 ticket）。

## 边界

- `shared/` 下的代码只依赖标准 JavaScript 与 Canvas 2D 上下文（`ctx`）；
  不引用 `window`、`document`、DOM API、`node:` 内置模块、`process`、`require`。
  该约束由 `tests/shared-boundary.test.mjs` 扫描源码强制。
- 共享模块不创建画布、不注册字体、不读文件、不拼路径；它只接收调用方传入的 `ctx` 与纯数据。
- 画布尺寸、设备像素比（DPR = 1）、颜色空间与透明背景由适配层固定，
  保证浏览器与 Node 的输入一致（ADR 0001 测试矩阵）。

## 适配层必须提供的两个能力

画布创建与字体注册只由适配层提供，签名两端一致：

| 能力 | 签名 | Node 侧（`@napi-rs/canvas`） | 浏览器侧 |
| --- | --- | --- | --- |
| 创建画布 | `createCanvas({ width, height }) → { canvas, ctx }` | `createCanvas(width, height)` | `document.createElement('canvas')`，显式设置 `width` / `height`，DPR = 1 |
| 注册字体 | `registerFonts(fonts) → Promise<void>` | `GlobalFonts.registerFromPath(path, family)` | `FontFace` 加载后 `document.fonts.add`，并等待 `document.fonts.ready` |

约束：

1. `createCanvas` 返回的 `ctx` 必须支持共享模块用到的 Canvas 2D 标准接口（`fillRect`、`fillText`、`stroke` 等）。
2. `registerFonts` 必须在第一帧绘制前 resolve；字体未就绪不得开始绘制（ADR 0001 技术边界 2）。
3. 字体文件、版本与 SHA-256 由 `project.json` 的 `fonts[]` 声明，两端使用同一份文件。

## 共享模块对外的接口

| 导出 | 位置 | 说明 |
| --- | --- | --- |
| `resolvePreset(id)` / `resolveCanvasPreset(canvas)` | `shared/presets.js` | 画布预设解析：画布尺寸、安全边距、格边长、网格规模、可放置格位范围 |
| `resolveComponentRect(component, preset)` | `shared/layout.js` | 格位 + 锚点 → 像素矩形；绘制模块只用它取几何 |
| `validateSchema(instance, schema)` | `shared/validate.js` | JSON Schema 子集校验，错误文本点名具体字段 |
| `resolveTheme(preset)` / `COLORS` | `shared/theme.js` | 颜色、字号（px @ 短边 1080）、圆角、内边距，按预设换算 |
| `prepareStatic(ctx, { preset, components, metrics, activity })` | `shared/hud.js` | 把静态内容（底板、标签、单位、完整路线、进度轨道与刻度）画到离屏画布，返回 `{ canvas, plan }` |
| `drawFrame(ctx, { preset, metrics, static })` | `shared/hud.js` | 每帧：清屏 → 一次 `drawImage` 合成静态层 → 只画会变的数值、路线高亮与进度填充 |
| `collectCriticalRegions(ctx, …)` | `shared/hud.js` | 关键区域（组件矩形外扩 8 px ∪ 文字框），供基准图比对 |

`prepareStatic` 与 `drawFrame` 都只接收 `ctx` 与纯数据：画布由适配层创建、字体由适配层注册，
共享模块不读文件、不拼路径、不判断运行环境。字体就绪前调用 `drawFrame` 会画出字体回退的帧，
所以两端适配层都必须先 `await registerFonts()`。

`metrics` 只描述当前时刻；`activity` 是整场活动的数据（GLOSSARY：ActivityData，由 `readTcx` 产生，
形状含 `samples` / `kmMarkers` / `totalDistanceM` / `startTimeUtc`），路线轨迹与总距离从这里取。
两者分开，避免把整条轨迹塞进每一帧的指标里。

## 唯一播放位置契约

`metrics` 是渲染一帧时**唯一的当前播放位置**，由数据层的帧号映射产生
（`frameTimeMs(frame, { fps, alignmentOffsetMs })` → `motionAt` → `metrics` 快照，含 `tMs` / `distanceM` /
`altitudeM` / `lat` / `lon` 等）。这条契约约束所有动态绘制：

1. 距离进度条的当前比例、海拔曲线的当前位置标记、路线的已完成段与方向箭头、
   时间 HUD 的墙钟与已用时间，**一律从这一份 `metrics` 派生**，不在组件内二次插值，
   也不各自读帧号或墙钟。帧号是唯一时钟（ADR 0006），`alignmentOffsetMs` 只在数据层应用一次。
2. `metrics.tMs` 是相对活动首点的运动时间；墙钟 = `activity.startTimeUtc + metrics.tMs` 按
   `project.timezone` 格式化，与渲染机器的当前时间无关。
3. 静态几何（`prepareStatic` 的规划期）可以用参考帧的 `metrics` 定排版，但逐帧的动态量必须由
   `drawFrame` 传入的**当前帧** `metrics` 现算——不得复用规划期快照（进度条曾因此出现
   「数字动、条不动」，见 A1）。

两个 HUD 组件若要共享"当前位置"，共享的是这份 `metrics` 快照，而不是各自保存的状态。

## 唯一计算顺序与核心 / 适配器职责（ADR-0007）

正式渲染与浏览器预览都必须经过同一个共享 HUD 核心 `core/hud-core.mjs`。该核心位于
`shared/` 之上（它可以 import `data/interpolate.mjs`），但依然只使用纯模块、由适配层注入
`createCanvas`，不碰 `node:*`、FFmpeg、HTTP 或文件 IO。

固定顺序只有一处定义：

```
帧号 → 时间轴映射（frameTimeMs / motionAt） → HUD 有效区间判断
     → 淡入淡出 alpha → HUD 合成（drawFrame）
```

### `createHudRenderer` 的职责

| 输入 | 说明 |
| --- | --- |
| `preset` / `components` | 画布预设与布局 |
| `motion` / `fps` / `alignmentOffsetMs` | 有时间轴时按帧号取运动指标 |
| `metrics` | 没有时间轴的浏览器预览用的静态层参考帧 |
| `activity` / `weatherSnapshot` / `timezone` | 静态覆盖数据 |
| `fade` | 淡入淡出参数（工程配置的 `fade`，两端开关 + 毫秒）；未传时按 `shared/fade.js` 的默认值，两端关闭、alpha 恒 1 |
| `createCanvas` | 适配层注入的画布工厂 |

核心在构造时预绘一次静态层，之后复用同一张输出画布，对外提供两个方法：

- `renderFrame(frame)`：按上面的固定顺序返回 `{ frame, timeMs, metrics, active, alpha, canvas }`；
  CLI 帧循环只用它，不再自己算时间轴或调用 `drawFrame`。
- `renderMetrics(metrics)`：只做「合成一帧 HUD」，不经过帧号映射；浏览器编辑器没有播放时间轴，
  用它把当前示意指标画出来。`renderFrame` 内部复用它，所以绘制规则与 alpha 合成只有一处实现。

alpha 规则：区间外输出全透明帧（`clearRect` 后不画）；`alpha === 1` 直接画到复用画布；
`0 < alpha < 1` 先画到内部分层画布，再用 `globalAlpha` 整体合成到输出画布——不把 `globalAlpha`
加在每次 draw 上，否则文字与底板会叠加两次 alpha。

### HUD 有效区间与淡入淡出的归属

**HUD 有效区间**判断与**淡入淡出** alpha 属于**时间驱动路径**：只有按帧号枚举、每一帧都对应一个
运动时刻的渲染链路（CLI 正式渲染、抽帧预览）才有「这一时刻是否落在区间内」可判断，所以规则只在
`core/hud-core.mjs` 的 `renderFrame` 里执行一次。

**区间边界的唯一定义**是 `shared/fade.js` 的 `isWithinHudInterval({ timeMs, interval })`：闭区间，
首末采样点本身算区间内，`interval === null`（无时间轴）视为始终有效。核心的 `active` 与
`fadeAlphaAt` 都调用它，任何一处都不得再自己写 `>= && <=`——否则「区间内」与「alpha 非 0」会出现
两套口径。

浏览器编辑预览不走这条路径：编辑器没有播放时间轴，它展示的是「当前示意指标」的**静态一帧**——
使用者在编辑器里确认的是布局与配色，而不是某个时刻的合成结果。因此 `renderMetrics` 只做合成，
**不判断 HUD 有效区间**、也不计算淡入淡出 alpha（`metrics` 模式下 `createHudRenderer` 的 `interval`
恒为 `null`）：若把区间规则塞进 `renderMetrics`，编辑器必须凭空造一个运动时刻才能出图，得出的
透明度与任何真实帧都无关，反而会让使用者以为区间配置有问题。

两条路径共用同一份 `drawFrame` 绘制与同一份 alpha 合成实现，因此区间与淡入淡出接入后不会出现
「编辑器看到的和成片不一样」的绘制差异；区别只在「画哪一刻」这一步。等编辑器有了播放时间轴
（spec #30 未纳入 v1），预览直接改用 `renderFrame`，规则无需第二遍实现。

### 适配器职责

- **CLI**：`cli/frame-loop.mjs` 枚举帧号、向核心取 RGBA、处理 sink 背压；`cli/render.mjs`
  构造核心，静态层由核心内部 `prepareStatic` 完成。
- **浏览器**：`editor/editor.js` 用同一个 `createHudRenderer` 的 `renderMetrics` 生成预览帧；
  `editor/preview.js` 仍只提供 `createCanvas` / `registerFonts`，不出现坐标或排版计算。
- 任何适配器都不得重新实现时间轴映射、区间判断、alpha 或绘制规则。

