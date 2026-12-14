---
name: shot-review
description: Plan a multi-frame edit, inspect the source, render the affected interval, critique it and refine the result before handoff.
---

# 镜头级剪辑与回看

用 filmcraft_inspect 读当前状态、锁定轨道和选区。用 media_inspect 从原片拼图、镜头变化和音频停顿定位镜头，再按动作选择首尾、关键姿态、遮挡变化或逐帧观察。按解码时间戳对齐不同帧率的素材。所有帧编号从零开始，区间包含起点，排除终点。

长素材可以先用 cuts 找到切点。用 audio 检查响度、静音和节拍，start 与 end 按秒指定，省略时分析整条音轨。切点、静音和起音位置按页返回，用 next 作为下一次的 offset。estimatedBpm 只是估计值，节奏不稳或有对白时要结合局部起音时间判断。

把处理策略交给镜头本身决定。图形运动可以在临时区写脚本，用 bash 中的 js-exec 运行脚本，计算锚点与曲线。实拍修补先确认可用跟踪、生成、合成与保护区校验能力。缺少能力就明确报告，保留原片。不要把插值、静帧或未校验的生成结果当成真实修复。

跟踪完成后，用 vision_gen 的 inspect 检查 job。用原片的绝对 frames 指定首尾、姿态变化和遮挡点，或用 range、stride 和 offset 逐页回看。蓝绿色覆盖区是掩码，box 为原片显示坐标，pixels 为前景像素数。掩码为空可能是自然遮挡，也可能是跟踪丢失。结合邻帧判断，必要时补正负锚点重做跟踪，再用匹配同一素材和区间的 maskJob 生成。检查生成任务时，第一张为原片，第二张为保护区合成后的结果。对照动作、边缘、颜色和阴影，确认修改范围后再导入时间线。拼图只能检查观感，逐像素一致性以无损解码校验为准。

接手旧会话或分支时先检查 selfReview。处于 watch 的版本必须先用 filmcraft_inspect 的 preview 回看，补齐覆盖范围并用 critique 评价，再继续剪辑。处于 refine 的版本须先解决上轮指出的问题。

在 filmcraft_inspect 查询需要的命令和参数，按目的组织成一次 filmcraft_run。不要改动用户锁定的轨道。用 range 指定需要渲染的区间，用 frames 指定绝对帧号。默认先渲染下一个待审区间及相邻画面。相隔较远的改动分开回看，避免一次渲染整部长片。拼图中的帧号属于原时间线，PTS、音频时间和时间戳相对本段预览，起点由 relativeToFrame 给出。

改完立即回看受影响帧及相邻帧，关注节奏、声画接缝、运动连续性、光影与遮挡、字幕安全区和音频突变。查看返回的 remaining 区间，分多页或多段补看尚未覆盖的位置，最后对最新一轮提交评价。记录发现，修正后重新渲染和检查相同位置。移动播放头、整理素材箱和添加标记均不能消除打回结论。需要批准的导出独立提交。仅检查指定一帧时用 filmcraft_inspect 的 frame。用户要求交付单帧时用 file.exportFrame，传入从零开始的 frame，可选 depth 为 8 或 16，审批后输出原尺寸 PNG。
