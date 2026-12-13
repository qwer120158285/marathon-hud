---
status: accepted
---

# 读取工程时丢弃遗留画幅字段

ADR 0019 删掉了 `layout.sourcePresetId`，Schema 也刻意拒绝它；但旧 `project.json` 仍带这个字段，编辑器两个下发工程配置的 GET 端点把它原样交给浏览器，校准页保存时又整体 spread 回 PUT，于是用户点「保存偏移」就得到「layout.sourcePresetId 是未知字段」，任何字段的保存都做不了。

决定：**Schema 与 CLI 的写入闸门保持严格**（`--validate-only` 继续拒绝该字段），只在编辑器读取工程、下发给浏览器之前丢弃它——`GET /api/project` 与 `GET /api/timeline/data` 共用一个纯函数 `stripLegacySourcePreset`。旧值不迁移到根级 `preset`：该字段从来不参与格位重映射（ADR 0019），且迁移工作树里的 `project.json` 时它的值是 `douyin-portrait`、最终选定的画幅却是 `bilibili-landscape`，搬过来会翻画出片；对既无根 `preset`、`targetPresets` 又是多项的旧文件，归一化不凭空发明预设，它们维持原样（仍在校验/渲染时报错）。

后果：旧工程在编辑器里打开、任意保存一次即被治愈，落盘为不含该字段的干净工程；直接用 CLI 跑未治愈的旧文件仍会被严格拒绝——使用者已经只用编辑器平台，这个不对称可接受。严格 Schema 是写入闸门，不是为了 CLI 服务：放宽它会让拼错的字段名也被静默写进工程。
