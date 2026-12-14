---
name: story-cut
description: Assemble a rough cut, place B-roll, caption dialogue or refine pacing and mix in FilmCraft.
---

# 叙事、对白与混音

先读项目与用户要保留的段落。可变帧率素材先用 media_inspect 的 timing 查询实际帧号、PTS 和时基，按 next 翻页。手机竖片用显示方向的像素坐标。记录每份素材在 FilmCraft 中的 item 编号与 AVE 的 asset UUID，区分源时间和成片时间。对白优先用带词时间戳的转写和音频停顿定位，音乐参考实测起音和节拍。确认意图后再做删减。

通过命令目录查 timeline.place、timeline.razor、timeline.trim、sequence.applyVideoTransition、captions 和 mixer 的参数。仅在需要时拆联动关系。连续删除从后向前，确认插入、覆盖或波纹语义，在对白停顿或音乐拍点交接。B-roll 保留主体声轨，检查音画同步和边界两侧。字幕逐段核对人脸遮挡、入出点、标点和阅读速度。精剪后按 shot-review 回看，无法判断的项交由用户确认。

整轨字幕可通过 captions.import 提交 UTF-8 正文。params 中的 format 取 srt 或 vtt，text 包含完整时间码和字幕，可附 name 与 language。不要传路径。使用 captions.list 复核文本与帧位置。视频预览和成片默认嵌入可见字幕，用户要求无字幕版时在 file.exportMedia 传 burnCaptions 为 false。需要外挂字幕时附加 captionSidecar 为 srt 或 vtt。先确认首条字幕轨是所需语言且选定帧区间内有字幕。导出的时间码从所选区间起点算起。

需要单独交付字幕时用 captions.export 并指定轨道（如 C2）。交换时间线时用 file.exportInterchange，按接收端选 edl、xml、fcpxml、otio、aaf 或 omf。只交付引用，提示用户在接收端重连 ../media/。选择素材箱项目导出副本或 ALE 时提供 items。使用 lumetri.exportCube 前先确认目标片段有调色效果。每项导出单独提交审批，回报实际状态和 document.warnings 中的格式限制。结构检查不能代替接收软件中的回看。

需要批量插入字幕、计算关键帧或调整多段节奏时，可用 write 在当前分支编写脚本，用 bash 执行 `js-exec plan.js > edits.json`。脚本向标准输出写出 FilmCraft 命令数组，每项含 id 与 params。先读回核对边界，再将相对文件名作为 filmcraft_run 的 batchFile 提交，一次提交可整体撤销。分支会保留 /work 中的脚本和文案，/tmp 中的文件仅供本轮临时使用。
