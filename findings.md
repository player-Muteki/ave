# 不变量与根因索引

> 本文件只记三件事：**什么是不可破的约定**、**它为什么必须是这样**（真正踩过的根因）、**谁钉住它**（测试文件 + 用例名）。架构与契约讲解见 [demo/04-media-pipeline.md](demo/04-media-pipeline.md)，跨端契约见 [demo/06-interfaces.md](demo/06-interfaces.md)，当前状态见 [progress.md](progress.md)，证据分级见 [ROADMAP.md](ROADMAP.md)，上游版本锁定见 [research/upstream.json](research/upstream.json)。
>
> 写法：一次迭代只有一条不变量进表；证据写「文件 + 用例名」，不写行号、不复述像素数字、不写"我做了什么"。实施叙述属于提交信息，实施细节属于代码；这里只留**不能重新推导出来的东西**。
>
> 测试布局：daemon 端到端用例已按能力拆到 `services/daemon/test/e2e/`（lifecycle / sequence / transitions / delivery / audio / caption / framing / overlay 各一个文件）。

## 1. 契约

- **EditGraph + Revision 是唯一事实源**，模型计划、`.fcproj`、filtergraph、OTIO、导出视频全是派生产物，任何一条都不能反写。 根因：`agent_settled` 不等于任务完成，模型没有 approve/apply/render 工具；把计划当事实就等于"对话中断 = 任务丢失"。
  - 证据：`packages/contracts/test/contracts.test.ts`「validates all 196 frozen R0 wire fixtures」；`services/daemon/test/e2e/lifecycle.e2e.test.ts`「runs complete upload -> analyze -> plan -> approve -> preview -> final -> export -> verify & decode loop」。
- **时间是 `{num,den}` 有理数、区间半开**；禁止浮点秒，也禁止用 `seconds × avg_frame_rate` 当执行事实。 根因：用平均帧率反推 VFR 源帧必然错位；一次浮点就会让"整帧对齐"在界面与渲染器上分裂成两套结果。
  - 证据：`packages/domain/test/domain.test.ts`「performs exact rational arithmetic and analysis rate clamping」；`apps/web/test/web-workbench.test.ts`「preserves decimal seconds without floating-point conversion」。
- **整条序列只有一个帧栅格**：第一个带恒定帧率的片段，或作者钉住的 `sequenceRate`；每段时长必须落在该栅格整帧上。 根因：`concat` 不会整形帧率（见 §2），栅格有两个来源，成片时长就不再等于方案写的数字。
  - 证据：`packages/domain/test/domain.test.ts`「keeps a concatenated sequence on the first segment's frame grid」；`services/daemon/test/e2e/sequence.e2e.test.ts`「renders a two-segment sequence on the first segment's frame grid across mixed rates」。
- **静帧没有帧率、也没有自己的时长**：`still: true` 由 image2 系列解复用器判定，解复用器自报的帧率被丢弃，停留时长由片段时长决定（默认 5 秒）。 根因：`image2` 的 `25/1` 是默认帧步而不是作者帧率；假装有帧率会让栅格选择、同帧率校验、时长对齐一起走错分支。
  - 证据：`services/daemon/test/e2e/sequence.e2e.test.ts`「holds an imported still picture for its whole segment on the sequence grid」；`apps/web/test/web-workbench.test.ts`「holds a still picture for the still default duration on the sequence grid」。
- **纯静帧序列用共享常量 `STILL_ONLY_SEQUENCE_RATE`（30/1）**，工作台与渲染器读同一个值。 根因：栅格是推导出来的，而幻灯片没有任何片段能提供帧率；参考侧 `SequenceSettings.frame_rate` 永远有值，AVE 必须给"没有可推导栅格"这件事一个名字。
  - 证据：`services/daemon/test/e2e/sequence.e2e.test.ts`「leads with a still on a 30 fps grid and dissolves out of it」。
- **未写的字段不改变输出**：每个新增可选字段缺省时都不写进方案，旧方案的字节与 `renderRecipeHash` 不变。 根因：所有门禁判据都建立在"未写字段 ⇒ 输出不变"上；改缺省等于一次性重写全部旧 fixture 与旧像素判据。
  - 证据：`apps/web/test/web-workbench.test.ts` 各字段的「缺省不写」断言；`services/daemon/test/caption-ass.test.ts`「draws an unstyled cue bottom-centre at the medium tier」。
- **可选字段只在作者明确要求时写，省略即默认**。 根因：模型会把 `outputQuality: "standard"`、`outputScaling` 当默认值写满每个方案，交付档位就再也回不到"不写"。
  - 证据：`services/planner-worker/test/planner-worker.test.ts`「teaches every plan knob the wire schema carries, so the planner cannot silently fall behind」（断言提示词里有「省略即默认」）；`services/planner-worker/test/prompt-drift.test.ts`「names every member of every enum the plan carries」（枚举成员级漂移）。
- **一个语义只有一个归属**：`reverse`/`frameHold` 只写在 trim 上，写在 `transformOperations`/`audioOperations` 上显式拒绝。 根因：渲染器只读 trim 的旗标，写错地方等于静默失效；同一个决定有两个归属，两个来源迟早分叉。
  - 证据：`packages/domain/test/domain.test.ts`（audio 操作带 `reverse`、transform 带 `frameHold` 均被拒）。
- **互斥即拒绝，不替作者挑一个**：全帧内 + 关键帧间隔、纯音频 + 声道/级别/像素比/关键帧/码率上限、`includeAudio=false` + 响度/声道、`outputMedia=audio` + `includeAudio=false`、有侧车却没 cue。 根因：交付字段的合同是"写了就发生"；参考侧 `h264_intra_only` 静默忽略间隔，这是全仓唯一刻意不照抄的一处——静默丢掉一个相反要求，文件就和方案对不上。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「keys every frame of an all-intra delivery and nothing else」；`packages/domain/test/domain.test.ts`（各组合的拒绝文案）。
- **形状校验在 zod，语义校验在 `validateEditPlanSemantics`，两处都要有**。 根因：已批准方案会从数据库读回来，不一定再过 RPC；只靠 zod 会漏掉跨字段语义（如"转场不得长于任一侧片段"）。
  - 证据：`packages/domain/test/domain.test.ts`「validates EditPlan preview profile and summarizes timeline」。
- **契约 bundle 是生成的**：`packages/contracts/src/v1.schema.json` 由 `v1.ts` 生成，本地门禁也要跑同步校验。 根因：bundle 落后于源码时只有 CI 会发现；漂移的 schema 会让严格 Provider 与 daemon 各说一套。
  - 证据：`python3 scripts/check_project.py`（内含 `generate-schema.mjs` 的同步校验）。
- **像素比是信号不是尺寸**：`outputPixelAspect` 只改 `setsar`，采样尺寸一点不动；预览始终方形像素。 根因：按 PAR 自动改宽度等于重采样，是另一件事；参考侧对不可信输入回落方形，而方案里的字段是作者写的，写错就该被看见。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「signals the authored pixel aspect without touching a pixel of the frame」。

## 2. 渲染

- **各段先 `fps=<栅格>` 再 `concat`**，输出用 `-r`/`-enc_time_base` 钉到栅格。 根因：`concat` 原样带上各输入帧率；混帧率两段拼接会让成片多出帧、时长偏离声明值，QA 的"时长 = 方案时长"直接失败。
  - 证据：`services/daemon/test/e2e/sequence.e2e.test.ts`「renders a two-segment sequence on the first segment's frame grid across mixed rates」。
- **每段结尾 `settb=<序列时基>`**，转场轨内部的成对 `concat` 也要补。 根因：`concat` 把输出重基到 1/1000000，而下一段的 `setpts` 保留源时基，`xfade` 会因两个输入 timebase 不同直接拒绝配置。此前"所有剪辑点都有转场"时第一个 `xfade` 的左输入是裸段，恰好躲过这个坑——所以只有混合硬切与转场才会炸。
  - 证据：`services/daemon/test/e2e/transitions.e2e.test.ts`「mixes a dissolve at one cut with a hard cut at the next」。
- **变速段必定补一格 `fps=<栅格>`**。 根因：`setpts` 压密的时间戳不重采样，编码器只能猜该丢哪一帧，"时长 = 方案时长"就失败（第一版正是这么挂的）。
  - 证据：`services/daemon/test/e2e/sequence.e2e.test.ts`「plays a segment at speed, proven by the colours it reaches」。
- **叠加片段不能用 `setpts` 推后**：v2 起点用 `tpad=start_duration=…:start_mode=add:color=black@0.0` 补透明帧 + `format=yuva420p`，`overlay=…:eof_action=pass`。 根因：`overlay` 的第二输入迟到时 framesync 会憋住主轨帧，输出时间轴整体错位；补透明帧让起点不影响落点。
  - 证据：`services/daemon/test/e2e/overlay.e2e.test.ts`「composites a v2 overlay at its corner offsets and ramps its alpha at the edges」。
- **v2 的淡入是 alpha，不是压黑**：同一对 `fadeIn/fadeOut` 按轨道解释（v1 `fade`，v2 `fade=…:alpha=1`）。 根因：压黑用在角标上会先出现一块黑方框再变白——不透明度不是亮度。
  - 证据：`services/daemon/test/e2e/overlay.e2e.test.ts`「composites a v2 overlay at its corner offsets and ramps its alpha at the edges」；`apps/web/test/web-workbench.test.ts`（长度夹进叠加片段自己的断言）。
- **静帧用 `-loop 1 -framerate <栅格> -t <窗口+1s>` 铺成一段**再走普通 trim；静帧为主的序列 `settb` 用栅格自身时基。 根因：图片解复用器自报 1/25，与 30fps 栅格混用会让 `xfade` 撞上两个时基；`-t` 多给 1 秒才盖得住窗口边界。
  - 证据：`services/daemon/test/e2e/sequence.e2e.test.ts`「leads with a still on a 30 fps grid and dissolves out of it」。
- **静帧没有音轨，混音用 `anullsrc` 补齐**，所以静帧既能淡入淡出也能参与交叉淡化。 根因：`acrossfade`/`fade` 需要完整的节目音频；补静音比拒绝更接近作者意图。
  - 证据：`services/daemon/test/e2e/sequence.e2e.test.ts`「leads with a still on a 30 fps grid and dissolves out of it」。
- **定格 = 切一帧再复读**：`trim=start=H:duration=1/fps` 后 `tpad=stop_mode=clone:stop_duration=<record−1/fps>`，尾长用有理数相减。 根因：QA 拿成片流时长与方案区间逐样本比对，短一帧就全线失败；尾长用四舍五入的小数必错。
  - 证据：`services/daemon/test/e2e/sequence.e2e.test.ts`「freezes a segment on the frame the plan holds, while its sound plays on」。
- **倒放的链序是 `trim → reverse → setpts/speed`，声音是 `atrim → areverse → atempo`**；参考侧那个 `−1` tick 不需要移植。 根因：顺序反了就是"先变速再倒放"，得到另一个结果；FFmpeg 的 `reverse` 缓冲后自己重新打时间戳，窗口仍左闭右开。
  - 证据：`services/daemon/test/e2e/sequence.e2e.test.ts`「plays one segment forwards and the next backwards, proven by the colours they reach」。
- **逐段画幅是居中最大偶数框 + 四分之一转**；源比例已匹配时不发 `crop`。 根因：4:2:0 下 `crop` 宽高为奇会被编码器拒绝（偏移可以为奇，只有采样数必须为偶）；无意义的 `crop` 会让哈希漂移。
  - 证据：`services/daemon/test/e2e/framing.e2e.test.ts`「crops one sequence clip to a portrait frame and pillarboxes only that clip」。
- **交付铺满是三种而不是一种**：`deliveryScalingFilter` 产出 `decrease,pad` / `increase,crop` / `scale`，三者都收在 `setsar` 上，预览与成片共用同一函数。 根因：审片代理和交付文件的"装法"必须一致，否则批的是另一种取景。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「fills the delivery frame when the plan asks for scaleToFill instead of letterboxing」。
- **交付帧率在成片最后重采样一次**：`deliveryRate = outputRate ?? gridRate`，各段仍按栅格拼接，整条成片在字幕烧录之后、编码之前过 `fps=<交付率>`。 根因：`concat` 要求同率，逐段改交付率会让拼接失败；整条重采样只改采样密度，不动剪辑点。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「encodes the file at the authored delivery rate without moving a cut」。
- **关键帧等距要关场景切换**：`-g N -keyint_min N -sc_threshold 0`，只作用于成片。 根因：只给 `-g` 时场景切换检测会在硬切处补一个额外 IDR，"等距"就是谎话；给预览加限制则会让按代理标定的像素判据一起抖。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「spaces the key frames of the delivery at the authored interval」「leaves the encoder's own key frame spacing when no interval is asked for」。
- **全帧内就是 `-g 1 -keyint_min 1 -sc_threshold 0`**，与关键帧间隔互斥。 根因：同一维度的另一种极端；两条相反要求同时写只能拒绝。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「keys every frame of an all-intra delivery and nothing else」。
- **H.264 级别写低了要抬到能装下的最低级别**：`-level:v` 取 `max(作者写的, minimumH264Level(w,h,fps))`，抬升必须被记下来。 根因：级别是文件对解码器的承诺，写低了播放器会照着装不下的规格去解；不记录 `{authored, signalled}` 就等于文件与方案对不上。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「declares the authored H.264 level and raises one the picture outgrows」。
- **纯音频交付不构造画面图**，只留混音进 MPEG-4。 根因：FFmpeg 对"有输出未连接"的 filtergraph 直接退出，硬留着画面链只会把整次渲染搞死。
  - 证据：`services/daemon/test/e2e/audio.e2e.test.ts`「delivers an audio-only file end to end, with a video proxy still reviewed」。
- **码率上限是恒质量之上的天花板**：`-maxrate Nk -bufsize 2Nk` 追加在 `-crf` 之后，只作用于成片。 根因：恒定质量没有上界，一段噪声或快速摇镜能把上传限额顶穿；上限是预算旋钮，不是画质旋钮。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「caps the delivered picture at the authored bitrate」。

## 3. 音频

- **音频有自己的 sample clock**：trim/offset/gain/crossfade/resample/channel layout 与期望 sample 数逐项写进方案，不用 `-shortest` 掩盖同步误差。 根因：`-shortest` 在最短流结束，既可能截音频也可能截视频；用时长"看起来对"换同步是假修复。
  - 证据：`packages/domain/test/domain.test.ts`「validates EditPlan preview profile and summarizes timeline」。
- **混合节目末尾 `apad,atrim=duration=<成片时长>`**。 根因：硬切 `concat` 后接 `acrossfade`，编码出的音频比方案短几个采样（AAC priming 与滤镜内部分配的舍入），而 QA 比的是"时长 × 时基 = 方案时长"。
  - 证据：`services/daemon/test/e2e/transitions.e2e.test.ts`「mixes a dissolve at one cut with a hard cut at the next」。
- **音轨推子与静音是混合之后的一层**，不折叠进片段增益。 根因：把音轨静音铺成"每段都 mute"，之后单独解除某个片段的静音就会把音轨刻意压掉的音频放回来；反过来把片段增益折进推子会丢掉逐段变化。
  - 证据：`services/daemon/test/e2e/audio.e2e.test.ts`「applies the A1 strip once to the mixed program: a −12 dB fader and a mute」。
- **增益/静音要求该段恰好一条音频流，淡变不需要**。 根因：增益要有确定的作用对象；淡变对无声片段本来就没有声音可淡，为它报错只会逼用户补一条静音轨。
  - 证据：`services/daemon/test/e2e/audio.e2e.test.ts`「mutes one sequence clip's audio while the other segment keeps its level」；`services/daemon/test/e2e/overlay.e2e.test.ts`「fades one clip's picture and sound in and out on the approved lengths」。
- **交叉淡化的增益曲线有名字**：`constantGain → tri`（默认，不写即此）、`constantPower → qsin`；`exp` 不开放。 根因：线性幅度交叉在剪辑点掉约 3 dB（不相干素材的功率和），等功率守住电平；FFmpeg 的 `exp` 曲线实测近乎静音，与"指数淡出"不是同一件事，宁可不开也不给一个名不副实的档。
  - 证据：`services/daemon/test/e2e/transitions.e2e.test.ts`「holds the sound level through a crossfade when the curve is equal-power」。
- **响度是"先测后乘"，不是动态压缩**：只认 `ebur128` 的 `Summary:`，用固定增益、−1 dBTP 上限压住就如实记 `cappedByPeak`。 根因：`loudnorm` 是动态归一，会把混音重新压一遍；`ebur128` 每帧也打一行进度 `I:`，取第一处会把静音当成极低响度从而要一个巨大增益；AAC 重编码补 priming 帧，所以用 `atrim=end_sample` 把采样数钉回。
  - 证据：`services/daemon/test/e2e/audio.e2e.test.ts`「normalizes the delivery to the authored loudness and leaves the preview alone」。
- **声道折叠用显式 `pan`，系数是 `0.5·(L+R)`**，且响度测的是折叠之后的信号。 根因：`-ac 1`/`aformat=channel_layouts=mono` 在这台 FFmpeg 上是丢右声道而不是求和（单边有声的素材会凭空响 6 dB）；算术平均与 −3 dB 功率和也差 3 dB。
  - 证据：`services/daemon/test/e2e/audio.e2e.test.ts`「folds the delivered sound to the authored channel count」。
- **"没有音轨"与"音轨静音"是两件事**：`includeAudio=false` 连解码路径都没有，QA 的期望流数随之变成只有视频。 根因：静音轨仍占字节、仍出现在播放器音轨列表里、仍被平台当有声内容处理。
  - 证据：`services/daemon/test/e2e/audio.e2e.test.ts`「delivers a file without a sound track when the plan asks for one」。

## 4. 字幕

- **cue 属于成片时间轴，不是片段属性**：`range` 自由，同一 clip 可有多条 cue、可以跨剪辑点；只要求有序且互不重叠。 根因：cue 若挂在片段上，重排或切开就丢锚点；而"一个 4 秒镜头两句台词"和"一句话跨过剪辑点"本来就是 cue 列表的自然结果。
  - 证据：`services/daemon/test/e2e/caption.e2e.test.ts`「carries several cues per shot and a cue that runs across the cut」。
- **字幕时钟是"各段之和 − 实际转场之和"**，绝不是 `recordRange`。 根因：淡化在剪辑点回卷，第 i 段之后整体前移；用记录时间排会让跨淡化点的 cue 落到片尾之外。
  - 证据：`services/daemon/test/e2e/caption.e2e.test.ts`「carries per-clip captions as a mov_text sidecar timed in program order」。
- **烧录走自生成 ASS + 固定 `PlayResY`**，不用 `subtitles` 的 `force_style`。 根因：`force_style` 是 filter 实例级参数，无法逐 cue 变化；libass 按"成片高度 / PlayResY"缩放字号与边距，固定脚本空间是"同一方案在预览与成片字形占比一致"的唯一办法。
  - 证据：`services/daemon/test/caption-ass.test.ts`「declares the fixed 288-line script space that keeps text proportional at any resolution」「gives each anchor/size pair its own style and alignment」。
- **描边与底色在 ASS 里互斥**：libass 只有一个 `BorderStyle`（1 描字边、3 画底框）。 根因：开底框时 `Outline` 变成框边宽，所以美术上想要的"文字描边 + 底色"两者不能同时存在；`none` 也要给一个最小框宽才算一圈可读的条。
  - 证据：`services/daemon/test/caption-ass.test.ts`「draws a 75 % black box behind the line when the style asks for one」。
- **样式名是去重 key，也是 trace 名**；默认组合必须与旧脚本逐字节相同，只有非默认项才进名字。 根因：旧 recipe 哈希与旧像素用例都钉在默认样式行上，改名字等于把一批回归判据一起作废。
  - 证据：`services/daemon/test/caption-ass.test.ts`「names styles deterministically for tracing」「reuses one style when cues share a style, in cue order」。
- **`style` 只对烧录合法**，`metadata` 带样式直接拒绝。 根因：侧车字幕的样式由播放器决定，承诺一个渲染器永远不会画的样子就是撒谎。
  - 证据：`packages/domain/test/domain.test.ts`（metadata 带 `style` 被拒）。
- **时间戳只取整一次**。 根因：两处各自四舍五入会产出 `,1000` 这类非法字段（角标边界是 999 与 1000 之间）。
  - 证据：`services/daemon/test/caption-ass.test.ts`「rounds centiseconds once so a cue end never reads 1.100 s」；`services/daemon/test/caption-text.test.ts`「rounds the whole instant once, so a cue never emits a 1000 ms field」。
- **侧车是交付的第二个文件**：`outputCaptionSidecar` 走交付时钟（`outputRange` 平移并裁剪 cue），清单记 `captionSidecar = { format, blob }`；侧车与 `metadata` 不互斥。 根因：字幕不需要画面，所以"纯音频 + cue + 侧车"（播客配逐字稿）必须合法；把它塞进容器又退化成 `metadata` 模式，而用户要的是一个文件。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「delivers the cue list as its own caption file, timed on the delivered slice」；`services/daemon/test/caption-text.test.ts`「rebases and crops a cue to the delivered slice」。
- **审片代理不带字幕轨**，所以候选检查必须能说"这个文件不该有字幕流"。 根因：代理只 map 视频与音频，而候选检查按计划里的 cue 数期望流数，于是**任何合法的带字幕成片都可能过不了代理的 QA**；这条路径当时没有用例走过，第一次撞上就是一个"正确却报错"的假红。
  - 证据：`services/daemon/test/e2e/caption.e2e.test.ts` 的代理断言；`services/daemon/test/workbench.e2e.test.ts`「delivers the caption list as a .srt next to the media from the band」。

## 5. 交付

- **三级审批：preview → final → export**，每级一个 `ApprovalRequest`，批准时以 `startJob` 起对应作业，`JobSnapshot.approvalId` 把审批与执行配对。 根因：界面不该有自己的交付状态机；审批与作业靠 id 关联，才不会把"批准了 A、跑了 B"变成可能。
  - 证据：`apps/web/test/web-workbench.test.ts`「derives the delivery chain from approvals and the jobs they started」；`services/daemon/test/workbench.e2e.test.ts`「delivers the cut end to end: preview, final, export, and a saved file」。
- **预览作业永远停在 `awaiting_review`**；"这一级已就绪"的判据是"下一级审批已被批准"。 根因：按"本作业是否完成"判定，界面会永远催人审片。
  - 证据：`apps/web/test/web-workbench.test.ts`「derives the delivery chain from approvals and the jobs they started」。
- **导出不重编码**：`deliverExport` 原样打包审阅过的成片字节，扩展名按 `mediaType` 选。 根因：审片人批的就是这一版像素；重编码等于交付一个没被批过的文件。
  - 证据：`services/daemon/test/workbench.e2e.test.ts`「delivers the cut end to end: preview, final, export, and a saved file」。
- **交付区间是在程序拼完之后裁一刀**：`[vcat]` 与混好的 `[aprogram]` 各 `trim/atrim` 并重建时间戳，QA 的期望时长改为区间时长，字幕随区间平移裁剪。 根因："节目时长"与"交付时长"若各记一处，QA、字幕与界面必然算出三个答案；区间只做形状与边界校验，是否越界由节目时长保证。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「delivers only the authored slice of the program, moving the captions with it」。
- **交付区间的优先级是三层：手填 ?? In/Out 标记 ?? 全长**，出点含当帧（+1 帧），只标一头也成立。 根因：少加那一帧，用户标出的"最后一帧"永远不会出现在成片里；参考侧越界会夹成一帧，而 AVE 的两个标记是按任意顺序按下的按钮，夹成 1 帧会被读成"按钮没反应"，所以要明确拒绝。
  - 证据：`apps/web/test/web-workbench.test.ts`「lays sequence clips on one frame grid and builds a dense multi-segment plan」。
- **画质档位进方案（CRF），预览固定不变**。 根因：画质要进 `renderRecipeHash`，"同方案 + 同档位 = 同字节"才成立；预览是审片人批的那一版像素，不随档位波动。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「encodes the final render at the authored quality tier」。
- **交付旋钮只作用于成片，预览永远按原样**（关键帧、全帧内、级别、像素比、码率上限、交付帧率、声道、响度、侧车、纯音频）。 根因：审片代理是廉价代理，改它会让一批按它标定的像素判据一起动，而且批的正是它。
  - 证据：`services/daemon/test/e2e/audio.e2e.test.ts`「normalizes the delivery to the authored loudness and leaves the preview alone」；`services/daemon/test/e2e/delivery.e2e.test.ts` 各「预览不加」断言。
- **交付可审计**：QA 报告记录实际值（`renderRecipeHash`、ffmpeg build hash、`h264Level {authored, signalled}`、`audioChannels {authored, delivered}`、`loudness {...}`），清单记 `captionSidecar`。 根因：抬升、夹紧、上限都会让"方案说 A、文件是 B"；不落证据就等于文件在说谎。
  - 证据：`services/daemon/test/e2e/delivery.e2e.test.ts`「declares the authored H.264 level and raises one the picture outgrows」；`services/daemon/test/e2e/audio.e2e.test.ts`「folds the delivered sound to the authored channel count」。
- **关键帧档位按"交付帧率"而非序列栅格换算**。 根因：契约里这个字段的单位是帧；25p 剪辑 30p 交付时按栅格换算，"每 1 秒"会差 5 帧。
  - 证据：`apps/web/test/web-workbench.test.ts` 的 `keyframeSecondsFor` 与帧换算断言。

## 6. 工作台

- **列表顺序就是记录时间**：`order`/`clipId`/`recordRange` 全部由列表派生，重排只交换槽位。 根因：序列若再有独立排序字段，就有两个真相；派生之后 daemon 无需重算时间线。
  - 证据：`apps/web/test/web-workbench.test.ts`「lays sequence clips on one frame grid and builds a dense multi-segment plan」。
- **时间轴事实只有一份**：整帧取整只发生在 `buildSequenceDraft`/`planSequenceCuts`；界面只做形状与范围校验。 根因：界面一旦自己取整，摘要与渲染器就会报两个数（曾出现界面 0.5s、渲染 0.48s）。
  - 证据：`apps/web/test/web-workbench.test.ts`「records a named undo step per band edit and folds a typed gesture into one」与序列带断言。
- **摘要必须打印夹紧后的值**。 根因：显示"填了什么"而写入"变成了什么"，用户看到的就是一次静默失败。
  - 证据：`apps/web/test/web-workbench.test.ts` 的转场时长/区间摘要断言；`services/daemon/test/workbench.e2e.test.ts`「delivers the caption list as a .srt next to the media from the band」。
- **撤销是内存里的片段列表快照 + 操作者能读的标签**，不改 RPC，也不改写已提交的 Revision。 根因：工程事实源是 Revision + 审批；客户端撤销若改成 daemon undo，就把"已批准的东西"变成了可变量。
  - 证据：`apps/web/test/web-workbench.test.ts`「records a named undo step per band edit and folds a typed gesture into one」。
- **合步条件 = `mergeKey` 相同且栈顶标签相同**；空操作（含仅键序不同）不入栈；新编辑丢弃 redo。 根因：`{ ...clip, x }` 会改变键序，`JSON.stringify` 直接比会把"什么都没改"记成一步；只比 key 又会吞掉两次不同操作。
  - 证据：同上；`services/daemon/test/workbench.e2e.test.ts`「unwinds and reapplies the band's named edits, including the clear that hides the band」。
- **撤销按钮必须挂在时间线工具栏，不能挂在序列带里**。 根因：清空序列会把带本身从 DOM 移除，按钮挂在带里恰好是"最该撤销的那一刻没有撤销键"。
  - 证据：`services/daemon/test/workbench.e2e.test.ts`「unwinds and reapplies the band's named edits, including the clear that hides the band」。
- **锁定是命令级拒绝，理由要留在独立的位置**：`editSequence` 一个判定点覆盖全部片段级操作，拒绝写进 `sequenceLockNotice`。 根因：共用 `sequenceError` 槽会被各 handler 的成功路径清掉；逐个按钮各写一遍锁定判断必然漏。锁是"这条轨上的编辑被拒绝"，不是"不能播/不能导出"。
  - 证据：`services/daemon/test/workbench.e2e.test.ts`「builds a two-clip concatenation in the timeline band and submits it for approval」。
- **画中画的位置数学用合成空间画幅，不是交付画幅**。 根因：`overlay` 发生在 `[vcat]` 之后、成片 `scale/pad` 之前；用交付画幅算偏移，角标会跑到画面外或离边缘很远。
  - 证据：`apps/web/test/web-workbench.test.ts` 的落点断言；`services/daemon/test/e2e/overlay.e2e.test.ts`「composites a v2 overlay at its corner offsets and ramps its alpha at the edges」。
- **控件标签互不为子串**（`getByLabel` 是子串匹配）。 根因："交付速率"与序列带的"帧率"如果同名，测试会命中两个控件——这一条在 e2e 里当场炸过。
  - 证据：`services/daemon/test/workbench.e2e.test.ts`（逐段行与交付行的标签查询）。
- **标记是工作台的会话态，不写进 daemon**。 根因：`mark_in`/`mark_out` 要新字段甚至新 RPC，而 RPC 面固定 63 个；序列带本身就是会话态，标记跟着它走，清空序列时一起清掉。
  - 证据：`apps/web/test/web-workbench.test.ts`「lays sequence clips on one frame grid and builds a dense multi-segment plan」。
- **静帧不提供入点、速度、反向按钮**，只给时长与「静帧」徽标。 根因：静帧没有源时间可读；给一个点了没反应的控件比不给更糟。
  - 证据：`services/daemon/test/workbench.e2e.test.ts`「places an imported still picture for the still default duration, without an in-point」。
- **界面只做形状校验，真实边界交给 daemon**（`get_asset_metadata(requestedTrimRange)`）。 根因：越界窗口应该在事实源那里失败，被界面悄悄夹住会变成"合法但不是我填的数"。
  - 证据：`apps/web/test/web-workbench.test.ts` 的 `sequenceSourceRequest`/`sequenceClipFromResolved` 换算断言。
- **序列带是固定两行布局**。 根因：摘要变长会把动作行挤到片段块上，点击被覆盖（Playwright 点不到）；这是布局缺陷，不是测试缺陷。
  - 证据：`services/daemon/test/workbench.e2e.test.ts`（序列带动作点击）。

## 7. 评测方法

- **证据分三级且互不替代**：代码完成 / 本机验证 / 实机验证；只有实机验证能对外引用。
  - 证据：[ROADMAP.md](ROADMAP.md) 的分级表与 `progress.md` 的状态。
- **每条像素判据都要能互斥**：同一时刻的整幅或分带亮度/电平只落在一个区间里，任何两个 look 或两个不变量不能共用区间。 根因：判据只要重叠，"这个断言通过"就不再证明是这条特性在起作用；先设计互斥带，再写断言。
  - 证据：`services/daemon/test/e2e/transitions.e2e.test.ts`「dips through white for kind=fadeWhite and keeps black a separate look」「sweeps a hard edge across the frame for kind=wipe and kind=slide」。
- **声音判据要选窗口，并跳过开头**：`astats`/`volumedetect` 取参考段与重叠中点，AAC 重编码的起始瞬态（priming）会让开头 0.2 秒读到比真实值高很多的峰值。
  - 证据：`services/daemon/test/e2e/transitions.e2e.test.ts`「holds the sound level through a crossfade when the curve is equal-power」。
- **测试素材自己造，且与时间轴长度严格对应**：黄金样片由 `conformance/r0-baseline/generate_golden_media.py` 生成，无头会话不依赖外部素材与网络。 根因：把四份二进制提交进仓库会让仓库和 CI 缓存变重，而它们重造只要两秒级。
  - 证据：`conformance/r0-baseline/verify_r0_baseline.py`。
- **"确定性"要真是可验证的事实**：四条 ffmpeg 命令带 `-flags +bitexact -fflags +bitexact`。 根因：Matroska 每次写随机 Segment UID、MP4 会带编码器版本字样，不加这两个旗标时同一命令两次的哈希就不同，"确定性"只是文档里的一句话。
  - 证据：`conformance/r0-baseline/generate_golden_media.py`（`BITEXACT`）与 `verify_r0_baseline.py`。
- **资源争用不是不确定性**：样片生成用跨进程文件锁 + 只编一次、其余复制，并逐个校验缓存哈希。 根因：同一生成器被两个 e2e 文件在并行 worker 里各调一次，多路 libx264 同起线程会让 `pthread_create` 失败，表现为**假红**；锁与缓存分开解决"并发崩"与"字节不同"两件事。
  - 证据：`conformance/r0-baseline/generate_golden_media.py`（`LOCK_PATH`/`CACHE_ROOT`）；`services/daemon/test/e2e/` 全量跑。
- **有损编码器只承诺解码等价，不承诺字节相同**：判据看解码后的属性（流、帧数、时长、PTS、字号/字形位置），不 pin 哈希。 根因：pin 哈希等于把"本机 libx264 版本"写进基线，任何 ffmpeg 升级都变红。
  - 证据：`conformance/r0-baseline/verify_r0_baseline.py`（只校验流数与帧率等属性）。
- **阈值必须来自人工标注集**：光流误差、LPIPS、身份 embedding、VLM 语义、唇同步在标定前只报告、不放行，且所有阈值统一出 `thresholdsVersion`。 根因：Worker 自带一套放行标准，等于把"能不能交付"交给模型实现方决定。
  - 证据：`demo/04-media-pipeline.md` §9 的 QA 门定义。
- **不把宿主资源上限当功能回归**：等待可以放宽，判据不能放宽。 根因：真实渲染在并行负载下会超时；把 `awaiting_review` 改成"任务开始"就是把一条判据删了，而把超时从 30s 提到 90s 只是让慢机器有机会跑完。
  - 证据：`services/daemon/test/workbench.e2e.test.ts` 的显式渲染等待与 `vitest.config.ts` 的 `maxWorkers`。

## 8. 参考边界（不能承诺什么）

- **生成能力只有一条生产路径**：Wan2.1-VACE-1.3B、480p、短段、`4n+1`；14B/LTX/I2VEdit/ProPainter 不进首版依赖。无兼容 GPU 时确定性编辑照常可用，生成显示"未配置"。 根因：VACE 官方脚本只产出无声的 `out_video.mp4`，音频/字幕/时间线都要应用自己重接；而 14B 与 I2VEdit 的资源量级（单段 20GB+/100GB 磁盘）不是消费级交付。
  - 证据：`demo/04-media-pipeline.md` §6 与 §10；`research/e08-vace.md`。
- **SAM2 每个镜头独立 state，跨硬切重置**；持久化 prompts/corrections 而不是整个 `inference_state`。 根因：没有稳定的跨版本 state 序列化契约，最后一张 mask 也不等于完整跟踪检查点。
  - 证据：`demo/04-media-pipeline.md` §5。
- **许可分层**：FFmpeg 默认 LGPL、`libx264` 是 GPL、`libvmaf_cuda` 要 `--enable-nonfree`；ProPainter 是 NTU 非商业；VideoRepainter 未见官方代码/权重；FilmCraft 是 MIT OR Apache-2.0 且品牌不属于代码许可。 根因：只记"FFmpeg 版本"不足以合规，每平台要存二进制 hash、configure、对应源码与 NOTICE。
  - 证据：`demo/04-media-pipeline.md` §8 与 [demo/08-delivery.md](demo/08-delivery.md)。
- **FilmCraft 只做被控后端，不拥有项目/审批/CAS/Job**；原生 command catalog 不是严格工具契约（它的 `params` 是给人读的文本）。 根因：它的 MCP 没有目录限制、`job` 是进程内状态、项目内 identity 只是 size+首尾指纹；照搬等于把两套事实源接在一起。固定 commit `ba6fe105`（workspace 0.20.1）实测只开放 CFR 音视频白名单。
  - 证据：[research/e13-filmcraft.md](research/e13-filmcraft.md)；`python3 -I scripts/check_filmcraft_e13.py`。
- **不做的事（都是"做不到就别承诺"）**：HDR 与 tone map 组合往返、任意 VFR 直通、任意中间锚帧严格一致、任意角度旋转（只保证 90° 整数倍）、`-hwaccels` 等于可用硬件、跨 GPU bitwise 一致。 根因：这些能力各自需要新的验收维度，混进"已验证"里会把整张表变成不可信。
  - 证据：`demo/04-media-pipeline.md` §2 的任务路由表与 §8。

## 9. 调研结论（仍然有效的选型依据）

- **关键帧是"创意条件与审批点"，不是信息的唯一来源**：分析阶段读镜头摘要、接触表、少量上下文帧与音频转写，执行阶段才读片段与 mask。 根因：把逐帧图像生成当成完整视频编辑算法，等于既承诺不了时序一致性，也把最贵的一步放在最不该放的位置。
  - 证据：`demo/04-media-pipeline.md` §1 的执行顺序。
- **引擎按任务路由，不让扩散模型承担所有任务**：确定性编辑走时间线与 FFmpeg，对象移除走传统补全，局部语义创作才走关键帧 + 视频传播，全镜头重绘是显式的高成本模式。 根因：每条后端都有自己的时间/流保真边界，混成"一个万能模型"会让"能不能承诺"变成不可回答。
  - 证据：`demo/04-media-pipeline.md` §2 的任务路由表。
- **锚点数量自适应**：运动、遮挡、视角、形变、曝光变化与 QA 失败都会增加锚点，段落内不能靠固定一帧保证效果；镜头边界先由检测器给候选，再人工/agent 校正。 根因：检测器对 dissolve、闪光、快速运动与跨镜头身份无能为力；固定锚点数在真实素材上必然有段落崩。
  - 证据：`demo/04-media-pipeline.md` §6.3 的失败回退链。
- **论文只取思路，不取"已解决"的承诺**：VideoRepainter 的 keyframe-guided inpainting（对称 mask condition、稀疏锚帧 + 重叠子序列）值得复用，但它把自然语言到 mask 的问题留给用户，且未见官方代码/权重；ProPainter 只作非商业 baseline；I2VEdit 与 14B 级模型的资源墙（单段 20GB 显存 / 100GB 磁盘量级）决定了它们不进首版依赖。 根因：论文的定量集是 50 个 DAVIS inpainting 与 20 个自制样本，不能外推到任意真实视频；而"可训练参数只占 2%"不代表推理只需要 2% 资源。
  - 证据：`demo/04-media-pipeline.md` §10 的资源准入。
- **调研期的宿主方案已被取代，不再作为依据**：Pi SDK / Paseo 插件与远程链路的选型讨论已由 ADR 012 的原生架构收敛取代（`legacy/paseo-based` 归档），现行边界见 [docs/adr/0012-native-ave-architecture.md](docs/adr/0012-native-ave-architecture.md) 与 [demo/11-native-migration-plan.md](demo/11-native-migration-plan.md)；上游版本锁定见 [research/upstream.json](research/upstream.json)。 根因：两份"能怎么做"的调研与一份"已这么做"的决策同时存在时，读者会按旧的那份做事。
  - 证据：`python3 scripts/check_native_boundaries.py` 的禁用导入清单。
