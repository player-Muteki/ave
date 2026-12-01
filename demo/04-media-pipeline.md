# 04 · 媒体、生成模型、Worker 与 QA

[返回总览](../demo.md) · [接口](06-interfaces.md) · [实验与风险](09-risks-research.md)

## 1. 核心原则

内部事实源是**版本化 EditGraph + Revision**；FilmCraft `.fcproj`、FFmpeg filtergraph、OTIO、EDL、VACE 输入和导出视频都是派生产物。任何生成模型只返回候选视觉资产，不能直接覆盖时间线或声称已保留音频、字幕、VFR、HDR 和附件。

执行顺序固定为：

`源资产 → presentation index → EditGraph/镜头 → 工作副本与 SamplingMap → mask/锚帧 → 生成候选 → 保护区合成 → 音频/字幕重接 → 编码 → QA → 人工批准`

## 2. 任务路由

| 操作 | 执行器 | 约束与降级 |
| --- | --- | --- |
| trim、concat、gap、crop、scale、rotate、显式变速、基础调色/音量 | EditGraph → FilmCraft 或 FFmpeg | 无 GPU；按 capability 与素材矩阵选后端；时间、流、实际 encoder 和色彩策略显式记录 |
| 字幕/转写辅助理解 | 独立音轨/cue timeline、转写 adapter | 无音轨或转写失败不阻塞纯画面编辑 |
| 对象点选、跟踪与修正 | SAM2.1 + 人工修正 | 每镜头独立 state；跨硬切重置 |
| 无新语义物体移除 | 独立补全后端，经许可和质量基准选择 | 未配置商业可用后端时能力不可用；ProPainter 只作非商业研究 |
| 局部重绘、对象替换、参考图驱动 | Wan2.1-VACE-1.3B MV2V | 480p 短段实验；保存 raw mask 和预处理输入 |
| 首/尾帧续写、全镜头重绘 | VACE frameref/R2V/T2V，显式高成本 | 不承诺任意中间锚帧严格满足 |
| 长镜头 | 时间段 DAG + overlap + 边界 QA | 不一次输入任意长视频；分段不冒充全局一致性 |
| 音频生成、配音、音乐 | 独立后端接口 | 不属于首版 VACE 能力 |
| 自动 HDR 生成、任意 VFR 直接输入、多稀疏关键帧严格一致 | 实验项 | 未验收前拒绝或转人工 |

### 2.1 FilmCraft 适配器与后端路由

FilmCraft 的 command-first、整数时基、copy-on-write 项目、CPU/GPU 渲染、代理、调色、音频和交换格式有复用价值；它仍是 alpha，因此不是替代所有 FFmpeg 工作的前提。

| 操作/素材 | 优先探针 | 约束 |
| --- | --- | --- |
| CFR、单视频/音频流的 trim/concat/crop/transform | FilmCraft | 与 FFmpeg 对照帧数、时间、画面、声音；全通过才标 capability |
| 效果、曲线调色、音频 mixing/响度、代理 | FilmCraft | 预览/最终一致性、CPU/GPU 对照、实际资源与 encoder |
| VFR 保留、多音轨/字幕/章节/附件、特殊封装、生成回合成 | FFmpeg/现有 Worker | FilmCraft 未证明完整映射前不宣称支持 |
| ffprobe、独立全片解码/PTS/音画 QA | FFmpeg/ffprobe | 不信任后端自报成功；输出 `offlineMedia` 非空即失败 |

每个 capability key 是 `(operation, codec/container, timeTopology, streams, color, resolution, backendVersion)`；不存在笼统的 `filmcraftSupported: true`。编译期间由白名单映射生成命令，不接受模型/客户端指定任意 command ID。

FilmCraft 的 254016000000 ticks/s 通过 `ticks = round(rationalSeconds × 254016000000)` 在边界换算，记录 rounding/frame snap；内部 Rational、原始 presentation index 和 SamplingMap 不变。整段执行前固定 `backendId + backendVersion + engineSnapshotHash`，输出 manifest 保存实际 encoder、warnings 和映射。若任何节点不能无损表达，整个对应执行计划拒绝，不靠丢流或重采样凑成功。

## 3. EditGraph 与时间模型

### 3.1 有理数和 presentation index

持久时间统一使用 `{ num: string, den: string }`，分母为正；区间是半开 `[start, start + duration)`。大整数用十进制字符串，禁止 JS 二进制浮点秒和 `seconds * avg_frame_rate` 作为执行事实。

导入时保存：

- packet DTS/PTS 用于诊断；
- 解码后的 presentation PTS、duration、time_base、关键帧索引用于查找和合成；
- 流稳定 `streamUid`、色彩、旋转、SAR、音频 sample clock 和字幕 cue；
- proxy→source、model sample→source 的双向 SamplingMap。

VFR 转模型 CFR 工作副本是显式预处理。生成结果帧数/时长不符合 SamplingMap 时默认失败，不能用一次 `setpts=PTS-STARTPTS` 隐藏错误。只有时间拓扑未改变的结果可重新绑定原 PTS；插帧、抽帧和变速必须是独立 EditOperation。

### 3.2 Clip、TimeMap 与流策略

每个 Clip 记录：不可变源/生成节点、`sourceRange`、`recordRange`、TimeMap、effects、audioPolicy、subtitlePolicy、colorPolicy。TimeMap 由分段 `outputRange + sourceStart + rate` 组成，并绑定源 presentation index 或生成 SamplingMap hash。

音频拥有独立 sample-clock：trim、offset、gain、crossfade、resample、channel layout 和期望输出 sample 数。视频 cut 派生对应音频段；显式处理 encoder delay/padding 和尾部，不使用 `-shortest` 修补同步。

字幕保留 cue ID、语言、样式、起止时间和源映射。多音轨、字幕、章节、附件、disposition 全部显式 `-map`；容器不兼容时失败或要求用户选择转码/烧录，不静默丢弃。

### 3.3 多片段串联与序列帧栅格

主轨 `v1` 的 trim 列表就是一条串联序列：`recordRange` 从 0 起密铺、不重叠，`order` 等于列表序号，`sourceRange.duration` 必须等于 `recordRange.duration`（该预览档不支持变速）。参照 FilmCraft `Track::items`（按 start 排序、不重叠、时长为正）与 `TrackItem.start/source_in/duration` 的划分，本项目的“序列”只有一条主轨和一条可选 `v2` 叠加轨，但保留同样的不变量。

- **序列帧栅格由第一个带恒定帧率的片段定义。** 该片段的恒定帧率就是整条序列的帧率；每个主轨片段时长必须是该栅格的整帧。工作台追加片段时按同一规则向下取整到整帧（界面显示「对齐」徽标），daemon 在 `validateEditPlanSemantics` 中拒绝非整帧方案（`PLAN_SEMANTIC_INVALID`），整条序列都没有恒定帧率时拒绝建立多片段序列。首段可以是 VFR 或静帧：它们被 `fps` 重采样到后来片段带来的栅格上，而不是反过来决定栅格。
- **片段可以变速（0.5× / 1× / 2×）。** 参照 FilmCraft `TrackItem { start, duration, source_in, speed }`：`duration` 是时间线上的长度，`source_in` 是源起点，**读入的素材 = duration × speed**，`timeline_time_of` 则按 `start + (src − source_in)/speed` 反算。AVE 把同一个量写在 trim 的 `sourceRange.duration`（`recordRange.duration × speed`），daemon 在 `validateEditPlanSemantics` 里按这个等式校验（1× 时就是原来的「不支持变速」不变量），渲染器先 `trim` 出这段源、再 `setpts=(PTS-STARTPTS)/speed` 把画面压回片段时长、`atempo` 把声音同步变速（保音高）；因为时间戳被压密，变速段一定会补一格 `fps=<栅格>` 重采样，否则编码器只能猜该丢哪一帧。序列带上的速度按钮按 0.5× → 1× → 2× 循环，1× 等于不写这个字段。静帧没有源时间可读，因此静帧不提供速度按钮、`describeSequence` 直接拒绝给静帧变速。
- **栅格可以由作者钉住。** 参照 FilmCraft `SequenceSettings.frame_rate`（序列自己的「Timebase」）：序列带上的「帧率」下拉给「跟随素材 / 24 / 25 / 30 / 50 / 60」，选定的值写进方案的 `sequenceRate`，于是它同时是**每段被 `fps` 重采样的栅格**和**成片的编码帧率**——AVE 的预览档只有一条时基，不像 FilmCraft 还允许 `ExportSettings.frame_rate` 在导出时另订一个。留空（跟随素材）就是原来「由第一个带恒定帧率的片段决定」的行为，旧方案因此仍然有效。作者钉住时单段序列也要落在整帧上（成片会被按该帧率编码），这是 `validateEditPlanSemantics` 里新增的分支。
- **静帧没有自己的时长与帧率。** 参照 FilmCraft `MediaKind::Still` 与「Still Image Default Duration」：图片由 image2 系列解复用器读入时（`png_pipe`/`jpeg_pipe`/`bmp_pipe`/`tiff_pipe`/`webp_pipe`/`image2`…）只含一帧，探测结果给视频流打上 `still: true` 并**丢掉**解复用器默认的 25/1 假帧率；它在时间线上停留多久由片段长度决定——工作台默认按 `STILL_DEFAULT_SECONDS`（5 秒，FilmCraft 的同名默认值）放入并向下取整到栅格，入点恒为 0（界面对静帧不提供入点，只给「静帧」徽标与时长）。整条序列都是静帧时用 `STILL_ONLY_SEQUENCE_RATE`（30/1）建栅格，渲染器按同一常量循环画面，两侧读音一致。渲染侧用 `-loop 1 -framerate <栅格> -t <窗口+1s>` 把一张画面铺成一段，再走普通 trim；静帧为主的序列用栅格自身时基 `settb`（图片解复用器自报的 1/25 与栅格可能不同，混用会让 `xfade` 遇到两个时基）。静帧没有音轨，混音用 `anullsrc` 补静音，因此它既能淡入淡出也能参与交叉淡化。
- **渲染按栅格整形。** 各片段先 `trim`，再对与栅格不同的片段插入 `fps=<序列帧率>`，然后 `concat`；输出以 `-r`/`-enc_time_base` 固定到序列帧率。否则 `concat` 会原样带上各输入的帧率，实测 25fps 1s + 30fps 1s 在 `-r 25` 下产出 51 帧 / 2.04s（方案声明 2.0s），QA 会以「Candidate stream duration differs from the approved trim」拒绝。
- **允许混用源帧率、不允许隐式变速。** 25/30fps 素材可同序列，只要每段时长落在序列栅格上；音频按 `recordRange` 时长 `atrim`/`aresample=48000` 后 `concat`，期望样本数等于各段样本数之和。
- **字幕按成片时间排布，且一个镜头可以有多句。** 参照 FilmCraft 的 caption 轨（cue 是序列时间轴上的独立区间：`CaptionTrack` 按起点排序、互不重叠、时间吸附序列帧），工作台的每个片段持有一份**句列表**（`SequenceClip.captions: { text, fromSec?, toSec? }[]`）：`fromSec`/`toSec` 是**相对该片段成片起点**的秒数，留空即段首/段尾，`toSec` 允许超过本段时长，于是「一个 4 秒镜头里两句台词」与「一句台词跨过剪辑点继续显示」都只是句列表的自然结果。编译成 `subtitleOperations` 时先按成片起点排序、逐对检查不重叠（重叠会点名两句并拒绝），`subtitleOperations.range` 取自**成片时间**而非 `recordRange`：交叉淡化在剪辑点回卷，所以第 i 段之后的所有片段整体前移。`metadata` 模式写成 `mov_text` 侧车流，`burn-in` 需要 fontconfig 字体（`get_capabilities.features` 缺 `burn-in-subtitles` 时界面禁用）。daemon 的 cue 上界也改为「各段之和 − 转场之和」，否则跨越淡化点的字幕会被误判为合法却落到片尾之外。
- **烧录字幕由计划自己声明位置与字号。** 参照 FilmCraft `CaptionStyle`（`anchor` 上/中/下、`size` 以 1080 行像素给出、`margin` 按帧高比例），cue 可带 `style = { anchor: "bottom"|"top", size: "small"|"medium"|"large" }`；`style` 只对 `mode="burn-in"` 合法，`metadata` 带 `style` 会被 `assertRenderablePreview` 拒绝，因为侧车字幕的样式由播放器决定。渲染器不再给 SRT 传 `force_style`（它按 filter 实例生效、无法逐 cue 变化），而是自己生成 ASS 脚本：固定 `PlayResX/Y = 384/288`，让 libass 按成片高度等比缩放（实测 18 号字在 180p 与 720p 下都占约 4% 帧高），每个 (anchor,size) 组合一条 `Style:`（`Alignment` 2/8、安全边 8% 帧高、`Fontsize` 14/18/26），逐 cue 引用自己的样式。`style` 缺省为底部·中号，与引入样式前的画面一致。
- **顺序就是记录时间。** 序列没有独立的“排序字段”真相：列表顺序决定 `order`、`clipId` 与连续 `recordRange`，因此重排片段只需交换列表槽位，daemon 无需重算时间线（对应 FilmCraft 以 `start` 排序、`Sequence::edit_points` 由片段边界派生的做法）。
- **每段源区间是作者可编辑的。** 参照 FilmCraft `TrackItem` 把记录时间（`start + duration`）与源时间（`source_in + speed`）分开，序列带的「逐段」行编辑每段的**源入点**与**时长**，编译进 trim 的 `sourceRange`（`recordRange` 仍由列表顺序密铺派生）。界面只做形状校验（正值、非负入点），真实边界由 daemon 的 `get_asset_metadata(requestedTrimRange)` 解析——越界窗口在那里失败，而不是被界面悄悄夹住；时长仍按序列帧栅格向下取整。
- **序列带是两行布局。** 26px 的单行再也装不下「片段块 + 摘要 + 动作」：摘要随功能增长会把动作行挤到片段块上，点击被覆盖。现在 `.ave-seq-band` 固定两行（`SEQUENCE_BAND_PX = 74`）、摘要超长省略，逐段作者化控件搬进「逐段」行，片段块只保留序号/移动/增益/静音/移除。
- **交付是三级审批链，界面只复述存储的事实。** preview → final → export 每级都是独立审批：daemon 在预览渲染完成时开 `final` 审批、在成片渲染完成时开 `export` 审批，批准时以 `startJob` 起对应任务。工作台的「交付链路」条由 `describeDelivery(snapshot)` 从**审批 + 作业**推导（`JobSnapshot.approvalId` 关联），不维护本地乐观状态：`task` 进行中显示「渲染中」，`awaiting_review` 显示「待审片」，`awaiting_delivery_approval` 显示「待交付审批」，只有 export 作业 `completed` 才出现「保存导出文件」。一个细节值得记住：预览作业永远停在 `awaiting_review`，所以「下一级审批已被批准」才把上一级标为「已就绪」，否则界面会永远催人审片。
- **画幅是逐片段的居中裁剪 + 四分之一转。** 参照 FilmCraft 的 Motion 效果（`position`/`scale` 百分比/连续 `rotation`/`anchor`），预览档只保证 `crop` 与 `transpose` 能精确表达的部分：每段可选 `原画 / 9:16 / 1:1 / 4:5`，编译成一个 `transformOperations` 条目——按目标比例取源画面内能放下的最大偶数框并居中（`crop` 的宽高必须为偶，位置不必），需要时再附 90° 整数倍旋转（`transpose`，无损）。源画幅本身已匹配目标比例时不发 `crop`，避免无意义的哈希漂移。`scale` 固定写 `0/0`（daemon 的「不缩放」哨兵）。预览把裁剪后的片段 `force_original_aspect_ratio=decrease` 后 `pad` 到 640x360，因此竖屏段在预览里自然出现左右黑边。**成片尺寸是可写的**：参照 FilmCraft `SequenceSettings.width/height`（画幅属于序列，不属于排第一的那个片段），计划可带 `outputFrame`（偶数边、64–3840，因为编码是 4:2:0），渲染器把 `[vcat]` 整体等比装入该画幅并补黑边；缺省才回落到「主轨片段几何」。预览永远是 640x360 代理，所以改交付尺寸不会让预览变样子。
- **淡入淡出是片段属性，画面与声音同一条斜面。** 参照 FilmCraft：单侧转场（`Transition { from: None, to: Some(clip), align: StartAtCut }`）和片段的 `opacity` 效果都能表达「从黑开场/收进黑场」，配音的时长又单独放在 `ProjectSettings.default_audio_transition_duration`。AVE 的预览档把它们合成一个长度：`trimOperations[].fadeIn/fadeOut` 编译成 `fade=t=in|out`，同一片段的 `audioOperations[].fadeIn/fadeOut` 编译成 `afade`，因此一次「淡入 0.5s」既不会只黑半张脸、也不会只哑一半声音。两段斜面的和不得超过片段时长（`fade` 重叠会让尾巴冻帧），工作台按序列栅格向下取整并把淡出夹到剩余帧数；没有音频流的片段仍会淡画面——增益/静音才需要音频流。
- **音轨推子与音轨静音是音轨属性。** 参照 FilmCraft `Track.volume_db` / `Track.muted`（条带推子与静音，独立于 `TrackItem.gain_db`），计划可带最多一条 `audioTrackOperations`（`trackId="v1"`、`gainMilli`、`mute`，±60 dB 上限）：渲染器在 `concat`/`acrossfade` 得到 `[acat]` 之后，用一次 `volume=<dB>` 把它整体施加到混合节目上，而不是折进每个片段的增益——否则后续单独解除某个片段的静音会连带把音轨刻意压掉的音频放回来。工作台 A1 头提供 `M` 与推子档位（0 / −6 / −12 / −24 dB）；`S`（独奏）按不可用呈现，因为项目只有一条音频轨，独占与不独占听感相同，假装生效比灰掉更糟。
- **片段增益与静音是片段属性。** 参照 FilmCraft `TrackItem.gain_db`（片段增益，独立于轨道 Volume 与效果），每段可设 `gainMilli`（0 / −6 / −12 / −24 dB 阶梯）与 `mute`；它们编译成该段唯一的 `audioOperations` 条目（`sourceRange`/`recordRange` 必须与 trim 完全一致，因此不支持音频变速），渲染为 `volume=<dB>` 或 `volume=-inf`。daemon 在 `assertRenderablePreview` 限制 |gain| ≤ 60 dB，应用增益或静音仍要求该段恰好一条音频流。
- **切开只能在片段内部，切开后素材仍然连续。** 参照 FilmCraft 的 Add Edit（`sequence.addEdit` / `timeline.razor`：只切播放头**严格落在**片段内部的地方，片段首尾本来就是切缝；没有选区时按目标轨切，有声有画的片段连同字幕一起切）。AVE 的序列带新增「切开@秒」：把该成片秒吸附到最近的序列帧，左半保留原源入点、右半从「原入点 + 左半时长」继续，因此两半在画面上是同一段素材、只是中间多了一条硬切；画幅/旋转两半继承，淡入留在左半、淡出留在右半（否则一次「淡入」会被复制成两条斜面），中间这条新缝固定是硬切，字幕文案留在左半。成片秒是**成片时钟**而不是记录时钟：有转场时剪辑点会整体前移，界面按与字幕同一套 `sequenceProgramStarts` 换算。
- **字幕可以是交付的第二个文件，而不只是一个流。** 参照 FilmCraft `ExportSettings.caption_sidecar`（`Captions ▸ Create Sidecar File` 写 `.srt`/`.vtt`，`export_tools.rs::write_sidecar` 从 caption 轨建文档、`document_from_track(track, range.start)` 把 cue 平移到导出区间起点、`cue.end = min(cue.end, range.duration)` 裁到区间末尾、空文件不写），方案新增可选 `outputCaptionSidecar = "srt" | "vtt"`：导出作业在打包成片时另写一个 `captions` artifact（`application/x-subrip` / `text/vtt`），时间走**交付时钟**（`outputRange` 会像裁画面一样平移并裁剪 cue，落在区间外的 cue 直接消失），清单里记下 `captionSidecar = { format, blob }`，所以一次交付可以审计到「哪个字幕文件配哪个成片」。这条路同时解开了原来的一条死结：纯音频交付以前**禁止**任何 cue（没有画面可烧、没有容器可放），现在 `outputMedia="audio"` + cue + 字幕文件是合法的——播客配逐字稿正是这个组合，而文件里**只有一条 AAC 流**，字幕只作为旁边的文件存在。侧车与 `metadata` 模式并不互斥：容器里仍然带 `mov_text` 轨，只是同一份 cue 列表又多了一个可下载的文件。工作台交付行新增「字幕文件」下拉（不导出 / SRT / WebVTT），没有 cue 时禁用；交付链路在「保存导出文件」旁多一个「保存字幕文件」按钮（扩展名按介质类型选 `.srt`/`.vtt`）。
- **交付声道是折叠，不是「再混一次」。** 参照 FilmCraft `AudioSettings.channels`（1 / 2 / 6）与 `crates/export/src/audio_out.rs`（导出时把序列混音折叠到输出声道数，再由响度归一化测**折叠后**的结果），方案新增可选 `outputAudioChannels="mono"|"stereo"`：AVE 的混音是立体声，所以只认这两种折叠，5.1 在 `submit_plan` 阶段就被拒（那不是折叠，是它造不出来的环绕混音）；`includeAudio=false` 时同样拒绝——没有声音就没有可折叠的声道。折叠系数是 FilmCraft 的 `0.5·(L+R)`（算术平均），不是 −3 dB 功率和，所以只在左声道有声的素材折完掉 6 dB。实现落在交付音频那一趟（与响度共用）：先 `ffprobe` 读交付文件自己的声道数，再决定 `pan=mono|c0=0.5*c0+0.5*c1`（或单声道→立体声的 `pan=stereo|c0=c0|c1=c0`），然后**在折叠后的音频上**测 EBU R128，最后写回 `-map 0 -c copy -c:a aac -ar 48000` 并沿用采样数钉死的 `apad,atrim=end_sample`。两个细节是实测撞出来的：① `-ac 1` / `aformat=channel_layouts=mono` 在这台 FFmpeg 上把立体声 AAC 解码流「丢掉右声道」而不是求和（交付会凭空响 6 dB），所以折叠必须写成显式 `pan`；② AAC 重编码的起始 priming 瞬态峰值能到 −1.9 dB，判据要跳过开头 0.2 s 才看得见真正的 −6 dB。QA 报告记 `audioChannels: { authored, delivered }`，预览始终是原始混音。
- **交付响度是测量+增益，不是动态压缩。** 参照 FilmCraft `ExportSettings.audio.loudness`（`LoudnessNormalization { enabled, target_lufs, true_peak_dbtp }`，导出前先测导出区间、再用 `normalize_gain_db` 算一个固定增益），方案新增可选 `outputLufs`（负值、−36…−9 LUFS；positive 与越界在 `submit_plan` 阶段即被拒，`includeAudio=false` 时同样拒绝——没有声音就没有可归一的混音）。成片渲染完成后，daemon 用 `ebur128=peak=true` 读一次**Summary** 里的整体响度与真峰值，按差值算出线性增益，再跑一遍只重编音频的第二趟：`-map 0 -c copy -c:a aac -ar 48000 -af volume=<g>dB,apad,atrim=end_sample=<n>`。四个细节都是踩出来的：① 只认 `Summary:` 之后的 `I:`——`ebur128` 每帧都打一行进度 `I:`，取第一处会把静音当成 −70 LUFS 从而要一个 +56 dB 的增益；② AAC 重编码会补 priming 帧（96000 → 96256 采样），所以把渲染时的采样数钉回 `atrim=end_sample`，否则候选时长检查直接失败；③ 增益被 −1 dBTP 上限压住（`cappedByPeak`），越不过就说越不过，不做隐藏的限幅；④ 只重编音频、画面与字幕流 `-c copy`，所以时长、帧数与剪辑点都不动。预览永远不归一——审片人听的是他剪的那个混音。测量与增益写进 QA 报告（`loudness: { targetLufs, measuredLufs, gainDb, achievedLufs, cappedByPeak }`），交付因此可审计。
- **关键帧间隔按交付帧数写，写出的是严格等距的 IDR。** 参照 FilmCraft `ExportSettings.keyframe_distance: Option<u32>`（"Frames between keyframes (None = 2 seconds)"；`settings.rs` 与 `encoders.rs` 都先 `filter(|k| *k > 0)` 再 `unwrap_or(round(fps*2).max(1))`，再落到 `-g`），方案新增可选 `outputKeyframeDistance`（帧的整数字符串，1–600；0 / 601 与「纯音频交付带间隔」都在 `submit_plan` 阶段被拒——没有画面就没有关键帧可排）。AVE 与 FilmCraft 的一处差别是**缺省不写**：`None` 保持编码器自己的默认（libx264 `-g 250`），而不是替用户把它改成 2 秒，这样旧方案的字节一个都不动。写了就追加 `-g N -keyint_min N -sc_threshold 0`：只给 `-g` 时场景切换检测会在硬切处补一个 IDR（实测 0/10/20/30/38 而不是 0/10/20/30/40），平台拖动进度条就没有可预期的跳点；关掉检测后关键帧严格落在 `0, N, 2N, …`。这个参数只作用于成片，预览仍是廉价代理（审片人看的是剪辑，不是编码）。工作台交付行新增「关键帧」下拉（默认 / 每 1·2·4·10 秒），秒数在工作台里按**交付帧率**（`outputRate`，缺省序列栅格）换算成帧再写进方案，所以 25fps 剪辑交付 30fps 时「每 1 秒」是 30 帧而不是 25；切到纯音频交付时档位自动复位为默认、其余选项禁用，摘要也不再显示。
- **全帧内是「每帧都是关键帧」，与间隔互斥而不是互相覆盖。** 参照 FilmCraft `ExportSettings.h264_intra_only`（"every frame is a keyframe (IDR), for edit-friendly intermediates"，`settings.rs` 的摘要会把这一段写成 `, every frame a keyframe` 而不是 `keyframe every N frames`，`presets.rs` 还专门有一条 `high10(crf, intra)` 的中间片预设），方案新增可选 `outputIntraOnly`（布尔）。落地只有一条：成片追加 `-g 1 -keyint_min 1 -sc_threshold 0`，于是每一帧都是 IDR，文件可以随处起播、随处下刀；预览仍按廉价代理编码。**冲突处理与 FilmCraft 不同**：那边同时写了间隔就直接忽略间隔，AVE 选择在 `submit_plan` 阶段拒绝（"An all-intra delivery keys every frame, so it cannot also space them"），因为「作者写了什么就该发生什么」比「悄悄丢掉一个」更重要；纯音频交付同样被拒（"An audio-only delivery has no frames to key"）。工作台交付行新增「全帧内」勾选，勾上后关键帧下拉的其余档位禁用并复位为默认，摘要显示 `全帧内（每帧关键帧）`；切到纯音频交付时勾选被禁用并复位。
- **H.264 级别是文件对解码器的承诺，写低了会被抬到能装下的最低级别。** 参照 FilmCraft `ExportSettings.h264_level: Option<u8>`（level × 10，"None = the lowest level that fits. **A level below what the stream needs is raised.**"），方案新增可选 `outputH264Level`（level × 10；只接受标准级别 `10/11/12/13/20/21/22/30/31/32/40/41/42/50/51/52/60/61/62`，纯音频交付不能写）。AVE 把「需要多少」变成可计算的：`packages/domain` 里带一张 `H264_LEVELS` 表（`MaxFS` 宏块数 + `MaxMBPS` 宏块/秒），`minimumH264Level(width, height, fps)` 取能装下成片几何的最低级别；成片渲染时把作者写的级别抬到这个下限再写 `-level:v <major>.<minor>`。与 FilmCraft 的差别只在**可审计**：抬升不静默，QA 报告里多一段 `h264Level: { authored, signalled }`，方案与文件对不上时能查到是哪一次渲染抬的。不写 = 编码器自选（旧方案字节不变）；预览不声明级别。
- **像素比是「信号」，不是「改尺寸」。** 参照 FilmCraft `ExportSettings.pixel_aspect`（"Pixel aspect ratio (None = square pixels). Signalled in the H.264 VUI"；`encoders.rs` 用 `cfg.sar = (n.clamp(1, 65535), d.clamp(1, 65535))` 写进编码器，`project/src/sequence.rs` 的 `checked_par` 先把比值约到最简、并把超过 `MAX_PIXEL_ASPECT = 8` 的比例当损坏文件（回落方形），`settings.rs` 的摘要把它印成 `{:.2}` 的像素宽高比），方案新增可选 `outputPixelAspect`（有理数对）。落地是成片最后一层 `scale` 的 `setsar=<num>/<den>`：**采样尺寸一点不变**，变的只是播放器被告知该把每个像素画成什么形状（320x180 配 4:3 像素 → `display_aspect_ratio=64:27`）。域校验照 `checked_par` 的边界：两段都必须为正、比值落在 1:8–8:1，纯音频交付不能写。不写 = 方形像素，旧方案字节不变；预览始终方形（审片代理不该被变形）。工作台交付行新增「像素比」下拉（方形 / 4:3 / 2:1），选非方形后摘要写 `· 像素比 4:3`，纯音频交付时禁用并复位。
- **码率上限是恒质量之上的天花板，不是码率目标。** 参照 FilmCraft `ExportSettings.max_bitrate_kbps`（"VBR maximum bitrate (None = 1.5 × target)"；`encoders.rs` 把它当 `RateControl::Vbr { target_kbps, max_kbps }` 的上界，并且 `filter(|m| *m >= kbps)` 保证它不低于目标，预设里 1080p 是 10/24 Mbps、4K 是 50/65 Mbps），方案新增可选 `outputMaxBitrateKbps`（kbps 的整数字符串，100–200000；99 / 200001 与「纯音频交付写上限」都在 `submit_plan` 被拒）。AVE 的交付是恒定质量（`outputQuality` 三档 CRF），所以这里只取上界：成片仍在 `-crf` 上编码，额外追加 `-maxrate Nk -bufsize 2Nk`（两秒缓冲），画面该花的照花，只是忙碌的一秒不许越过上传限额。**不写就没有上限**，旧方案字节不变；预览不受影响（审片人看的是剪辑）。工作台交付行新增「码率上限」下拉（不限 / 4 / 8 / 12 / 20 Mbps），切到纯音频交付时与关键帧一起复位并禁用。这一项与「画质档位」正交：档位决定平均花多少，上限决定最坏情况花多少。
- **成片画质是方案里的一个枚举，不是隐藏的编码默认值。** 参照 FilmCraft `ExportSettings` 的码率模式与命名预设（`bitrate_mode` + `bitrate_kbps` + `presets.rs` 的内建预设），本档把它收敛成三档恒定质量：`outputQuality` = `high`/`standard`/`light` → libx264 `-crf 18/23/28`（`-preset medium` 固定）。选恒定质量而不是码率，是因为渲染器本来就只跑一遍 libx264、没有二次码率控制；把档位放进方案（进而进 `renderRecipeHash`）也保证了「同样的方案 + 同样的档位 = 同样的字节」。预览固定 `-crf 23`（就是改动前的行为：审片看的就是这个代理，像素判据也按它标定），交付文件的质量只由成片那一遍决定——导出作业是把已审阅的成片字节原样打包，不重编码。
- **画中画是第二条视频轨，不是第二段主轨。** 参照 FilmCraft 的多条 `video_tracks`（`track.rs` 的 `Track` 列表，上层轨道的片段各自带 Motion 的 `position`/`scale`），计划允许 `trackId="v2"` 的片段：`trimOperations` 里的 `overlayX`/`overlayY` 给出落点，`transformOperations` 的 `scale` 给出尺寸，渲染器按轨道顺序 `concat` 后 `overlay=x:y:eof_action=pass` 合成到主轨之上——因此叠加轨从成片 0s 开始、结束得早也不会截短主轨，且不参与主轨时长/音频校验。工作台把连续的 Motion 位置收敛成两个离散旋钮：四个角 + 占画幅宽度的 25/33/50%，尺寸与边距都向下取偶（`overlay` 的偏移落在亮度栅格上，奇数会让色度偏半像素），位置数学用的是主轨成片画幅（与 daemon 的 `segmentGeometry` 同源），所以改了「成片」尺寸后角标依然贴着画面边缘。叠加片段还带 `recordRange.start`（FilmCraft 上层轨片段的 `start`）：`overlay` 不能等待一个迟到的第二输入，所以渲染器在叠加轨前用 `tpad=start_duration=<s>:start_mode=add:color=black@0.0` 补透明帧再 `format=yuva420p`，由 alpha 决定合成，落点语义与起点无关；领域层允许 v2 首段从非零整帧开始（同一轨内仍密铺），并要求整条叠加轨落在扣除转场后的成片之内。 **叠加片段上的 `fadeIn`/`fadeOut` 是透明度渐变，不是主轨那种压黑淡化**：v2 的片段先 `format=yuva420p`，再 `fade=...:alpha=1`，于是角标是浮现/消失；如果是压黑，画面里会先出现一块黑方框——这正是两种语义必须分开的原因。工作台在 V2 块上给两个循环按钮（入 / 出：0 → 0.2 → 0.5 → 1 秒），长度按序列栅格向下取整并被夹到叠加片段之内（淡入先占，淡出拿剩下的）。
- **声音穿过剪辑点有自己的增益曲线。** 参照 FilmCraft 的音频转场效果族（`filmcraft/crates/project/src/effect.rs` 的 `EffectKind::AudioTransition`：`constant_gain`、`constant_power`、`exponential_fade`，`engine/src/lib.rs` 的 `default_audio_transition = "constant_power"`，菜单里叫 `Audio Transitions ▸ Crossfade`），`transitionOperations` 新增可选 `audioCurve = "constantGain" | "constantPower"`。映射到 FFmpeg 的 `acrossfade` 曲线：`constantGain → tri`（线性幅度交叉，**不写时的默认**，旧方案字节不变）、`constantPower → qsin`（等功率）。差别是可量的：两段互不相关的素材（440 Hz 与 660 Hz）做 0.4 s 交叉，中点实测 `tri` −24.1 dBFS、`qsin` −21.2 dBFS，而单段本身是 −21.1 dBFS —— 线性交叉掉 3 dB，等功率把电平守住了。**`exponential_fade` 没有落地**：FFmpeg 的 `exp` 曲线在同一点实测 −65.0 dBFS，等于静音，那不是 Premiere 的指数淡出，宁可不开这个档也不写一个名不副实的选项（见 findings §52）。工作台转场区新增「音频」下拉（等增益 / 等功率），选了等功率摘要写 `· 音频等功率`；转场为「无」时下拉禁用。
- **白场过渡是黑场过渡的孪生项，不是同一种效果换个颜色。** 参照 FilmCraft `vtransition.rs` 的 `Dissolve` 文件夹里并列的 `dip_to_black` 与 `dip_to_white`（还有带 `color`/`hold` 参数的 `dip_to_color`），AVE 新增 `fadeWhite`（`xfade=transition=fadewhite`）：整幅画面先冲到全白再落下新片段，用于回忆/闪白/换章。它与 `fade`（黑场）在像素上互不重叠：同一时刻（重叠中点）整幅 `YAVG` 实测白场 181、黑场 14、交叉淡化 61 —— 三个数把三种 look 分开，谁也不会被误判成另一个。带任意颜色的 `dip_to_color` 没有落地：一个颜色参数会引出「颜色怎么写进契约、白场是不是它的特例」一串问题，而实际用法里白/黑已经覆盖绝大多数。工作台转场下拉新增「白场过渡」，摘要写 `1 个 0.4s 白场过渡`。
- **擦除与推入是「硬边扫过」，不是又一次混合。** 参照 FilmCraft `vtransition.rs` 的 `Video Transitions` 十个文件夹（`Dissolve` 放交叉溶解/黑场/白场，`Wipe` 放擦除与时钟擦除，`Slide` 放推入/滑动），AVE 在原有的 `crossfade`/`fade` 之外新增两种**扫过型**转场：`wipe`（`xfade=wiperight`）与 `slide`（`xfade=slideright`）。两者在重叠中点都是「画面被一条硬边分成两半」——左边是 incoming、右边仍是 outgoing，边界随时间向右移动；这与 `crossfade` 的「整幅混合」在像素上是可判定的差别（实测：同一时刻左右外三分之一的 `YAVG` 在 `wipe`/`slide` 下是 41 与 81，在 `crossfade` 下都是 61）。方向只做「自左」一个：反方向是片段顺序问题，不值得再占两个下拉项。声音在所有四种转场里都按 `audioCurve` 交叉淡化，与画面种类无关。工作台转场下拉新增「擦除」「推入」，摘要照旧写 `1 个 0.4s 擦除`。
- **转场结束在剪辑点，种类只改变像素。** `transitionOperations` 在预览档位有两种 `kind`：`crossfade` 编译成 `xfade=transition=fade`（两段画面互相混合），`fade` 编译成 `xfade=transition=fadeblack`（先压到全黑再进入下一段）。两者共用 `offset = 左段累计时长 − 转场时长`，即转场占左段尾部、下段仍从剪辑点开始（FilmCraft `TransitionAlign::EndAtCut` 语义），因此成片时长 = 各段之和 − 转场之和，与种类无关；约束也一致：两侧必须同帧率、主轨每段恰好一条音频（`acrossfade` 需要完整的节目音频）、时长不超过任一侧片段。工作台把每处剪辑点的转场夹到两侧各一半以内并向下取整到序列栅格，序列带提供「无 / 交叉淡化 / 黑场过渡」三选一，并且**逐个剪辑点**可关、可各自选种类、可各自写时长（FilmCraft 的 `Transition` 就是按剪辑点存在的资产，同一个列表里可以有 `fade` 也可以有 `fadeblack`，每个条目还自带 `duration`，所以一条序列完全能在 A-B 处 0.8s 慢化、在 B-C 处 0.1s 快切、在 C-D 处硬切；序列带上的时长只是新剪辑点的默认值，写法是 `SequenceClip.transitionLength`，留空即跟随），一条序列完全可以在 A-B 处化开、在 B-C 处硬切），关掉的剪辑点只做 `concat`，两侧的时间基必须先统一到序列时基，否则 `xfade` 会因输入 timebase 不同直接拒绝配置。另有「转场时长」输入框（0.1–2.0s，上界再被最短片段的一半压住）：作者写的秒数只做形状与范围校验，真正的整帧取整仍由 `buildSequenceDraft` 的序列栅格完成，因此 0.65s@25fps 会写进方案成为 0.64s 而不是被界面拒绝；夹紧到不足一整帧时不再静默跳过（FilmCraft `add_transition` 在此处报 `shorter than a frame`），而是点名两侧片段拒绝，免得用户花一次完整渲染才发现某个剪辑点没有淡化。FilmCraft 的 `Transition` 是「效果实例 + 覆盖区间 + from/to + align」，本档只保证这两种能用 `xfade` 精确表达的外观。

已由 `services/daemon/test/daemon.e2e.test.ts` 的真实 FFmpeg 双段渲染（2.0s@25fps + 1.4s@30fps → 85 帧、3.4s、全片解码；2.0s + 1.6s 加 0.4s 交叉淡化 → 80 帧、3.2s、全片解码；第二段静音后 `volumedetect` 实测尾段 < −60 dB 而首段 > −40 dB；`daemon.e2e` 用「红/绿/蓝各一秒」的素材做入点判据：两段分别取源 [0.5,1.5) 与 [1.0,2.4)，成片 0.2s 与源 0.7s 帧差 ≤ 20、1.2s 与源 1.2s 帧差 ≤ 20，而 0.2s 与源 1.2s（错入点会落到这里）帧差 73，成片 60 帧 / 2.4s；`workbench.e2e` 在真实 Chromium 里走完整条交付链（提交 2 秒裁剪 → 批准预览 → `awaiting_review` → 批准成片 → `awaiting_delivery_approval` → 批准导出 → 点击「保存导出文件」），把下载到的文件用 `ffprobe` 复核为 320x180 / 25fps / 50 帧 / 2.0s，并逐段断言交付链路条从「待审批 → 待审片 → 已就绪」；同一 2.0s + 1.4s 方案的第二段裁成 9:16（320x180 → 100x180，居中 x=110）后渲染，逐条带 `signalstats` 实测首段左三分之一 `YMAX` > 100、次段左/右三分之一 < 30 而中间 > 100（黑边只在被裁剪的段落出现），成片仍为 640x360 / 85 帧 / 3.4s；同一 2.0s + 1.6s 方案把转场写成 0.6s（15 帧）后成片 75 帧 / 3.0s，而写成 0.5s（12.5 帧）在 `submit_plan` 阶段被 `Transition duration must align to whole frames` 拒绝；同一 2.0s + 1.4s 方案分别渲染「无音轨操作 / 音轨 −12 dB / 音轨静音」，`volumedetect` 实测 `mean_volume` 差值落在 10.5–13.5 dB 内、静音版 `max_volume` < −60 dB 且帧数仍为 85 帧 / 3.4s；同一 2.0s + 1.6s + 0.4s 双段方案分别用 `crossfade` 与 `fade` 渲染，转场窗口 [1.6,2.0) 内最亮帧的 `YAVG` 分别为 >90 与 <20（黑场确实压到黑），窗口外两者逐帧相同；两条逐段字幕在成片时钟上为 0–1.6s / 1.6–3.2s 的 `mov_text`；同一 2 秒片段的方案带 `outputRange=[1,2)` 与两条 cue（0.4–1.6、1.6–2.0）并写 `outputCaptionSidecar="srt"`，走完三级审批后下载到的 `captions` artifact 恰为 `1\n00:00:00,000 --> 00:00:00,600\n被切掉前半\n\n2\n00:00:00,600 --> 00:00:01,000\n剩下的半句`（第一条被裁掉前半、第二条与区间同尾，都平移到 0 起点），清单里的 `captionSidecar.sha256` 与该 artifact 一致，成片本身仍是 audio+subtitle+video 三条流；同一计划改成 `outputMedia="audio"` 与 `outputCaptionSidecar="vtt"` 后导出文件只有一条 AAC 流，而旁边的 `text/vtt` 以 `WEBVTT` 开头、时间为 `00:00:00.400 --> 00:00:01.600` 与 `00:00:01.600 --> 00:00:02.000`；没有 cue 却要字幕文件在 `submit_plan` 被拒；Chromium 用例在序列带把一句字幕 + SRT 走完整条交付链，点「保存字幕文件」拿到的文件名是 `AVE-xxxx.srt`、内容是 `1\n00:00:00,000 --> 00:00:01,600\n旁白一句`（默认 0.4s 交叉淡化同样缩短第一段槽位）。白场证据：红/蓝两段各 1 秒、0.4 s 转场，三份预览在重叠中点 0.79 s 的整幅 `YAVG` 分别是 `fadeWhite` 181、`fade` 14、`crossfade` 61，判据（>150 / <30 / 50–72）互斥。扫过型转场证据：红/蓝两段各 1 秒、0.4 s 转场，预览渲染后在重叠中点（0.79 s）量左右外三分之一：`wipe` 与 `slide` 为 41 / 81（左蓝右红，硬边两侧各是纯色），`crossfade` 为 61 / 61（整幅混合），三条方案的差值判据互相排斥。级别证据：同一 2 秒方案写 `outputFrame=320x180` 与 `outputH264Level="41"` 后交付文件 `ffprobe` 的 `level=41`；写 `"11"`（1.1 只能码 396 宏块/帧、3000 宏块/秒，而 320x180@25 是 240 宏块/帧、6000 宏块/秒）时文件被抬到 `level=12`，成片 QA 报告里记 `h264Level={authored:11, signalled:12}`；`"43"`（不存在的级别）与「纯音频 + 级别」两例在 `submit_plan` 被拒。Chromium 用例选 4.1 后摘要出现 `级别 4.1`、切回自动消失、纯音频时下拉禁用。像素比证据：同一 2 秒方案写 `outputFrame=320x180` 与 `outputPixelAspect=4/3` 后走完整条交付链，交付文件 `ffprobe` 仍是 `320x180`，但 `sample_aspect_ratio=4:3`、`display_aspect_ratio=64:27`；不写该字段的对照为 `1:1`，说明变动来自这个字段而不是尺寸；两份都全片 `-xerror` 解码无错。比值 9:1 / 1:9 与「纯音频 + 像素比」三例在 `submit_plan` 被拒。Chromium 用例选 4:3 后摘要出现 `像素比 4:3`、切回方形消失，切纯音频时下拉禁用。音频曲线证据：两份 1 秒素材（红/440 Hz、蓝/660 Hz）各取 1 秒加 0.4 s 交叉淡化走完整条交付链，`astats` 实测重叠窗口中点 `constantPower` 与单段参考差 < 0.7 dB、`constantGain` 比参考低 2 dB 以上，两者相差 > 2 dB；两份文件全片 `-xerror` 解码无错。声道折叠证据：一份左声道满幅 440 Hz、右声道静音的立体声素材取 2 秒交付，不写字段的文件 `channels=2` 且 0.2 s 之后峰值 0.0 dB，写 `outputAudioChannels="mono"` 的文件 `channels=1` 且峰值 −6.2 dB（`0.5·(L+R)`；功率和会落在 −3 dB），写 `"stereo"` 的仍是 2 声道 0.0 dB；同一方案再加 `outputLufs=−14` 时唯一一趟同时折叠+增益，交付文件 `channels=1` 且 `ebur128` 实测 −14.0 LUFS；四份文件都全片 `-xerror` 解码无错，两份带折叠的交付在 QA 报告里留 `audioChannels={authored:1,delivered:1}` 与 `{authored:2,delivered:2}`。全帧内方案同样走完三级审批：交付文件 50 帧里 50 帧的 `key_frame` 都是 1（`ffprobe -skip_frame nokey` 列出 50 个时间戳），而长 GOP 的对照只有片头一个；「全帧内 + 关键帧间隔」与「全帧内 + 纯音频」两例都在 `submit_plan` 被拒。Chromium 用例勾上「全帧内」后摘要出现 `全帧内（每帧关键帧）`、关键帧档位复位为默认且其余选项带 `disabled`，取消勾选后摘要消失。同一段 640x360 噪声素材（CRF 18 的源，任何恒质量编码器都无法把它压小）取 2 秒走完整条交付链：写 `outputMaxBitrateKbps="500"` 的交付文件画面码率实测 < 1.2 Mbps（含封装开销），而同一方案不写上限时 > 4 倍于此——上限确实压住了最坏情况；两份文件都是 50 帧、全片 `-xerror` 解码无错。同一 2 秒方案写 `outputKeyframeDistance="10"` 后走完三级审批，交付文件的关键帧用 `ffprobe -skip_frame nokey` 实测恰为 0/0.4/0.8/1.2/1.6s（5 个），而素材在 1.0s 有一处硬切——`-sc_threshold 0` 确实没有让它多出一个 IDR；不写该字段的对照成片不落在这个栅格上（首帧仍是 0、总数 < 5），所以「缺省不改编码」与「写了才等距」两条都被观测到。`"0"`、`"601"`、`outputMedia="audio"` 三例都在 `submit_plan` 被拒。Chromium 用例在交付行把「关键帧」选到每 1 秒后摘要出现「关键帧 每 1 秒」、切回默认后消失；切到纯音频交付时摘要消失、档位复位为默认、其余选项带 `disabled`。同一 2 秒方案写 `outputLufs=−14` 后：预览实测 −18.8 LUFS / 真峰 −17.6 dBFS（没被动过），交付文件 −14.0 LUFS / 真峰 −12.7 dBFS（+4.8 dB 线性增益，落在 −1 dBTP 上限之下），`ffprobe` 仍是 50 帧 / 2.0s、视听流齐全、全片解码无错；`outputLufs=+14` 与 `−3` 与「`includeAudio=false` + 响度」三例都在 `submit_plan` 被拒；同一方案在有/无烧录两次渲染后逐帧相减，底部小号 cue 所在下三分之一的 `YMAX` 比无字形区域高一个数量级、顶部三分之一只有编码舍入噪声，第二条上置大号 cue 则相反且下三分之一恢复干净，成片不含字幕流）、`packages/domain/test/domain.test.ts` 的栅格/转场拒绝用例（含 metadata 带 `style` 被拒）、`services/daemon/test/caption-ass.test.ts` 的 ASS 样式/对齐/时间戳/转义用例与 `services/daemon/test/workbench.e2e.test.ts` 的 Chromium 序列编辑、交叉淡化开关与烧录位置/字号控件链路验证。

### 3.4 OTIO/EDL 的定位

OTIO 可作为交换导出，`ExternalReference` 指向只读资产 URI，生成参数、CAS 和 mask lineage 放命名空间 metadata + sidecar manifest。CMX3600 不支持本项目的全部多轨/effects/复杂 speed 语义，只作有损 interchange；重新导入必须新建 Revision 并显示 diff。

## 4. Proxy、CAS 与 mask lineage

### 4.1 内容寻址

所有 BlobRef 含 `sha256/bytes/mediaType`。写入采用临时文件 → 完整 flush/hash 校验 → 原子 rename；输出文件自身 hash 与派生缓存键不同。Job lease 和 Revision pin 住引用，GC 只回收未 pin 对象。

缓存键包含：

`schema + canonical op/params + sorted input hashes + PTS-map hash + mask lineage root + model/weights/runtime digest + color/time policy + seed`

相同 seed 不承诺跨 GPU bitwise 一致；不同运行环境 digest 不共享“确定一致”的缓存结论。

### 4.2 MaskRevision 与 DerivedMask

原始多对象/二值 mask 永久保留，包含：

- `maskRevisionId/parentIds/shotId/objectId`；
- 源 presentation index hash、尺寸、旋转、SAR 坐标空间；
- 点击/框选/人工修正事件；
- 引擎版本、权重 digest、rawLabelMask、审批人。

union、dilate、feather、resize、VACE 灰化/白黑化和采样丢帧都生成 DerivedMask，不覆盖人工修正。VACE 预处理后的 mask 必须与模型工作视频同形状、同采样映射。

## 5. SAM2 交互跟踪

每个镜头创建独立 `SAM2VideoPredictor` state。持久检查点保存源帧索引、prompts/correction log、模型 digest 和已输出 mask；`inference_state` 中的帧、对象映射和 memory features 视为易失执行上下文。

首版不序列化整个 predictor 字典作为稳定跨版本格式。崩溃后从 prompts/corrections 重放或重跑该镜头；最后一张 mask 不能被称为完整跟踪状态。遮挡、出画/重现、身份切换或镜头边界要求用户追加提示或拆分。

## 6. VACE 短镜头节点

### 6.1 输入与输出事实

- `src_video`：保留区为真实像素，待生成区灰值 127。
- `src_mask`：白色生成、黑色保留，与工作视频形状一致。
- `src_ref_images`：已审批参考图，不等于任意数量关键帧的硬约束。
- Wan 默认 81 帧且要求 `4n+1`；官方长视频策略是约 5 秒分段和 `firstclip` 延续。
- 官方脚本写无声 `out_video.mp4` 及预处理输入；没有源音频/字幕/时间线合成。

### 6.2 执行步骤

1. 固定 `approvedRevisionHash`，按源 PTS 切镜头，生成源帧↔模型样本映射。
2. 转到固定 SDR/BT.709、尺寸和 CFR；保存全部转换参数与 hash。
3. 执行 SAM2 prompts/corrections，形成已审批 MaskRevision，再派生 VACE mask。
4. 提交原 prompt、已审批参考图、seed、steps、frame_num、sample_fps 和预处理资产。
5. 保存 VACE 输出、实际输入、stdout/stderr、代码/权重/runtime digest 和资源指标。
6. 用 ffprobe 实测输出帧数/fps/时长，不能采用请求值作为结果事实。
7. 依据 SamplingMap 放回时间线；局部编辑在编码前从确定性源渲染恢复保护区，feather 明确属于编辑区。
8. 从 EditGraph 重接音频/字幕，完成色彩与编码，运行 clip + 全片 QA；人工批准后才生成新 Revision。

### 6.3 失败回退

`诊断同参数失败 → 有限的新 seed → 缩小语义/编辑区域（需新审批）→ 缩短段并增加已审批锚点 → 首/尾帧分段 → 确定性替代或人工`

每次回退产生新 Revision 和原因码。禁止静默丢 mask/锚帧、自动扩大区域、源片冒充生成、Agent 降低 QA 或沿用旧审批。

## 7. Worker 执行、取消与恢复

Scheduler 独占 SQLite 状态迁移，Worker 只接收 TaskLease。`WorkerHello` 声明协议、操作白名单、模型 digest、设备、最大已验证尺寸/帧数和 FFmpeg build hash；Scheduler 不分配未声明能力。

每次 lease 增加 `leaseEpoch`，心跳只续租不证明结果正确。progress 以 `seq` 去重；complete/checkpoint 至少一次投递，daemon 幂等提交并拒绝 stale epoch。Worker 输出先进入临时 CAS，daemon 验证 hash/manifest/approvedRevisionHash 后在一个 DB 事务中提交节点和 artifact。

| 阶段 | 恢复点 | 不承诺 |
| --- | --- | --- |
| probe/proxy/镜头 | 不可变派生 artifact | 写回源片 |
| SAM2 | prompts/corrections + 已输出 mask | 完整 memory state 可移植 |
| 关键帧 | 已审批图像与参数 | 未审批图进入最终版 |
| VACE preprocess | src_video/src_mask/ref_images | 预处理等于生成完成 |
| VACE sampling | 完整短镜头输出 | mid-diffusion checkpoint |
| 合成/编码 | 原子短 clip、最终完整输出 | 任意 GOP/filter 内部续跑 |
| QA | 绑定 subject hash 的报告 | 旧 Revision 报告复用 |

取消先写 `cancel_requested`，发送带 epoch 的取消，grace period 后终止独立进程组。首版 VACE 未完成短镜头从头重跑；“暂停”是释放 Worker 并重新排队，不是冻结 CUDA 上下文。

## 7.1 确定性分析与渲染配方（FFmpeg 路径，已本地实现）

- 导入即自动跑只读 analysis job（按 asset+hash 去重）：全帧 `lavfi.scene_score` 切点（阈值 0.3、最小间隔 0.5s、≥64 条、按源平均帧率整帧对齐，artifact `video.scene-cuts/v1`）+ 首音轨 8kHz mono PCM 每 100ms RMS 波形（≤120s，artifact `video.waveform/v1`）；Python 采样为 best-effort，无 python 也能完成。
- 渲染时记录 `renderRecipeHash`（完整 ffmpeg argv、临时/输出路径脱敏后 SHA-256），写入 QA 报告与 export manifest；同一方案两次渲染 candidate SHA-256 一致（已实测）。
- `video.v1.preview_frames` 为候选渲染生成 ≤36 格确定性故事板（定时采样+tile，几何经 ffprobe 校验，CAS 内哈希后引用）。
- QA 报告含 `audioLoudness`（volumedetect mean/max dB）、ffmpegBuildHash、probe；QA 失败时错误带 ffmpeg stderr 尾部（800 字符）。

## 8. 色彩与硬件边界

生成 MVP 固定 SDR/BT.709 工作空间。`setparams` 只改标签，真正像素转换用 colorspace 等滤镜。HDR 确定性剪辑、HDR 生成、HDR→SDR tone map 和往返一致性分别验收。

每个平台锁定 FFmpeg/ffprobe 构建，保存 SHA-256、configure、对应源码和第三方许可。运行时探测 buildconf、decoder、encoder、filter、hwaccel 和实际硬件帧路径；硬件失败可软件回退，但不能静默改变 codec、色彩或帧率策略。

## 9. QA 门

| 门 | 机器检查 | 人工/实验检查 |
| --- | --- | --- |
| G0 导入 | hash、probe、流、presentation index、色彩/旋转/SAR、源只读 | 未知/损坏流处理 |
| G1 执行前 | Revision、区间、TimeMap、流映射、mask 坐标/PTS、模型许可/digest、grant | 计划/mask/锚帧审批 |
| G2 生成 clip | 全解码、实际帧数/fps/时长、manifest/hash、空帧、SamplingMap | 语义、身份、关键帧符合度 |
| G3 合成前 | 编码前保护区像素一致、尺寸/色彩一致、段无重叠/遗漏 | 边缘、闪烁、遮挡、跨段持久性 |
| G4 最终文件 | 全片音视频解码、PTS、时长/sample 数、音画偏移、流/字幕/色彩 | 最终观看、唇同步、文字/品牌 |
| G5 发布 | 硬检查通过，报告绑定 output hash/Revision | 生成内容最终批准 |

编码后 mask 外比较使用同 Revision、同编码器、生成 clip 换回源 clip 的 baseline，区分有损编码噪声和真实越界。black/freeze/silence detect 只作有上下文告警。VMAF 只用于同源编码对照，不衡量生成语义。

光流 warp error、邻帧 LPIPS、身份 embedding、VLM 语义和唇同步阈值需要人工标注集标定；未标定前只报告，不自动放行。所有阈值来自统一 `thresholdsVersion`，Worker 不得自带另一套放行标准。

## 10. 资源准入与 MVP

调度估算按设备×模型×分辨率×帧数×steps 建冷/热 benchmark，记录 p50/p95、模型加载、mask、生成、合成、编码、QA、峰值 RAM/VRAM、磁盘和重试。长视频段数为：

$$N_{\text{seg}}=\begin{cases}1,&D\le L\\\left\lceil\frac{D-O}{L-O}\right\rceil,&D>L\end{cases}$$

其中 $L$ 为实测模型段长、$O<L$ 为重叠。VRAM 由权重、文本编码器、activation、临时张量、CUDA context 和 allocator 共同决定，不能由 1.3B 参数量直接推断。磁盘准入包含 pinned、raw、encoded、model temp、final、retry 和 reserve；默认每 GPU 一个生成 Worker。

首版仅实验 Wan2.1-VACE-1.3B、480p、短段、`4n+1`。14B、LTX、I2VEdit、ProPainter 不进入生产依赖；无兼容 GPU 时确定性编辑照常可用，生成能力显示未配置/不兼容。
