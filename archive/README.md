# 归档

这里放**已完成使命、不再参与构建 / 测试 / 出片**的历史产物，只作参考。
活的代码在 `archive/` 之外：`cli/`、`shared/`、`data/`、`editor/`。不要在这里继续开发。

| 目录 | 是什么 | 被谁取代 |
| --- | --- | --- |
| `marathon-hud-demo/` | 迁移前的最小可运行 Demo（Node + canvas + FFmpeg） | `cli/` + `shared/` + `data/` |
| `prototypes/` | 页面结构与预览风格的评审原型 | 正式编辑器 `editor/` |

---

## marathon-hud-demo/

一个最小可运行的离线 HUD 合成 Demo：输入 CSV 运动数据 + `input.mp4`，输出带（透明的）HUD 的成片。
原始用法见同目录 `README.md`。

### 为什么保留

它是首版实现的事实依据，不是废弃代码：

- `src/render.js` 真机验证了**管道拓扑**（透明 RGBA → FFmpeg `overlay`）与**背压**（`write()` 返回 false
  等 `drain`，并用 `close` / `error` 同时监听避免提前退出时挂死）。这两点是 Q4 / Q5 的验证历史，
  也是 `cli/ffmpeg.mjs` 与 `cli/frame-loop.mjs` 的直系来源。
- `src/csv.js` 验证了「二分查找 + 线性插值」的取数方式，迁移到 `data/interpolate.mjs`（输入换成 TCX
  规范化采样点）。
- `src/hud.js` 是 4 类组件的绘制原型，其中的视觉基调（深色半透明圆角底板 + 浅色描边 + 白色主数值）
  被 `shared/theme.js` 沿用。

### 为什么已被取代

| 旧实现 | 新实现 | 差异 |
| --- | --- | --- |
| `src/render.js` | `cli/ffmpeg.mjs` + `cli/frame-loop.mjs` | 参数拼装、背压、提前退出处理拆开并有独立测试 |
| `src/csv.js` + `activity.csv` | `data/tcx.mjs` + `data/interpolate.mjs` | 输入换成真实 TCX，含去重、7 s 间隔插值、10 s 平滑、缺值可用性 |
| `src/hud.js` | `shared/hud.js` + `shared/layout.js` + `shared/presets.js` | 坐标不再硬编码，由格位布局与画布预设驱动；浏览器与 Node 共用同一份绘制 |

旧实现的 `activity.csv` 是演示假数据（不是真实 Garmin 记录），坐标与布局不可配置，
也没有联合预设校验、基准图、Schema 契约与编辑器。这些能力都在新实现里，并且有对应测试。

### 注意

- 这里没有 `node_modules`（未入库）。要跑旧 Demo 需自己 `npm install`，它不受仓库根
  `package.json` 管理。

---

## prototypes/

页面重构与预览风格的评审原型。**结论都已被正式实现吸收**，留着是为了还原「为什么这么改」的现场，
不是为了再打开它们干活。

### prototypes/page-refactor/ — 方案 C 的评审工具

七个文件（`index.html` / `app.js` / `data.js` / `dom.js` / `picker.js` / `skeletons.js` / `styles.css`），
零依赖原生 ESM，同时提供三套页面骨架与三个素材选择器，可交叉组合：

| 维度 | 取值 |
| --- | --- |
| `skeleton` | `a` 收纳（单页折叠）/ `b` 分步（三步一页）/ `c` 工作台（左导航 + 中舞台 + 右检查器） |
| `picker` | `a` 双槽位 + 类型过滤 + 面包屑 / `b` 双槽位 + 目录树 / `c` 单列表 + 筛选分组 |

还有 `browse=video|tcx`、`inspector=assets|calibrate|layout|render|preview`、`step=1..3` 等深链。

```
http://127.0.0.1:8787/archive/prototypes/page-refactor/index.html?skeleton=c&picker=a
```

它读**真实数据**（`/api/project`、`/api/asset/browse`），所以「根目录 27 项里只有 5 个视频、3 个 TCX」
这种脏是真实脏；写操作只落内存，渲染与抽帧跑的是本地假进度条，不启动任何 CLI。

定稿结果：**骨架 C + 选择器 a**，见 `docs/adr/0015-editor-workbench-and-stages.md`。
页面内的「独立时间轴页」链接仍指向 `/docs/prototypes/timeline-calibration.html` ——
那个页面**没有被归档**，仍是生产入口。

### prototypes/preview-experience.html — 预览风格原型

单文件三风格（A 侧栏原生 / B 驾驶舱浮层 / C 明亮工作台）的整页交互 mock，
纯 canvas 生成假 HUD 帧，模拟状态机展示进度、播报、逐张出图与模态查看器。
是 ADR-0013 那批预览工作的风格评审产物，定稿结果已落进编辑器的「预览」阶段。

---

## 为什么 `/archive/` 在静态白名单里

`editor/serve.mjs` 的 `STATIC_PREFIXES` 放行 `/archive/`，是为了让上面这些原型还能通过本地服务打开
（直接 `file://` 打开会被 ES module 的跨源限制拦住）。放行范围只到这里，仓库根的 TCX 与视频仍然不可访问。

## 注意

- `marathon-hud-demo/` 之外的东西都是单文件或纯静态脚本，不需要安装任何依赖。
- 归档不等于删除：这些文件仍在 git 里，随时可以翻历史。但**行为变更不要落在这里**。
