---
status: accepted
---

# 统一运动快照与唯一播放位置

所有动态 HUD 元素必须来自同一帧、同一份运动指标快照。帧号是唯一播放位置：第 n 帧的运动时刻为 `t = n / fps + alignmentOffsetMs`，与实际渲染耗时、机器时钟无关。此前距离数字会随跑步变化、距离进度条却不动，根因是各组件各自缓存规划期比例；本 ADR 把「帧 → 快照」确立为显式契约，后续坡度、分段配速、心率区间等功能不再重新设计同步机制。

## 契约

```
帧号 n ──frameTimeMs──▶ tMs ──motionAt──▶ metrics 快照 ──▶ 所有动态 HUD 元素
```

- `frameTimeMs(frame, { fps, alignmentOffsetMs }) = n × 1000 / fps + alignmentOffsetMs`，纯函数。
- `motionAtFrame` 产出 `{ frame, timeMs, metrics }`；`metrics` 至少含 `tMs`、`distanceM`、`paceSecPerKm`、`heartRateBpm`、`cadenceSpm`、`altitudeM`、`powerWatts`、`lat`、`lon`。
- `tMs` 是快照相对活动首点的毫秒偏移；相对时间只在这一层插值，组件不得改写。
- 同一帧内，所有动态元素读取**同一个** `metrics` 对象，不允许各组件自行按帧号二次插值或各自计算进度。

## 派生规则

| 动态元素 | 取值来源 |
| --- | --- |
| 距离数字 | 快照 `distanceM` |
| 距离进度条 | 每帧用 `distanceM / activity.totalDistanceM` 现算比例；静态规划期比例只用于排版，不用于动态填充 |
| 海拔当前位置 | 与距离条同一 `distanceM`，在按累计距离定位的海拔折线上插值 |
| 路线已完成段 | 快照 `distanceM` 与经纬度序列 |
| 双时间 | 同一快照的 `tMs`（见下） |

静态层与动态层分离不改变这条契约：静态层只预绘不随时间变化的文字与路线基底，动态层每帧从当前快照取值。

## 时间派生

- 已用时间 = `tMs`，格式化为 `HH:MM:SS`，截断到秒。
- 墙钟严格按 `T_墙钟 = 转时区(T_起始UTC + t_相对)`：先把 `tMs` 加到活动起始 UTC 时刻上，再把结果转换到工程 `timezone` 格式化为 `HH:MM:SS`。
- **禁止**先把起始时间转成本地时间再相加（跨午夜、跨时区、夏令时切换会出错），**禁止**使用渲染机器的当前时间参与任何运动时间计算。
- 起始时间或 `tMs` 缺失、非有限、为负时，整块时间不画（ADR 0004 的数据可用性门控），不画占位值。

## 组件归属

本契约同时记录两项组件基线扩展（ADR 0004 的四类产品分类不变）：

- 「进度」组件新增子组件 `elevationProfile`（海拔剖面）：按累计距离定位的折线 + 当前位置标记，默认关闭；开启后需要更高 `rowSpan`，沿用「面板高度 > 组件高度」的报错，不自动压缩曲线。
- 新增独立 `time` 组件：同时显示墙钟与已用时间，默认关闭，可开关 / 拖动 / 布局。
- 两者都遵守 `shouldRender = configEnabled && dataAvailable`；默认关闭使既有工程配置与基准图不受影响。

## 不变项

- 不新建 Timeline 服务、类、任务队列或依赖；共享模块仍是零 DOM、零 Node 专有 API 的纯绘制层。
- `alignmentOffsetMs` 语义、固定 FPS、帧数与时长对齐等时间轴硬要求不变（ADR 0006）。
- 数据输入仍只有 TCX；`ActivityData` 只是 `parseTcx` / `readTcx` 产物的 JSDoc typedef，不是运行时对象。

## 代价

每帧都要经过同一条纯函数链取数，组件不能再缓存「上一帧自己算好的进度」；换来的是所有动态元素严格同步，且新增指标只需扩展快照字段。
