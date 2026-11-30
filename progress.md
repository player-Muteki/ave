# 执行与验证记录

## 历史基线记录（2026-11-24 ~ 2026-11-26）

- 已完成 `demo.md`、`demo/01..09`、`findings.md`、参考仓库锁与 Chrome + server/video 审片验证；该阶段 Paseo 覆盖层已归档于 `legacy/paseo-based` 分支与 `legacy-paseo-based` 标签。

## 原生化收敛 R0–R5 执行记录（2026-11-27）

- **P · 架构决策与计划**：新增 [`docs/adr/0012-native-ave-architecture.md`](docs/adr/0012-native-ave-architecture.md) 与 [`demo/11-native-migration-plan.md`](demo/11-native-migration-plan.md)。
- **R0 · 行为基线**：建立 `conformance/r0-baseline/`（196 fixtures、63 RPCs、17 tools、24 error codes、4 黄金样本）。
- **R1 · 原生领域与五仓 SQLite**：实现 `packages/contracts`、`packages/domain`、`storage/cas`、`storage/sqlite` 与 `scripts/check_native_boundaries.py`。
- **R2 · 桌面确定性闭环**：实现 `packages/protocol`、`packages/client-sdk`、`services/daemon`、`apps/web`、`apps/desktop`，通过真实 FFmpeg 导入→裁剪→审批→渲染→QA→导出与 `ffprobe`/全片解码测试。
- **R3 · 原生 Planner**：实现 `services/planner-worker` 替换 Pi SDK，跑通本地 mock strict-schema 模型端到端提交方案、`bash`/越权审批拦截、`abort` 与重启恢复。
- **R4 · 媒体内核与对象编辑**：迁移 11 个 Python 模块至 `services/media-worker/`，接线 `AvePyWorker` 与 `AveMediaWorkerBridge`，通过 `pytest`（核心 7 项）、`inspect_frame`、6 态 FSM、录制适配追帧（含真实 H.264 审片视频编码与 ffprobe 时钟验证）和 VACE 预览提议 E2E。
- **R5 · Android 监督、旧库迁移与切换**：实现 `apps/mobile`、`services/relay/README.md`、`storage/sqlite/src/legacy-migration.ts` 与 `scripts/migrate_legacy_project.mjs`，完成 `legacy/paseo-based` 归档与 `downstream/paseo/` 移除。

## 多片段串联序列迭代（2026-11-30）

- **参考源码**：`filmcraft/crates/project/src/track.rs`（`Track::check`：items 按 start 有序、不重叠、duration > 0；`TrackItem.start/duration` 与 `source_in` 分离）与 `sequence.rs`（唯一 `SequenceSettings.frame_rate`、`Sequence::duration` = 各轨 end 最大值、`edit_points`）。结论见 [`findings.md` §14](findings.md)。
- **契约与领域**：`validateEditPlanSemantics` 新增序列帧栅格不变量——多段方案必须由首段恒定帧率定义栅格，每个主轨片段时长须落在该栅格整帧上（`PLAN_SEMANTIC_INVALID`）。
- **渲染**：`job-supervisor` 由首段主轨片段（不再限单段）决定 `constantRate`；`ffmpeg-backend` 对与栅格不同的片段插入 `fps=<序列帧率>` 后再 `concat`，输出固定 `-r`/`-enc_time_base`。移除这两处任一处，真实双段渲染都会以 `QA_FAILED · Candidate stream duration differs from the approved trim` 失败（已实测）。
- **工作台**：`workbench-state` 新增 `describeSequence` / `buildSequenceDraft`（连续 `recordRange`、整帧对齐、`order`/`clipId` 稳定），`TimelineDeck` 新增序列带（追加 / 移除 / 清空 / 预估 / 提交）与序列帧栅格摘要。
- **验证**：`daemon.e2e` 新增 2.0s@25fps + 1.4s@30fps 真实 FFmpeg 串联（85 帧、3.4s、全片解码、非整帧方案被拒）；`workbench.e2e` 新增 Chromium 序列带链路（2 段 → 移除 → 重新追加 → 提交 → 审批 → `awaiting_review`）；`domain` 与 `web` 单测覆盖栅格拒绝与草稿构建。
- **转场**：`buildSequenceDraft` 增加可选交叉淡化（每剪辑点夹到两侧一半并整帧取整），`domain` 校验同帧率与每段音频流，工作台序列带提供总开关；daemon E2E 用 2.0s + 1.6s 加 0.4s 交叉淡化验证 80 帧 / 3.2s。
- **片段增益/静音**：`SequenceClip.gainMilli`/`muted` 编译为每段唯一 `audioOperations`，工作台块内提供 dB 阶梯与 M 按钮；daemon 增加 |gain| ≤ 60 dB 校验，daemon E2E 用 `volumedetect` 证明静音只作用于指定段（首段 > −40 dB，尾段 < −60 dB，85 帧 / 3.4s 不变）。
- **片段重排**：`moveSequenceClip` 交换槽位（越界为 no-op），`order`/`clipId`/`recordRange` 由列表派生，工作台块内提供 ←/→，Chromium 用例验证重排后序号与时长标签同步。
- **逐段字幕**：`SequenceClip.caption` 编译为每段一个 `subtitleOperations` cue，时间取成片时钟（交叉淡化后整体前移）；工作台字幕行支持侧车/烧录模式（缺字体自动禁用），daemon 的 cue 上界改为扣除转场；daemon E2E 用真实 FFmpeg 产出 `mov_text` 并回读 SRT 验证 0–1.6s / 1.6–3.2s。
- **烧录字幕的位置与字号**：参照 FilmCraft `CaptionStyle`（`anchor`、按帧高等比的 `size`、`margin`），cue 新增可选 `style = { anchor: "bottom"|"top", size: "small"|"medium"|"large" }`，仅 `mode="burn-in"` 合法（`assertRenderablePreview` 拒绝 metadata 带样式）。渲染器不再给 SRT 传 `force_style`（按 filter 实例生效、无法逐 cue 变化），改为生成 ASS 脚本：固定 `PlayResX/Y = 384/288` 由 libass 按成片高度等比缩放（实测 18 号字在 180p/720p 都占约 4% 帧高），每个 (anchor,size) 组合一条 `Style:`（`Alignment` 2/8、`Fontsize` 14/18/26、安全边 8% 帧高），缺省仍是底部·中号。侧车 SRT 的时间戳改为整段毫秒一次取整，避免 `1.999s` 生成 `,1000`。工作台字幕行新增「位置 / 字号」下拉（仅烧录可用）并在序列摘要显示「烧录顶部大」。
- **烧录字幕的像素证据**：`daemon.e2e` 用同一方案渲染两次（无字幕 / 有烧录），逐帧相减后比较同一时间点的三分带：首段底部小号 cue 所在下三分之一 `YMAX` 255、顶部三分之一 1；次段顶部大号 cue 所在上三分之一 `YMAX` 145、下三分之一 12（编码舍入噪声），且成片不含字幕流——即位置确实随 `style.anchor` 变化、cue 在剪辑点结束、字形只出现在声明的带内。`caption-ass.test.ts` 单测覆盖样式去重、对齐、`1.999s` 时间戳与 `{`/`\` 转义。
- **转场种类**：`transitionOperations.kind` 此前只有 `crossfade` 可达（渲染器已把 `fade` 映射为 `xfade=fadeblack`，但工作台与测试都没有路径）。参照 FilmCraft `Transition`（效果实例 + 区间 + `align`，几何与外观正交），序列带把「交叉淡化」开关改为「无 / 交叉淡化 / 黑场过渡」三选一，`buildSequenceDraft` 的参数改为 `{ transition?: { kind, duration }, captions? }` 选项对象（避免位置参数），两种 kind 共用 clamp、同帧率、每段一条音频与成片时长公式。
- **转场像素证据**：`daemon.e2e` 用同一 2.0s + 1.6s + 0.4s 双段方案分别渲染 `crossfade` 与 `fade`，转场窗口 [1.6,2.0) 内 `YAVG` 最低值分别为 >90 与 <20（黑场压到全黑），窗口外两者最亮帧一致——`kind` 只改剪辑点画面、不改时间线。Chromium 用例改为操作「转场」下拉并断言摘要 `1 个 0.4s 黑场过渡`。
- **转场种类按剪辑点**：上一轮把剪辑点变成「有/无」，种类仍由序列带统一决定；FilmCraft 的 `Track.transitions` 里每个条目自带效果，同一序列可以一处化开、一处压黑。逐段行的「转场」从按钮改成下拉（跟随 / 硬切 / 交叉淡化 / 黑场过渡），`SequenceClip.transitionIn` 从布尔升级为 `kind | false`（`undefined` = 跟随序列带），构建时以该剪辑点自己的种类生成 `transitionOperations`，摘要只在种类不一致时退化说「N 个 0.4s 转场」。
- **按剪辑点种类证据**：`web` 单测用四段覆盖「跟随 / 指定交叉淡化 / 指定黑场过渡 / 硬切」→ 只生成两条操作且 kind 分别为 `crossfade` 与 `fade`；Chromium 用例把第 2 段前转场依次设为硬切（摘要隐去转场）、黑场过渡（摘要 `1 个 0.4s 黑场过渡`）、跟随（回到 `1 个 0.4s 交叉淡化`）。
- **在片段内部切开（razor）**：序列带此前只能整段追加/移除/重排，一段长镜头无法切成两段。参照 FilmCraft 的 Add Edit（`sequence.addEdit` → `edit::razor`，只切播放头严格落在内部的片段，字幕同步切开），「逐段」行新增「切开@秒」输入与按钮：位置吸附到最近的序列帧，左半保留原源入点、右半从「原入点 + 左半时长」继续，画幅/旋转继承，淡入留左、淡出留右，新缝固定硬切，字幕文案留左。位置用**成片秒**（与字幕同一套 `sequenceProgramStarts`），落在剪辑点或片外时明确拒绝而不是什么都不做。
- **切开证据**：`web` 单测把 4s 片段在 1.5s 切开 → 38/25s + 62/25s（源起点接续），淡入/淡出分居两侧、新缝 `transitionIn=false`、字幕留左，并覆盖「0 / 4 / 5 秒拒绝」与「带 0.4s 转场时 2.0s 落在第 2 段 0.4s 处」；Chromium 用例在 0.5s 处切开 1s 镜头（摘要变 `3 段 · 总时长 2.4s`）、片外位置报错并保持 3 段，随后这个三段方案真实渲染到 `awaiting_review`。
- **成片画质档位**：此前成片用 libx264 的默认 CRF 23，用户既不能要求更清晰的交付，也不能为预览/试片换更轻的文件；`deliverExport` 又是把已审阅的成片字节原样打包，所以质量只能在成片那一遍决定。参照 FilmCraft `ExportSettings`（码率模式 + kbps + 命名预设），方案新增可选 `outputQuality`（`high`/`standard`/`light` → `-crf 18/23/28`，`-preset medium` 固定），序列带新增「画质」下拉并显示在摘要；预览固定 `-crf 23`（不随档位变，审片代理保持原样），`默认` 不写该字段，旧方案行为不变。
- **画质档位证据**：`daemon.e2e` 对同一 2 秒方案分别以 `high` 与 `light` 走完预览 → 成片两遍渲染，比较已审阅成片的 blob 字节数：light 小于 high 的 80%（同帧数、同时长，只是花的比特不同），说明档位确实到达了编码器；`web` 单测覆盖 `默认 → 不写字段`、`high` 写入与未知档位被拒；Chromium 用例选择 `高（CRF 18）` 后断言摘要出现「画质 高（CRF 18）」，切回默认后消失。
- **按剪辑点开关转场**：此前转场是「全序列一个开关」，一条序列里所有剪辑点只能同进同出；FilmCraft 的 `Transition` 是按剪辑点存在的资产。序列带的「逐段」行新增每段（第 2 段起）的「转场 ✓/✕」，关掉的剪辑点在方案里根本不生成 `transitionOperations` 条目，因此成片时长、字幕时钟与转场条数都自动跟着变（字幕仍然按「扣除实际转场」的成片时钟排布）。
- **混合硬切与转场的渲染修复**：写下这条用例才发现混排是坏的——`concat` 会把输出重新基准到 1/1000000，而下一段的 `setpts` 保留源时基，`xfade` 因此报 `First input link main timebase ... do not match`（exit 234）；现在每段都 `settb=<序列时基>`，转场轨里的成对 `concat` 也补 `settb`。混排还会让混音短 2 个采样（实测 124798 vs 124800），QA 的时长断言会直接失败——混合节目末尾因此补 `apad,atrim=duration=<成片时长>`，让编码出去的采样数等于方案里的数字。
- **按剪辑点转场证据**：`web` 单测用三段 2s 覆盖「关掉第 2 段前的转场」→ 只剩 `tr-seq-2`，并断言字幕时钟变成 0–2s / 2–3.6s / 3.6–5.6s；`daemon.e2e` 用三段 1s（只在第二处放 0.4s 交叉淡化）渲染出 65 帧 / 2.6s、全片可解码，而修复前这条方案在 FFmpeg 配置阶段就失败；Chromium 用例在「逐段」行关掉第 2 段前的转场、断言摘要随之隐藏，再打开恢复 `1 个 0.4s 交叉淡化`。
- **逐段淡入淡出**：`trimOperations[].fadeIn/fadeOut` 与 `audioOperations[].fadeIn/fadeOut` 早就在契约、领域校验和渲染器里（`fade=t=in|out` / `afade=t=in|out`），但工作台从未发出过它们——「从黑开场」只能整段硬切。参照 FilmCraft（单侧转场 + 片段 `opacity` 表达画面淡变，音配淡变时长单独放在 `ProjectSettings`），序列带新增「淡化」行，每段两个循环按钮（入 / 出：0 → 0.2 → 0.5 → 1s），摘要显示「N 段淡化」。构建时同一长度同时写进画面 `fade` 与声音 `afade`，按序列栅格向下取整、并把淡出夹到「片段帧数 − 淡入帧数」，避免 `fade` 重叠导致尾巴冻帧；没有音频流的片段只淡画面，不报错也不发音频操作。
- **淡化证据**：`daemon.e2e` 用一个 2.0s 样片写「淡入 1.0s + 淡出 0.5s」，预览首帧 `YAVG` 比中段低 30 以上、1.9s 处比中段低 10 以上，同时前 0.2s 的平均电平比中段低 6 dB 以上——画面与声音确实同一条斜面；成片仍是 50 帧 / 2.0s。`web` 单测把 0.2s → `{1,5}`、0.5s → `{12,25}`、0.8+0.5 夹成 0.8+0.2，并断言「无淡化不产生音频操作」；`domain` 单测覆盖 `0.9+0.9` 越过 1s 片段被拒；Chromium 用例点开「淡化」、把第 1 段淡入到 0.2s、第 2 段淡出到 0.2s 并断言摘要 `2 段淡化`，随后该方案（叠加画中画 + 成片尺寸 + 转场 + 字幕 + 画幅）走完审批并真实渲染到 `awaiting_review`。
- **画中画的起点**：叠加片段此前只能从成片 0s 开始，于是「第 3 秒飘出角标」根本表达不了。参照 FilmCraft 上层轨片段自带的 `start`，v2 片段现在可以写非零 `recordRange.start`：领域层改为「每条轨从自己的首段起密铺」（v1 仍必须从 0 开始），并新增「整条叠加轨必须落在扣除转场后的成片之内」的检查；渲染器不再依赖 `overlay` 等待迟到的第二输入（那会把主轨帧憋住），改为在叠加轨前 `tpad=start_duration=<s>:start_mode=add:color=black@0.0` 补透明帧并 `format=yuva420p`，由 alpha 完成合成。序列带的 V2 块新增「@起点」输入，摘要显示夹紧并整帧取整后的起点（填 0.55 显示 0.52）。
- **画中画起点证据**：`daemon.e2e` 把白色卡片从 0.6s 起放一秒，预览 0.2s 时右下象限 `YAVG` < 160、1.0s > 200、1.8s 又 < 160；`web` 单测把 0.55 → `{13,25}`、越界起点夹到 2.6s（3.6s 节目 − 1s 叠加）、带 0.4s 转场时夹到 2.2s；`domain` 单测覆盖「v2 从 1s 开始合法」与「1.5s + 1s 越过 2s 节目」被拒；Chromium 用例填入 0.55 后断言摘要 `画中画 左上 50% @0.52s`。
- **画中画（V2 叠加轨）**：渲染器早就支持 `trackId="v2"` + `overlayX`/`overlayY`（`overlay=x:y:eof_action=pass`），领域层也早已约束「v2 必须成对给偏移、v1 必须不给」，但工作台没有任何入口，v2 从未被真实渲染过一次。现在序列带新增「画中画」按钮（把当前裁剪窗口放到 V2），序列块上两个点击循环的旋钮：位置（左上 → 右上 → 左下 → 右下）与尺寸（25% → 33% → 50%），摘要显示「画中画 左上 50%」。计划层面是一条 v2 `trimOperations`（带 `overlayX`/`overlayY`）+ 一条 v2 `transformOperations`（`scale`），两者都从成片 0s 密铺、整帧对齐，并把叠加时长夹到主轨总长（叠加轨不该比节目本身更长）。
- **画中画证据**：`daemon.e2e` 用 320x180 样片垫底 + 1 秒纯白卡片放在 (160,90)、缩放到 160x90，预览首秒右下象限 `YAVG` > 200 而其余三个象限 < 160，1.4s 时同一象限回落到 < 160（差值 > 60）——位置、尺寸与时长都被像素证实；成片仍是 640x360 / 50 帧 / 2.0s，说明叠加轨没有改变主轨时长。`web` 单测把 640x360 画幅下 33% 的落点钉成 210x118 @ (414,226)、左上角为 16,16、超长叠加被夹到 3.6s；`domain` 单测覆盖「v2 缺一个偏移」「v1 带偏移」「v3 轨道」三种拒绝；Chromium 用例点击「画中画」后循环位置/尺寸并断言摘要，随后该方案走完审批并真实渲染到 `awaiting_review`。
- **成片尺寸**：此前成片分辨率等于「主轨首段裁剪后的几何」，用户既不能把 320x180 的素材交付成 1280x720，也不能把横屏素材交成竖屏画幅。参照 FilmCraft `SequenceSettings`（`width`/`height`/`frame_rate`/`par` 属于序列，而不是属于某个 clip），`EditPlanDraftV1` 新增可选 `outputFrame { width, height }`：偶数边（4:2:0）且 64–3840，领域层同时校验（方案也可能从库里读回来）。渲染器把 `[vcat]` 后整体 `scale=W:H:force_original_aspect_ratio=decrease,pad=W:H`，因此混合画幅的一段序列也只有一个交付尺寸；未写该字段时行为完全不变。序列带新增「成片」下拉（原素材 / 1920×1080 / 1280×720 / 1080×1920 / 1080×1080），摘要显示「成片 1280×720」。
- **成片尺寸证据**：`daemon.e2e` 用 320x180 的样片写 `outputFrame = 640x360`，走完预览 → 成片 → 导出三级审批后 `ffprobe` 实测交付文件 640x360 / 25fps / 50 帧 / 2.0s，而 641 宽在 `submit_plan` 阶段就被领域层以 `even` 拒绝；`domain` 单测覆盖 640x360 通过、641 与 3842 被拒；`web` 单测覆盖「竖屏预设写进方案」与「原素材不产生该字段」；Chromium 用例在序列带切换三个预设并断言摘要随之变化。
- **转场时长**：此前每个剪辑点的转场固定 0.4s（`CROSSFADE_SECONDS`），用户无法表达「短促一甩」或「慢一点化开」。参照 FilmCraft `Transition.duration`（以帧计数、与 `align` 正交），序列带新增「转场时长」数值输入（0.1–2.0s，上界进一步被最短邻段的一半压住），工作台只做形状与范围校验，整帧取整仍留给 `buildSequenceDraft` 的序列栅格，所以 0.65s@25fps 落到方案里是 0.64s。摘要文案改用**夹紧后**的时长显示，避免「填了 0.6 却显示 0.5」的错觉。
- **转场时长证据**：`daemon.e2e` 用 2.0s + 1.6s 双段方案写成 0.6s（15 帧）渲染成 75 帧 / 3.0s，写成 0.5s（12.5 帧）在 `submit_plan` 阶段被判 `whole frames` 拒绝；`web` 单测覆盖 `0.4→{40,100}`、`0.65→{65,100}`、`0` 与 `2.5` 的拒绝文案；Chromium 用例断言输入框上界为最短邻段的一半、填入 0.6 后摘要变为 `1 个 0.5s 交叉淡化`（1.6s 段的一半是 0.5s，即夹紧生效）；夹到不足一帧的剪辑点改为拒绝并点名两侧片段（原先静默跳过），`web` 单测覆盖该文案。
- **音轨推子/静音**：契约新增可选 `audioTrackOperations`（`trackId`、`gainMilli`、`mute`），领域限主轨、每轨至多一条、±60 dB；渲染器在 `[acat]` 之后施加一次 `volume`，对应 FilmCraft `Track.volume_db`/`Track.muted` 与 `TrackItem.gain_db` 的分工。工作台 A1 头新增推子档位与 `M`，`S` 因只有一条音轨而显式禁用（附原因）。
- **音轨证据**：`daemon.e2e` 同一 2.0s + 1.4s 方案渲染三次（原样 / 音轨 −12 dB / 音轨静音），`volumedetect` 实测 `mean_volume` 差 10.5–13.5 dB、静音版 `max_volume` < −60 dB，帧数仍 85 帧 / 3.4s；`web` 单测覆盖「统一增益不产生操作」「静音时 gainMilli 归零」与超限拒绝；`domain` 单测覆盖非主轨、重复轨道与超限拒绝；Chromium 用例验证推子循环与 `S` 禁用。
- **逐段画幅**：`SequenceClip.framing = { aspect: 原画/9:16/1:1/4:5, rotation: 0/90/180/270 }` 编译为每段一条 `transformOperations`（居中最大偶数裁剪框 + transpose，源比例已匹配时不发 crop，`scale` 用 `0/0` 哨兵）；工作台每段新增「画幅」下拉与旋转按钮，序列摘要显示「N 段改画幅」。
- **画幅证据**：`daemon.e2e` 把 320x180 素材的第二段裁成 9:16（100x180，x=110）后真实渲染，`signalstats` 逐条带实测首段左三分之一 `YMAX` > 100、次段左右 < 30 / 中间 > 100（黑边只出现在被裁段），成片仍 640x360 / 85 帧 / 3.4s；`web` 单测固定 `centeredAspectCrop` 的三档数值与「源比例已匹配不出 crop」；Chromium 用例操作画幅下拉与旋转按钮并断言摘要 `1 段改画幅`。
- **交付链路可见化**：新增 `describeDelivery(snapshot)`（纯函数，从审批 + `JobSnapshot.approvalId` 推导 预览/成片/导出 三态）与 AgentDock 的「交付链路」条：渲染中/待审片/待交付审批/已就绪/已拒绝/失败，只有 export 作业 `completed` 才出现「保存导出文件」。关键语义：预览作业永远停在 `awaiting_review`，因此以「下一级审批已批准」判定上一级已就绪。
- **交付证据**：`workbench.e2e` 新增真实 Chromium 全链路用例（提交 2s 裁剪 → 批准预览 → 待审片 → 批准成片 → 待交付审批 → 批准导出 → 保存导出文件），下载文件经 `ffprobe` 复核为 320x180 / 25fps / 50 帧 / 2.0s，并逐段断言链路条状态；`web` 单测覆盖 idle/待审批/渲染中/待审片/待交付审批/已就绪/已拒绝/失败与 `exportJob` 的出现时机。
- **逐段源区间**：`updateSequenceRange` 按字段重设某段的源入点/时长（只做形状校验，边界交给 `get_asset_metadata`），序列带新增「逐段」行（入点/时长/画幅/旋转），片段块回归紧凑；序列带改为固定两行布局（`SEQUENCE_BAND_PX = 74`）并让摘要省略，修掉「摘要变长把动作行挤到片段块上、点击被覆盖」的真实缺陷。
- **入点证据**：`daemon.e2e` 用红/绿/蓝各一秒的素材，两段取源 [0.5,1.5) 与 [1.0,2.4)，成片 0.2s/1.2s 分别与源 0.7s/1.2s 帧差 ≤ 20，与「错入点」的源 1.2s 帧差 73，成片 60 帧 / 2.4s；Chromium 用例在「逐段」行把两段改成 1.0s + 1.4s，断言摘要 `总时长 2.4s` 与提交状态 `2 段 / 2.4 秒`。
- **门禁**：`npm test`（22 文件 / 95 用例）、`pytest`（7 通过 2 跳过）、`check_native_boundaries.py`、`check_native_rpc_surface.py`、`verify_r0_baseline.py`、`check_project.py` 全通过。`vitest.config.ts` 将 `maxWorkers` 固定为 2：在默认 fan-out 下本机（14GB，另有桌面进程占用）会让 FFmpeg 的 `pthread_create` 返回 EAGAIN，改动前的同一份代码同样复现，属宿主资源上限而非本轮功能回归。

## 明确未验证项（诚实边界）

1. 真实 GPU 模型权重（SAM2.1 Tiny、Wan2.1-VACE-1.3B）与可选 Python ML 运行时（`scenedetect`、`cv2`、`onnxruntime`、`torch`、`sam2`、`diffusers`）未在当前无 GPU 环境端到端推理；未配置时系统正确返回 `CAPABILITY_UNAVAILABLE` 并按 `pytest.importorskip` 跳过可选测试。
2. Electron 真实图形窗口渲染（无显示服务器的 headless Linux 宿主），仅验证了安全选项（`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`）与拉起真实原生 daemon 进程。
3. Expo Android `.apk` 构建、Android 真机联调以及 Windows / macOS 安装包打包签名。
