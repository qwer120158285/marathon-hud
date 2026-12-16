# 3D Race Video Phase 1 实施报告

> 关联：issue #66 · ADR-0025/0026/0027 · `docs/3d-race-video-implementation-plan.md`
> 日期：2026-12-17 · 浏览器：本机 Chrome headless + SwiftShader（软件 WebGL）

## 1. 本轮交付

- 坐标契约 `modules/race-3d/geo/coordinate.mjs`：WGS84 ↔ ECEF ↔ 局部 ENU（+e 东 / +n 北 / +u 天，米），测地距离与初始方位，高程默认值与垂直偏移。
- 规范化模型 `modules/race-3d/geo/model.mjs` 与适配器 `modules/race-3d/geo/adapter.mjs`：冻结的纯数据对象，GeoJSON → ENU 模型；缺失高度标 `inferred`，不引用 Three.js。
- Scene Package `modules/race-3d/package/`：manifest JSON Schema（v1.0）、schema 校验、资源字节/SHA-256 校验、素材准入白名单（拒 ODbL、许可不明、不可再分发/修改/导出视频；Copernicus DEM 需声明快照）。
- 场景页 `modules/race-3d/scene/package-scene.html`：同源本地加载、浏览器端逐资源哈希复核、道路带几何、建筑挤出体块、地形网格、地标占位模型、分块、视锥裁剪、`full`/`simple` LOD 与 `dispose()` 资源释放。
- 样例包 `data/scene-packages/guangzhou-start/`（含 4 个示意路线控制点），构建器 `scripts/race-3d-scene-build.mjs`，基准脚本 `scripts/race-3d-scene-benchmark.mjs`。
- 数据源决策记录 `docs/3d-race-video-data-sources.md`。
- 新增 4 个测试文件、18 个用例（坐标 5、模型/适配器 5、场景包 5、场景集成 3）。

## 2. 验收标准对照

| # | 验收标准 | 状态 | 证据 |
|---|---|---|---|
| 1 | 版本化 manifest；schema/哈希/授权校验可自动执行 | ✅ | `tests/race-3d-scene-package.test.mjs`；`npm run race3d:scene:verify` |
| 2 | 断网加载；正式渲染不触发在线地图/地理 API | ✅ | 集成测试监听请求，非 127.0.0.1 请求数为 0；浏览器端 SHA-256 复核 |
| 3 | 坐标契约有自动化测试；距离/方向/往返误差达标 | ✅ | 往返水平与高度误差 < 1 mm；赤道 1° 经度距离误差 < 1 m；正交方向 < 0.01° |
| 4 | 领域模型引擎无关，不引用 Three.js | ✅ | 模型/适配器源码断言无 `three` 导入与 `THREE.` 引用；输出为冻结普通对象 |
| 5 | 广州样例含道路、建筑、起点与地标 | ✅ | 5 道路 / 21 建筑体块 / 4 地标（含起点）/ 4 示意路线控制点；场景预览图 `docs/images/phase1-guangzhou-scene.png`（人工核验用，非基准图） |
| 6 | 外部数据源可追溯；不合规素材被拒 | ⚠️ 部分 | 准入规则与校验已实现并有测试；**本样例全部为自建示意几何，尚无外部数据源入包** |
| 7 | 构建参数、输入与工具版本可追溯，重复构建可解释 | ✅ | manifest `build.parameters` / `inputVersions` / `builder`；固定 `generatedAt` 时构建结果一致 |
| 8 | 输出资源规模与性能基线 | ✅ | 见 §4 |

## 3. 样例包与构建可追溯性

```bash
npm run race3d:scene:build
npm run race3d:scene:verify
```

- `packageId`: `guangzhou-marathon-start`，`version` `1.0.0`，`schemaVersion` `1.0`
- 原点：WGS84 (113.323, 23.133, h=0)，ENU 米制，`WGS84_ELLIPSOID` 垂直基准，垂直偏移 0 m，默认建筑高度 24 m
- 范围：约 1 km × 1 km（东/北各 ±500 m 示意布局）；地形网格 21×21，间距 50 m
- 构建器版本来自 `package.json`（0.1.0），`builder.commit` 取自构建时 git HEAD；连续两次构建的 manifest 字节完全一致
- 构建耗时：35.4 ms；资源 5 个，合计 29,947 B

| 资源 | 字节 | SHA-256（前 12 位） |
|---|---|---|
| `data/roads.geojson` | 见包内 manifest | 见包内 manifest |
| `data/buildings.geojson` | 见包内 manifest | 见包内 manifest |
| `data/landmarks.geojson`（含 4 个路线控制点） | 见包内 manifest | 见包内 manifest |
| `data/terrain.json` | 见包内 manifest | 见包内 manifest |
| `docs/self-authored-provenance.md` | 见包内 manifest | 见包内 manifest |

逐资源字节数与 SHA-256 以 `data/scene-packages/guangzhou-start/manifest.json` 为准（构建脚本输出亦包含完整列表）；本表不复制哈希，避免文档与包内容出现两份真相。

所有资源均为 `SELF-AUTHORED` 许可，允许再分发/修改/视频导出；依据与标称精度（±50 m，未实测）写在包内 `docs/self-authored-provenance.md`。官方起点坐标、道路中心线和建筑高度**尚待实测校准**。

## 4. 规模与性能基线

场景规模：28 个分块（相机初始视角可见 15 个），当前视锥内 22 个网格对象、1,464 个三角形；道路 5、建筑 21、地标 4、路线控制点 4、地形采样点 441。

| 分辨率 | 帧数 | 平均帧耗时 | P50 | P95 | 峰值 RSS | 重复帧差异 |
|---|---|---|---|---|---|---|
| 1280×720 | 20 | 174.5 ms | 168.0 ms | 214.8 ms | 121 MB | 0 / 3,686,400 字节 |
| 1920×1080 | 20 | 385.9 ms | 371.5 ms | 445.4 ms | 196 MB | 0 / 8,294,400 字节 |

测量环境：本机 Chromium headless + SwiftShader 软件 WebGL，非硬件加速；因此**不代表目标机器上的实时帧率**。1080p 30 秒样片所需时长按该基线约 11 分钟（软件路径），硬件 WebGL 复测属于 issue #66 的并行验证项，不在本票范围内。

复现：

```bash
npm run race3d:scene:benchmark -- --width 1280 --height 720 --frames 20 \
  --screenshot docs/images/phase1-guangzhou-scene.png
npm run race3d:scene:benchmark -- --width 1920 --height 1080 --frames 20
```

## 5. 测试

新增用例：坐标 5、模型/适配器 5、Scene Package 5、场景集成 3（其中 1 个用真实样例包做地面/道路朝向的像素回归）。TDD 四个接缝均在写测试前确认到纯函数/公共接口层；测试不读取内部实现细节。

全量回归（本机 `node --test --test-concurrency=2`，739 用例）：730 通过，9 失败。9 个失败全部来自 WorkBuddy 沙箱的 `safe-delete` 单轮删除阈值（`SAFE_DELETE_BULK_CONFIRM_REQUIRED`，日志中出现 75 次），命中 `tests/ftp-autodelete-browser.test.mjs`、`tests/render-cancel.test.mjs`、`tests/service-reconcile.test.mjs` 等既有用例的临时产物清理；与本票改动无关（未触碰 FTP/取消/对账代码）。同一用例 `tests/asset-probe.test.mjs` 单独运行 8/8 通过。换一个未达到删除阈值的会话重跑全量即可确认。

Phase 0 既有 HUD-only 与 3D 管线测试未修改行为，仅扩展了 Chromium 适配器的可选参数（默认值保持原场景）。

## 6. 明确未做 / 后续

- 外部数据集（Microsoft 建筑、CMAB、Copernicus DEM、广州开放数据、Overture Places）尚未下载、裁剪、精度抽样或入包；见 `docs/3d-race-video-data-sources.md` §5。
- 官方赛事路线坐标文件尚未固化；样例道路、地标与 4 个路线控制点为示意布局，尚未做人工抽样核验位置与朝向。
- **ADR 冲突显式提示**：`package-scene.html` 的 `placeCamera()` 仍保留 Phase 0 的帧号驱动验证镜头，与 ADR-0027 决策 1/2「镜头编排独立于路线与地理场景」存在边界冲突。它不是 CameraTimeline/CameraShot，也不提供编排能力；仅用于指定帧可区分的场景包加载验证，Phase 2 应由时间轴求值器替换。本票未引入镜头编排功能。
- 未制作 30 秒成片与硬件 WebGL 复测；未补跑素材齐备环境的 HUD-only `accept:video`；未做 PGID 信号与真实子进程崩溃的进程边界验证（均为 issue #66 并行验证项）。
- 未实现 Camera Timeline、自动镜头编排、Web 编辑器、个人 TCX 回放与 HUD 合成（本票非目标）。
- `setLod()` 已实现并暴露，但当前基准脚本未切换 LOD 做对照测量；分块/裁剪边界以 120 m 网格为起点，后续按实测调整。
