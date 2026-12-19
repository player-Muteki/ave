---
name: shot-review
description: Inspect native candidate state, plan multi-frame edits, check affected ranges and report missing review evidence without inventing it.
---

# 镜头级剪辑与回看

用 `native_inspect` 的 `context` 确认目标、保护范围、未解决意见和证据预算；用 `state`、`candidate`、`revisions` 核对工作版本与候选版本，用 `objects` 按修订绑定的游标分页检查片段、字幕和图层。所有帧编号从零开始，区间为 `[start,end)`。旧修订的游标失效时重新查询，不能沿用旧页面。

编辑前后都用 `status` 比较候选与工作版本。主线已经移动时，报告 `stale`、双方修改和冲突位置，不假设旧候选仍可采纳，也不自动重放或合并。`native_edit` 返回的 `affected` 是安排多帧检查的线索：切点、转场、变速、字幕和音频修改应检查边界两侧及连续区间，不能只拿一张代表帧宣称运动或声画已经验证。

需要计算多段参数时，可在隔离的 `/work` 用 `write` 和 `bash` 生成类型化操作，再读回并提交给 `native_edit`。完成后用 `objects` 的 `target=candidate` 读回实际结果，核对 `diff`、`affected`、保护约束和候选版本。工程差异正确不等于画面、运动或声音已经主观审查通过。

`native_inspect` 的 `pixelweave` 只是只读能力探测。未明确返回可用的操作、精度、尺寸和授权范围时，不要声称可以跟踪、生成或精修；也不要把插值、静帧或未校验结果包装成修复。当前原生 Pi 工具没有直接的预览渲染、媒体探测、导出或审批工具，因此不得伪造“已看帧”“已听审”“自审通过”或“已交付”。证据不足时保留候选，列出未检查区间和缺失能力，交由用户继续。

用户采纳、最终导出和导出批准是三个独立决定，Pi 不能代替用户完成。移动播放头、整理对象或添加标记不能消除未解决意见；只有针对同一位置的新证据才能支持重新评价。
