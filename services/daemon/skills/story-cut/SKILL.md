---
name: story-cut
description: Assemble a rough cut, place B-roll, caption dialogue or refine pacing and mix through AVE native candidate operations.
---

# 叙事、对白与混音

先用 `native_inspect` 的 `context` 读取本轮目标、工作版本、候选版本、人工修改、选区、保护范围、未解决意见和预算，再用 `objects` 分页读取对象。记录结果里的 `assetId`、`clipId`、`cueId`、`layerId` 和修订 ID，不要猜测对象，也不要把源时间与成片帧位置混用。所有区间都是左闭右开 `[start,end)`，帧率和时间映射以工程返回的有理数为准。

`plan` 模式只读。`edit` 模式也只能通过 `native_edit` 修改本轮分配的候选，不能直接推进用户的工作版本；采纳仍由用户决定。提交前用 `status` 检查候选是否因主线新修改而过期。过期时报告冲突对象和区间，不做静默合并。

一次 `native_edit` 提交原子的类型化操作数组：`asset.bind`、`clip.place`、`clip.trim`、`clip.split`、`clip.move`、`clip.delete`、`clip.rippleDelete`、`clip.retime`、`clip.transform`、`caption.add`、`caption.move`、`caption.edit`、`layer.place`、`layer.transform`、`audio.gain`。任何一项失败、越界或触碰保护范围，整批都不生效。连续删除应显式选择普通删除或波纹删除，并检查受影响区间，不在对白或音乐接缝处猜测切点。

需要批量计算字幕或剪辑参数时，用 `write` 在隔离的 `/work` 编写脚本，用 `bash` 执行 `js-exec plan.js > edits.json`。脚本输出的是上述类型化操作数组，不是旧命令目录中的 `id + params`。先用 `read` 读回核对 ID、边界和保护范围，再把相对文件名作为 `native_edit` 的 `batchFile` 提交；每次逻辑批次使用稳定且不同的 `requestId`。脚本只能访问隔离工作区，不得读取原片、工程文件、宿主路径或凭据。

当前原生 Pi 工具不直接提供媒体探测、预览渲染、导出或审批。不要声称已经看过画面、听过声音、完成自审或交付；需要这些证据时明确说明缺口并交给用户。`native_edit` 返回的 `diff`、`affected` 和 `created` 只证明工程求值结果，不代替视听证据。
