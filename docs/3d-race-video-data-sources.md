# 3D Race Video：地理数据源准入决策记录（Phase 1）

> 状态：桌面调查结论 + 工程准入规则；**没有完成任何外部数据集下载、区域裁剪或精度实测**。
> 依据：issue #66 正文与三条用户确认评论（2026-12-16）、ADR-0025。

## 1. 试验区与基准

- 试验区：广州马拉松起点天河体育中心南广场周边约 1 km × 1 km。
- 首轮关注路段：天河路、体育东路、冼村路（另有体育西路与广场连接路作示意）。
- 起点依据：广州市体育局公开赛事信息确认起点位于天河体育中心；赛事公开路线资料进一步列出南广场及相邻路段。
- **未按官方路线坐标文件固化起点经纬度与路线控制点**。当前样例原点是示意值（WGS84 113.323, 23.133），不得作为赛事路线基准。

## 2. 准入规则（工程规则，非法律意见）

1. 第一版 Scene Package 可能开源或分享，优先 CC0、CC BY 4.0、Apache-2.0、CDLA-Permissive-2.0 等许可明确且允许再分发的来源；逐数据集/逐记录核验，不以平台整体开放推断具体资产许可。
2. 默认排除 ODbL 及许可/来源链不清的数据；不从受限在线地图瓦片反向提取道路或建筑。
3. 道路优先政府开放数据或 CC0/CC BY；没有合格数据时使用自建简化几何并标注依据与精度。
4. 建筑优先 CC BY 4.0/CC0；高度缺失可规则推断，但必须标记 `inferred`。暂不直接采用 Overture Buildings（官方归因页当前标为 ODbL）。
5. 地标/POI 优先自建；Overture Places 仅选取逐条来源明确且许可为 CDLA-Permissive 2.0、Apache-2.0 或 CC0 的记录。
6. Copernicus DEM GLO-30 可作地形候选，但不是 CC0；必须随包保留专用来源声明/免责声明快照，且 30 m DSM 不得当作道路级高程。
7. 每项入包资源记录 source、版本/获取时间、licenseId/licenseUrl、attribution、redistributionAllowed、modificationAllowed、offlineCachingAllowed、shareAlike、videoExportAllowed 与证据快照；构建器按白名单拒绝不合规资产，并校验 `licenseSnapshotPath` 指向的快照实体文件确实存在于包内。

构建器实现见 `modules/race-3d/package/license-policy.mjs`，manifest 字段约束见 `modules/race-3d/package/manifest-schema.mjs`。

## 3. 候选源调查

| 类型 | 候选源 | 已核实信息 | 结论 |
|---|---|---|---|
| 建筑轮廓/高度 | Microsoft Global ML Building Footprints | 官方 README 声明 CDLA Permissive 2.0；全球分区索引可下载；部分建筑带高度估计 | 进入下载实测；需核验广州 tile 覆盖、height/confidence 缺失比例、轮廓质量与版本快照 |
| 建筑轮廓/高度 | 3D-GloBFP | CC BY 4.0；轮廓 + 估算高度；数据年份约 2020 | 进入下载实测 |
| 建筑轮廓/属性 | CMAB（中国 3,667 城市建筑数据集） | 门户列出约 3,100 万栋建筑，含 footprint/height/structure/function/age；标注 CC BY 4.0 并要求署名 | 进入下载实测；需核验广州子集、字段定义、空间精度、更新日期与原始许可证文件 |
| 建筑轮廓 | East Asian Buildings（Zenodo 8174931） | CC BY 4.0；数据约 23.1 GB | 备选；需先研究分块/区域提取 |
| 地形 | Copernicus DEM GLO-30 | 全球可用、免费许可；分发需附指定来源声明，修改后需对应 modified notice | 进入获取/许可核验；记录产品实例、下载方式、许可文件与高程基准 |
| 道路 | OSM / Overture Transportation | OSM 为 ODbL；Overture Attribution 页将 Transportation 标为 ODbL | **不进入第一版宽松许可包**；仅作内部质量对照也须先评估数据隔离 |
| 道路/基础地理 | 天地图·广州 | 官方平台提供地图与数据 API（交通/水系/居民地要素），API 调用需开发授权 | 继续联系核验；可访问 ≠ 可离线缓存并公开再分发，禁止反向提取在线瓦片 |
| 道路/POI | 广州市公共数据开放平台 | 平台目录存在，可按部门浏览/下载或申请 | 待逐项检索目录与附件、记录下载权限与再分发条款 |
| 地标/POI | Overture Places | 按记录来源分别许可 | 保留 sources 字段，逐条过滤许可明确且允许再分发的记录 |

参考入口：

- Microsoft Global ML Building Footprints：https://github.com/microsoft/GlobalMLBuildingFootprints
- 3D-GloBFP：https://www.urbanfluidmechanics.org/data-portal/global-3d-building-footprints-with-heights-3d-globfp/
- CMAB：https://doi.org/10.17632/b4t2wxhn2y.5
- East Asian Buildings：https://zenodo.org/records/8174931
- Copernicus DEM：https://dataspace.copernicus.eu/explore-data/data-collections/copernicus-contributing-missions/collections-description/COP-DEM
- Overture 许可/归属：https://docs.overturemaps.org/attribution/
- 广州市体育局 2026 广马信息：https://tyj.gz.gov.cn/bmzc/xwbd/content/post_10989208.html
- 天地图·广州：https://guangdong.tianditu.gov.cn/guangzhou/
- 广州市公共数据开放平台：https://data.gz.gov.cn/

## 4. 缺失数据处理策略（已落实）

- 建筑高度缺失：使用 manifest `origin.defaultHeightMeters`，模型标记 `heightSource: "inferred"` 并写 `heightEvidence`，不冒充实测值。
- 高程缺失：局部 ENU 的 up 以原点椭球高为基准；无高程点时取原点高度使 up=0；垂直偏移只在渲染时应用。
- 道路无合格宽松许可源：使用自建简化中心线，在包内 `docs/self-authored-provenance.md` 标注依据与标称精度（未实测）。
- 地形：使用缓坡占位网格，明确标注非实测、非 Copernicus DEM。

## 5. 待实测轮次（不在本票实现范围）

1. 固化官方起点位置、试验区边界、路线抽样点、道路交叉口与地标核验点。
2. 下载 Microsoft 建筑广州分区、CMAB 广州子集、Copernicus GLO-30 试验区数据，保存原始文件、下载时间、版本、许可快照与 SHA-256。
3. 统计覆盖率、缺失、异常、位置误差、高度分布、下载/加工耗时与输出体积；抽样 ≥30 个建筑比对轮廓与高度。
4. 检索广州公共数据目录并核实天地图数据 API 的离线缓存/修改/再分发授权。
5. 通过许可与质量检查的数据才进入下一版 Scene Package，并做断网加载验证。

拟定工程目标（非数据源官方承诺）：试验区有效覆盖 ≥95%，关键道路连续性 100%，道路/建筑中位位置误差 ≤5 m，地标 ≤10 m，地形覆盖 ≥99%，入包资源许可可追溯率 100%。
