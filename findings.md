# 调研记录

> 结论优先引用论文、官方文档和当前仓库源码。访问日期：2026-11-24。固定版本：Pi `fcc33744b072b9bb5529fa4ff8b151f9fa578e14`，Paseo `c626bf37071491981fc8e11c3e2f4df093381d37`。实际实施仍需锁定发布版并重验 API。

## 1. 输入与交付范围

- 根目录 `demo.md` 是需求构想；`pi` 和 `paseo` 是完整上游参考仓库，不存在产品应用源码或构建配置。因此本次重写设计文档，不宣称交付了 GUI 或视频模型。
- 原始关键帧思路值得保留：把昂贵的视觉内容创作集中在少数可人工确认的帧。但它不是完整的视频编辑算法，更不能把逐帧图像生成直接拼回视频。

## 2. Pi：复用 agent 内核，而非修改 CLI

证据：
- [Pi SDK](https://github.com/earendil-works/pi/blob/fcc33744b072b9bb5529fa4ff8b151f9fa578e14/packages/coding-agent/docs/sdk.md)：`createAgentSession` 可显式配置 cwd、模型、工具、资源和持久化 SessionManager；支持 subscribe 事件流、prompt/steer/followUp/abort、`agent_settled`。
- [Pi 扩展](https://github.com/earendil-works/pi/blob/fcc33744b072b9bb5529fa4ff8b151f9fa578e14/packages/coding-agent/docs/extensions.md)：`pi.registerTool()`、`before_agent_start` 可注册工具和修改 system prompt；扩展与 Pi 同进程同权限。
- [Pi RPC](https://github.com/earendil-works/pi/blob/fcc33744b072b9bb5529fa4ff8b151f9fa578e14/packages/coding-agent/docs/rpc.md)：可供独立进程进行 JSON 控制。
- [Pi 安全](https://github.com/earendil-works/pi/blob/fcc33744b072b9bb5529fa4ff8b151f9fa578e14/packages/coding-agent/docs/security.md)：没有内置沙箱，cwd 和 project trust 不构成文件系统边界；外部内容可形成提示注入。
- [README](https://github.com/earendil-works/pi/blob/fcc33744b072b9bb5529fa4ff8b151f9fa578e14/README.md)：MIT，Node.js >= 22.19。

决定：
1. **已被第 10 节与 ADR-003 supersede**：早期曾选择独立 Pi RPC 子进程；后续源码核验发现 RpcClient 生命周期限制，现改为独立 agent-worker 内使用 `createAgentSession`，由自有版本化 IPC 承载生产控制，原始 RPC 仅作探针。
2. 生产会话不开放通用 read/write/edit/bash，只暴露 schema 校验的视频工具；开发排错另开用户显式启用的专家模式。
3. system prompt 不声称“保证视频一致性”，而要求先分析再计划、工具结果为准、禁止覆盖源文件、生成前提交计划、QA 失败必须诊断或请求人工处理。
4. 系统 prompt 不能替代权限；工具服务必须独立验证工作区、资产、参数和状态转换。
5. 锁版本；扩展也按不可信代码管理。

待验证：Pi 事件到视频任务进度的映射；模型能否稳定输出结构化 EditPlan；不同视觉模型支持的图片数量/大小与费用。

## 3. Paseo：复用宿主与远程连接，视频功能插件化

证据：
- [架构](https://github.com/getpaseo/paseo/blob/c626bf37071491981fc8e11c3e2f4df093381d37/docs/architecture.md)：Node daemon + Expo Android/Web + Electron 桌面；同一 WebSocket 协议；可选 E2EE relay。Pi 是进程适配器，通过 `pi --mode rpc`，不是直接 SDK。
- [插件](https://github.com/getpaseo/paseo/blob/c626bf37071491981fc8e11c3e2f4df093381d37/docs/plugins.md)：插件有独立 server subprocess 和 client runtime，支持 typed RPC、订阅、workspace panels、screen、composer attachment sources、设置、agent hooks。插件本身不沙箱化。
- [权限](https://github.com/getpaseo/paseo/blob/c626bf37071491981fc8e11c3e2f4df093381d37/docs/permissions.md)：daemon 有 principal/grant 和 owner/operator/viewer 预设；当前 grant 为 daemon-wide。文档明确说明文件预览可能读任意 daemon 可读文件，因此在 workspace-scoped 授权补齐前不能声称严格的移动端工作区隔离。
- [协议兼容](https://github.com/getpaseo/paseo/blob/c626bf37071491981fc8e11c3e2f4df093381d37/docs/protocol-compatibility.md) 和 [架构](https://github.com/getpaseo/paseo/blob/c626bf37071491981fc8e11c3e2f4df093381d37/docs/architecture.md)：协议向后兼容，新字段 optional、新 RPC 用 dotted namespace；媒体/文件已有独立分块二进制传输，WebSocket 有高水位背压。
- [README](https://github.com/getpaseo/paseo/blob/c626bf37071491981fc8e11c3e2f4df093381d37/README.zh-CN.md)：Apache-2.0。

决定：
1. 在 Paseo 中加视频 domain 作为内置插件 `video-editor`，桌面以同一 Expo Web UI 为编辑器，移动复用相同只读/审批操作。
2. daemon 新增受控 `MediaService`，而不是将原始路径或大段 base64 视频放进对话。大文件使用分块上传/下载、hash 校验、流式磁盘写入，不经过模型上下文。
3. Pi 由视频插件/provider 进程拥有。不要同时走 Paseo 的通用 Pi provider 和自管 SDK 两套会话状态。
4. 传输加密不等于工具授权；移动端 viewer 仅可读预览/进度，暂停/取消、生成与导出需要 operator 权限。服务端仍需检查每种操作的权限。
5. 第一版禁用来源不明的工作区脚本、插件、自动资源加载和网络转发，减少远程攻击面。

待验证：内置插件对桌面原生文件拖放/选择的支持是否足够；大文件预览应采用 HTTP Range 还是现有文件协议；插件权限能否限制到视频 domain，不扩大成整个 workspace.write。

## 4. 参考论文 VideoRepainter（CVPR 2025）

来源：本地论文 `Guo_Keyframe-Guided_Creative_Video_Inpainting_CVPR_2025_paper.pdf`，[官方开放获取](https://openaccess.thecvf.com/content/CVPR2025/html/Guo_Keyframe-Guided_Creative_Video_Inpainting_CVPR_2025_paper.html)。

实际机制：
1. 输入视频、逐帧 mask，以及可选的已编辑关键帧；先由图像 inpainting 得到关键帧，再由视频模型传播修改。
2. 不是将编辑帧光学流 warp 到全片；它将 SVD 图像到视频模型改造成视频 inpainting 模型。
3. 对称 mask condition 分别编码黑/白填充图，靠 latent 差异避免低分辨率 mask 的边界歧义。
4. 训练输入卷积及 attention LoRA，可训练参数 27.9M，UNet 总参数约 1525.9M（<2% 更新不代表推理只需 2% 资源）。
5. SVD 一次 14 或 25 帧；长视频用稀疏锚帧 + 重叠子序列 MultiDiffusion。
6. 训练使用自采 300K 视频、16 A100、50K 迭代；推理 25 steps；实验为 320×576 和 576×1024。
7. 定量集为 50 个 DAVIS inpainting 和 20 个自制编辑样本；不能把论文指标直接外推到所有真实视频。
8. 局限：依赖图像模型和 I2V 域能力，跨域新增物体可能几乎不动；假定用户已经给 mask，自然语言到 mask 并非论文已解决的能力。

开源状态：2026-11-24 对 GitHub `VideoRepainter` 仓库搜索无结果，未确认官方代码/权重；因此架构参考其思路，不把它作为 MVP 可直接依赖的组件。

## 5. ProPainter 调研

来源：[官方仓库](https://github.com/sczhou/ProPainter)。

- ICCV 2023，面向物体移除和视频补全，需要视频/帧和逐帧 mask；包括光流补全与传播/Transformer 模块。
- 默认 subvideo_length=80 用于解耦显存与总视频长度；可调 neighbor/ref stride、分辨率与 fp16。
- 官方表：720p、80 帧 fp16 约 25GB；720×480、80 帧 fp16 约 8GB，320×240 约 3GB。这证明不能承诺任意消费级机器原生 1080p/4K 本地生成。
- NTU S-Lab License 1.0 限制非商业使用，不能默认纳入商业产品分发。
- 作用：作为对象移除/补全的实验 baseline，不等于新物体创作，也不作为默认商业引擎。

## 6. 编辑流水线的方向

- **关键帧是“创意条件/审批点”，不是唯一的信息来源。** 分析阶段可读取镜头摘要、接触表、少量上下文帧、音频转写；执行阶段需读取片段和 mask。
- **每个镜头至少一个编辑锚点，数量自适应。** 运动、遮挡、视角、形变、曝光变化、失败 QA 会增加锚点；段落内不能靠固定 1 帧保证效果。
- **引擎按任务路由。** 确定性编辑（裁剪、重定时、转场、调色）走 FFmpeg/时间线；对象移除走传统补全；局部语义创作走关键帧 + 视频传播；全镜头重绘是显式高成本模式。不能让扩散模型承担所有任务。
- **在镜头边界分段。** 先检测候选 cut，再让人工/agent 校正；保留 VFR 时间戳、原始音频、原色彩和帧率策略。
- **低分辨率预览 + 原分辨率最终导出。** 预览不能承诺最终分辨率细节一致；最终结果必须重新 QA。
- **QA 是门而非文字评语。** 解码完整性、时长/时间戳、音画同步、mask 外像素、接缝/闪帧、身份/对象持久性、文本与品牌、语义符合需求；失败可重选锚点、缩短片段或切换引擎。

## 7. 候选组件与实测边界

### SAM 2.1

来源：[官方仓库](https://github.com/facebookresearch/sam2)、[Meta 介绍](https://ai.meta.com/sam2/)。

- 点击/框/掩码提示后在视频中传播，可追加帧修正、多目标跟踪；适合“用户/agent 选对象 → 逐帧 mask”，而非无条件自动理解意图。
- 仓库说明 checkpoint、demo 和训练代码 Apache-2.0；页面另列 BSD-3-Clause 与第三方组件许可，集成时需按实际文件生成 NOTICE，不能只写单一许可。
- Python >=3.10、PyTorch >=2.5.1；Windows 官方强烈建议 WSL Ubuntu；官方性能测于 A100。不能承诺所有桌面平台有相同速度/显存。
- 必须在镜头边界重置视频状态，在遮挡/跟丢/镜头切换处要求修正；这些是产品安全约束，不冒充官方已报告的定量失败率。

### I2VEdit

来源：[官方仓库](https://github.com/Vicky0522/I2VEdit)。首次猜测的 `RichardSunnyMeng/I2VEdit` 是 404，已纠正为 GitHub 检索出的作者仓库。

- 输入首帧编辑结果和源视频，motion LoRA + inversion/denoising + attention matching，提供 skip interval 支持多段。
- README：默认 512×896；自定义 motion LoRA 推荐至少 A100、300GB 磁盘；已有示例一段约需 20GB GPU、100GB 磁盘。长视频需要额外时间/存储，单个 timestep 的 attention maps 约 3GB。
- 适合作为技术对照，不作为轻量桌面 MVP 默认推理后端。仓库 LICENSE 页面读取失败，未独立确认许可，禁止默认分发。

### VACE

来源：[官方仓库](https://github.com/ali-vilab/VACE)。

- 支持 text + video + mask + reference image，覆盖 V2V/MV2V/R2V 等；是候选“统一视频生成后端”，不代表其关键帧控制等效于 VideoRepainter。
- `Wan2.1-VACE-1.3B` 约 81×480×832；`Wan2.1-VACE-14B` 约 81×720×1280。仓库 Apache-2.0，Wan 系模型页面标注 Apache-2.0；LTX 模型为 RAIL-M，不应混为同一许可。
- 文档没有最低 GPU/VRAM 数字，不能自行宣称低配置可运行。提供本地/远程 Worker 接口，用真实硬件 benchmark 决定默认模型。
- 官方提醒 prompt extension 在编辑时可能与输入不匹配并损害效果。Agent 不能擅自扩写关键对象/否定约束。

### PySceneDetect

来源：[官方仓库](https://github.com/Breakthrough/PySceneDetect)。

- ContentDetector/AdaptiveDetector 候选切点，ThresholdDetector 用于淡入淡出；能输出 scene 时间码/帧号。BSD-3-Clause。
- 镜头检测只给候选边界；产品需处理 dissolve、闪光灯、快速运动和跨镜头对象身份，并允许手动合并/拆分。

### FFmpeg

来源：[官方文档](https://ffmpeg.org/ffmpeg.html)。

- `-map` 必须显式选择视频、音频等流；`-c copy` 不能配 filter；`-fps_mode passthrough` 保留 demuxer 时间戳，`vfr` 可能去重相同时间戳，`cfr` 会重复/丢帧。
- `-shortest` 在最短流结束，可能截音/视频且存在缓冲延迟，不能作为音画同步的通用解法。
- 工程上每条 EditOperation 明确时间区间、PTS 映射、帧率策略与音频策略；导出后 ffprobe 和全片解码检查。未用真实素材验证前，不承诺 stream copy、HDR、字幕或附件保持。
- 优先 FFmpeg 8.x 稳定版并锁构建；版本是实施锁定建议，不是跨平台已验证事实。当前环境检测到 `/usr/bin/ffmpeg`、`ffprobe` 8.0.1-3ubuntu2，只验证了版本探测，尚未运行视频转码样本。

## 8. 需要写入最终设计的核心决策

1. **双层任务模型**：用户会话（Pi）与持久 EditJob 分开；对话中止不丢任务，重连可恢复。模型计划不是数据库事实。
2. **非破坏编辑图**：Asset immutable + Project/Revision + deterministic operations + generative clip revisions + output manifest。文件使用内容 hash，保留参数、seed、模型 digest、依赖版本、mask lineage。
3. **状态机**：draft → analyzing → awaiting_plan → awaiting_keyframes → rendering_preview → awaiting_review → rendering_final → validating → completed / failed / cancelled。agent 不可自行越过用户审批门。
4. **三段式 agent 工具**：inspect（探测、镜头、接触表、转写）、propose（结构化计划/锚点/mask）、execute（提交已审批的 DAG，进度/QA/取消/导出）。execute 只接受 job id，不接受任意 shell。
5. **移动端监督而非大文件编辑器**：看预览、时间线状态、回答问题、审批、暂停/取消、下载成品；桌面负责 mask/帧精修和本地文件管理。
6. **性能预算按片段**：记录模型加载、首 token、mask、每关键帧生成、传播、编码和 QA；不做虚假的固定时间承诺。预览默认短镜头，长片增量。
7. **基线与降级**：确定性 FFmpeg 工作流无 GPU 可交付；生成后端不可用时明确标记未配置，不生成假结果。
8. **MVP 收口**：先桌面端到端 + Android 监控 + 一种真实生成后端；Mac/Win/Linux 打包矩阵按阶段验收，而不是同时铺开多个模型和平台。
9. **研究问题通过试验定参数**：关键帧数量、镜头长度、预览分辨率、重试次数均是配置和实验变量，不写无依据的固定“最优值”。
10. **试验矩阵**：静态/平移/遮挡/形变/转场/夜景/文字/多人物/长镜头；与逐帧图像、ProPainter（非商业）、候选 VACE 后端比较。同时记录语义成功、mask 外保真、时序闪烁、时间/显存/磁盘与人工接管率。

## 9. 媒体链路增量核验

### VACE 输入、长视频与输出边界

- [VACE User Guide](https://github.com/ali-vilab/VACE/blob/main/UserGuide.md)：`src_video` 以灰值 127 标待生成区，`src_mask` 白色生成、黑色保留；reference image 不是任意稀疏关键帧严格约束。官方长视频建议是约 5 秒分段和 `firstclip` 延续，`frameref` 支持首/尾帧，不承诺任意中间锚点。
- [Wan 推理入口](https://github.com/ali-vilab/VACE/blob/main/vace/vace_wan_inference.py)：默认 81 帧且要求 `4n+1`；脚本输出无声 `out_video.mp4` 和预处理输入，没有源音频、字幕或原时间线合成路径。因此 VACE 只产生候选视觉资产，应用必须重接音频/字幕、恢复时间映射、合成保护区域并重新 QA。
- [VACE LICENSE.txt](https://github.com/ali-vilab/VACE/blob/main/LICENSE.txt) 为 Apache-2.0；annotator、第三方依赖和权重仍需独立 SBOM/NOTICE。官方测试环境为 Python 3.10.13、CUDA 12.4、PyTorch >=2.5.1，未给消费级最低显存。

### SAM2 状态与恢复

- [SAM2 video predictor](https://github.com/facebookresearch/sam2/blob/main/sam2/sam2_video_predictor.py) 的 `inference_state` 持有输入帧、对象、prompts、memory features 和缓存；`reset_state()` 清空状态。每镜头独立 state，修正事件进入后续传播。
- 未找到稳定的跨版本 inference-state 序列化契约。持久化 prompts/correction log、源帧索引、模型 digest 和已输出 mask，崩溃后重放或重跑；最后一张 mask 不等于完整跟踪检查点。

### FFmpeg 构建与合规

- [硬件选项](https://ffmpeg.org/ffmpeg.html#Advanced-options)：`-hwaccels` 只表示构建能力，实际依赖硬件/驱动；GPU 回传可能更慢。必须逐平台探测 decode/filter/encode 链路并记录软件回退，不能承诺零拷贝。
- [法律说明](https://ffmpeg.org/legal.html)：默认 LGPL 2.1-or-later，GPL/nonfree 组件会改变分发约束；libx264 是 GPL。每平台保存二进制 hash、configure、对应源码和 NOTICE，不能只记 FFmpeg 版本。
- `libvmaf_cuda` 官方示例要求 `--enable-nonfree`，不得悄悄并入 LGPL-only 构建；VMAF 只用于同源编码质量对照，不衡量生成语义。

### 时间线、音频、字幕和色彩

- [OTIO 架构](https://opentimelineio.readthedocs.io/en/stable/tutorials/architecture.html) 可交换 Timeline/Track/Clip 和有理数时间，但不替代 EditJob、mask 或生成数据库；CMX3600 只作为明确有损交换。
- 内部事实源采用版本化 EditGraph JSON + SQLite Revision；所有持久时间用有理数，导入保存 decoded presentation PTS/duration/time_base，proxy 和模型 CFR 输入各存 SamplingMap，禁止用平均帧率反推 VFR 源帧。
- 视频生成不修改音频。音频使用 sample-clock timeline，字幕使用 cue timeline，导出显式流映射、期望 sample 数、encoder delay/padding 和字幕转码/烧录策略；禁止用 `-shortest` 掩盖同步错误。
- 生成 MVP 固定 SDR/BT.709 工作路径。`setparams` 只改色彩标签，不转换像素；HDR 生成、tone map、字幕/附件/HDR 全组合往返均为独立验收项。

### 可恢复 Worker 与 QA

- Scheduler 独占 SQLite 状态；Worker lease 使用递增 `leaseEpoch` fencing，完成按至少一次投递 + 幂等提交。输出先写临时 CAS，经 hash/manifest 验证后事务提交；过期 Worker 的 complete/checkpoint 必须拒绝。
- VACE 官方 CLI 未提供 mid-diffusion checkpoint 或协作逐步取消。首版取消终止独立进程组，未完成的短镜头从头重跑；不得宣称冻结 CUDA 上下文或任意 sampler 内部续跑。
- QA 分导入、执行前、生成 clip、合成前、最终文件和发布六门。编码前保护区可与源渲染逐像素比较；编码后与同编码 baseline 比较，区分有损噪声和真实越界。
- 黑帧/冻结/静音检测只作有上下文告警；光流、LPIPS、身份 embedding、VLM 和唇同步阈值必须经人工标注集标定，未标定前不能自动放行。
- 首个真实生成后端收口为 Wan2.1-VACE-1.3B、480p、短段、`4n+1`；14B/LTX/I2VEdit/ProPainter 不进入首版生产依赖。无兼容 GPU 时保留确定性编辑，明确生成能力未配置，不返回源片或静态图冒充成功。

## 10. Pi Runtime 增量核验

- [`createAgentSession`](https://github.com/earendil-works/pi/blob/fcc33744b072b9bb5529fa4ff8b151f9fa578e14/packages/coding-agent/src/core/sdk.ts) 提供 modelRuntime、sessionManager、settingsManager、resourceLoader、tools/customTools 等完整宿主接缝。生产设计改为独立 agent-worker 内使用 SDK，自有 IPC 管理生命周期；不再优先把原始 Pi RPC/RpcClient 暴露给应用。
- [`rpc-client.ts`](https://github.com/earendil-works/pi/blob/fcc33744b072b9bb5529fa4ff8b151f9fa578e14/packages/coding-agent/src/modes/rpc/rpc-client.ts) 当前有固定 100ms 启动等待、固定 30s 命令超时、SIGTERM 后 1s SIGKILL、缺少公开 extension_ui_response 等限制。原始 JSONL RPC 只作探针。
- SessionManager 是 JSONL 对话树，能恢复上下文但不恢复 Promise/工具/外部任务；写入不是领域事务，message_end 事件也不等于磁盘提交。Plan/Approval/Job/Artifact 必须独立 SQLite。
- ResourceLoader 可禁扩展、技能、prompt、context files；生产配置不读取素材项目的资源和 MCP。扩展与 Pi 同权限，project trust/cwd 不是沙箱。
- `submit_edit_plan` 用 strict JSON Schema constrained sampling + terminate。`outputSchema` 声明不等于验证，daemon 仍需 schema/语义/canonical hash/幂等校验。模型没有 approve/apply/render 工具。
- `session.abort()` 只中止 Agent，不取消已接受媒体任务；任务取消走 daemon。`agent_end` 不是最终空闲，`agent_settled` 后仍需检查计划/任务。
- Pi Durable 提供 requestId 去重、durable task/replay/park，但当前为 Experimental；首版不隐式依赖。
- 关键证据：`core/{sdk,agent-session,session-manager,resource-loader,model-runtime}.ts`、`core/extensions/types.ts`、`docs/{security,extensions,rpc-extension-ui,compaction}.md`。仅源码调研，未运行探针。

## 11. 构建、发布与团队工作流核验

- `paseo/packages/desktop/electron-builder.yml` 和 `.github/workflows/desktop-release.yml` 已有 NSIS、DMG/ZIP、AppImage 路径；`packages/app/eas.json` 与 `android-apk-release.yml` 已有 APK 路径。均是可复用构建基础，不是新应用已通过构建。
- Windows release job 当前未传入 CSC 证书变量，不能宣称 NSIS 已签名；macOS 已有 hardened runtime/notarize，但最终 DMG 仍需 stapler/Gatekeeper 验收；Android 使用 `eas-version: latest` 且 release 跳过 lint，必须锁版本并另设 lint/emulator 门。
- `paseo/packages/plugin/src/rpc.ts` 的 defineRpc/defineSubscription 使用 Zod；二进制帧和 media-stream 示例可复用。内置插件需注册到 builtinPlugins，只允许 plugin SDK、zod 和 Node built-ins，且不沙箱化。
- Paseo 当前通过 `pi --mode rpc` 且默认另行安装 Pi；新产品必须显式打包受控 runtime 或声明前置条件。Pi 的 `scripts/build-binaries.sh` 和 build-binaries workflow 可作为跨平台打包参考。
- 上游各有 lockfile/overrides/patches，不合并为新的根 npm workspace。当前 M0 根仓库用 `research/upstream.json` 锁定并忽略本地参考 checkout；M1 需要修改 Paseo 时必须建立团队 downstream fork，再以精确 gitlink 管理，不能提交 dirty nested repo 或浮动 main。
- 当前 autoUpdater `allowDowngrade=false`，Android 也不能依赖降级。事故采用停止灰度 + 更高版本号 roll-forward；工程/DB 用 expand/contract。
- 当前未运行上游 build/lint/tests，未产出任何安装包。完整路径和发布证据要求见 `demo/08-delivery.md`。

## 12. Paseo 客户端与远程链路增量核验

- Expo Web 和 Android 是同一 Expo Router 壳，Metro 支持 `.electron.ts(x)` overlay；可共享 DTO/视图模型/RN 基础组件，但桌面时间线和移动审批不能共用整个编辑器实现。
- `PluginClientContext` 支持 workspace/agent panels、commands 和 attachments；composer plugin attachment 最终是文本，只传 asset/revision/range 引用，不传视频字节。
- `plugin.rpc.invoke/subscribe` 当前要求 `daemon.manage`，不能直接开放 viewer/operator。M1 必须新增 first-party `video.v1` 协议和授权 broker，对 inbound、outbound、binary、项目资源和 connected-host 权限交集逐项校验。
- 插件 subscription 断线不重放，agent permission 通知 hook 不是阻塞审批门。Job/Approval 必须 daemon 持久化，恢复用 snapshot + epoch/seq + idempotency 查询。
- 当前 file transfer 顺序读取整文件，客户端最终拼完整字节数组；FileChunk 没有 offset/length/续传。HTTP 下载无 Range/206/416/ETag，token 单次消费，relay 只转发 WebSocket。首版采用 WS 分块 + 流式写盘；Range 只作桌面直连可选 adapter。
- 当前 ConnectionOfferV2 无 invitation expiry、single-use、client identity/grants，密码/local credential 登录得到完整 owner。远程审批前必须新增可撤销 device credential + scoped grants，不能把指纹确认当设备授权。
- `daemon.relay.requireProtectedSecurity` 当前默认 false；legacy 无同等 replay protection。远程审批强制 protected，Noise NK 不替代持久设备身份。
- HostProfile 密码可存 AsyncStorage；新设备凭据使用 expo-secure-store，并验证 Keystore 升级/卸载/备份行为。
- 当前 app 无 expo-video/转码/后台渲染依赖；新增 expo-video 仅播放 proxy。Android 不负责生成，background-task 不用于实时同步。F-Droid 无 QR/push 时用 pasted-link + 前台拉取。
- 外部插件 server 无沙箱、client bundle eval，首版只启用 first-party 签名插件；Electron 主窗口 sandbox 需要显式开启并验证 preload。
- 证据：`packages/{app,desktop,plugin,protocol,server,client,relay}` 对应源码与 `docs/{permissions,connected-hosts,relay-endpoint-security}.md`。仅静态调研，未运行真机或媒体传输测试。

## 13. FilmCraft 增量调研（2026-11-25，进行中）

### 官方材料首轮观察，待源码复核

- [FilmCraft README](https://github.com/storytold/filmcraft)：Rust NLE，支持三桌面和 WebAssembly；GUI、CLI、JSON-lines TCP 控制通道与 MCP 共用带 ID、类型参数和 enabled 状态的命令注册表，宣称超过 650 个 engine commands。这个“同一命令内核、多入口”的分层比把 GUI 点击动作逐个暴露给 LLM 更值得复用。
- 其 `engine` 管命令/session/undo/jobs，`ui-egui` 只是可替换前端；`time/project/edit/render/gpu/export` 分层与本项目 EditGraph/Worker/ToolGateway 存在直接比较价值。
- README 宣称自研 H.264/HEVC/ProRes/AAC 等、无 FFmpeg 运行时依赖、254016000000 ticks/s 整数时间、原子保存/恢复、内容缓存预览、OTIO/FCPXML/AAF 等交换。以上均是上游声明，尚未在本项目环境编译或跑真实素材验证。
- 上游同时明确自身是 alpha：估算 ready for real work 约 56%；调色、keys 和部分导出仍走 CPU；Windows/Linux 测试少于 macOS；HEVC 导出依赖硬件，AV1 无导出；实际相机/手机文件覆盖有限。因此不能把“命令多”直接视为成熟生产后端。
- 许可为 MIT OR Apache-2.0，需保留 NOTICE 和第三方资产/字体归属；ArtCraft 品牌与 logo 不属于代码许可，修改/再发行版本必须移除。
- 同组织值得进一步核验的相关项目是 PhotoCraft（图像图层/mask）、EffectCraft（动态图形/VFX）、SoundCraft（音频）以及各项目共享的 command/control 机制；Pdf/Word 等与本项目无直接关系，不纳入集成范围。
- 初步设计假设：优先研究“一个共享、可撤销的编辑命令服务，同时供 Agent 和 GUI 调用”，而不是分别做 Agent 工具和手动 GUI 两套执行路径。是否采用 FilmCraft 本体，取决于源码中的协议、进程隔离、任务恢复、时间戳/流保真和 headless 运行能力。

### 控制协议、项目模型与任务边界

- [架构](https://github.com/storytold/filmcraft/blob/main/docs/architecture.md)确认 headless engine 通过 `Session::execute(id, params)` 统一处理编辑；`CommandSpec` 含 ID、参数说明、enabled/journal，修改用 `Arc<Project>` copy-on-write 快照，undo 200 项。254016000000 tick/s 是常见帧率和采样率的公共整数时基；本项目可以在 FilmCraft 边界转换 Rational，不应为接入它而放弃原 PTS/SamplingMap。
- [控制协议](https://github.com/storytold/filmcraft/blob/main/docs/control-protocol.md)的桌面 JSONL 仅监听 loopback，但要求每次会话随机 token；同机其他 OS 用户仍可能访问 loopback。`engine.execute` 可运行 engine/UI 命令，`ui.*` 可输入、截图、写指定路径，不能把该原始端口暴露到 relay/Android。
- [Agent 文档](https://github.com/storytold/filmcraft/blob/main/docs/agents.md)明确 headless MCP **没有目录限制**，绝对路径导入且能按用户权限读写。MCP 的 readOnly/destructive/idempotent annotations 只是客户端提示，不是本项目授权；生产仍走封闭 ToolGateway + daemon 白名单，不直接加载上游 `.mcp.json`。
- 长导出可用 `wait:false` 返回 job 并轮询/取消；但任务/队列是 session 状态，项目保存不合并并发会话，CLI `--save` 锁不覆盖 desktop/MCP。故本项目每个 engine session 单写者，Job/审批/lease/结果未知仍由 daemon 持久化，不能把 FilmCraft job ID 当作恢复协议。
- 离线素材会渲染占位画面：MCP 导出仍可成功，只在结果中列 `offlineMedia`。适配器必须 preflight 检查所有资产并令 `offlineMedia != []` 为硬失败，禁止占位画面进入 completed/导出。
- 项目格式是有版本迁移的 `.fcproj` JSON，原子写+fsync、自动保存和恢复日志完善，但媒体按路径引用，identity 只是 size+首尾各 1MiB 的 64-bit fingerprint，不是本项目要求的 SHA-256。源资产身份和 CAS 仍由 MediaService 负责，FilmCraft 项目仅作后端私有临时状态。
- CPU 参考渲染与 GPU 快路径、代理、线性光合成、颜色管理、字幕、音频混合和 OTIO 等是真实复用价值；但不因为上游宣称“跨机器可复现”就省略本平台 ffmpeg/全片解码/PTS/音画 QA。硬件编码 auto 可能回退软件，结果 manifest 必须记录实际 encoder/warnings。
- [PhotoCraft](https://github.com/storytold/photocraft) 同样 command-first，适合未来锚帧图层/蒙版/PSD 精修；early alpha 且官方说不能作为日常 Photoshop 替代，不纳入首版。
- [EffectCraft](https://github.com/storytold/effectcraft) 覆盖合成、动效和表达式，但项目年轻、Windows/Linux 有基础交互缺陷且模型仍评估；首版 FilmCraft 已含效果/转场，不再引入第二套时间线事实源。
- [SoundCraft](https://github.com/storytold/soundcraft) 的 MCP 有独立 `--automation-read-root/--automation-write-root`，比 FilmCraft 更接近受限 Worker，但为 pre-alpha，且首版 FilmCraft 已有响度、音频效果和 mixing；保留为以后音频专项适配器，不与首版并行集成。

### 固定源码核验与最终选型

- 固定 FilmCraft `ba6fe10529c7bf5d2a9283f9de2e35c0ccff926c`（workspace `0.20.1`，Rust `1.95`），commit 时间 `2026-11-23T17:33:20-06:00`。普通完整 clone 因 HTTP/2 EOF 失败，改用 HTTP/1.1、depth 1、blob:none 稀疏克隆成功；仅审阅与集成相关源码，未构建。
- [Cargo.toml](https://github.com/storytold/filmcraft/blob/ba6fe10529c7bf5d2a9283f9de2e35c0ccff926c/Cargo.toml) 还把大部分 craft-libs 固定到 `33be35625e252cc4f06aa375b3b428521faea37d`；`craft-fcproj-format` 是 `3af2280ee3434a2c860012df2f440652621c2c81`。实施必须锁定 Cargo.lock 和整个依赖图，不能只锁主仓库。
- [commands.rs](https://github.com/storytold/filmcraft/blob/ba6fe10529c7bf5d2a9283f9de2e35c0ccff926c/crates/engine/src/commands.rs) 的 `params` 是供人/Agent 阅读的 JSON-ish 文本；[automation/server.rs](https://github.com/storytold/filmcraft/blob/ba6fe10529c7bf5d2a9283f9de2e35c0ccff926c/crates/automation/src/server.rs) 的 `RunParams` 只给外层 `id: String + params: Value` 生成 schema。结论：**不能把原生 command catalog 当作本项目严格工具契约**，需逐操作写 schema、语义校验和 golden fixtures。
- [engine/lib.rs](https://github.com/storytold/filmcraft/blob/ba6fe10529c7bf5d2a9283f9de2e35c0ccff926c/crates/engine/src/lib.rs) 的 `Session::new` 默认 `FsServices`，文件接口直接接收路径；其 `Session.revision/document_epoch`、jobs、export_queue 都是进程内状态。daemon 必须另存 `approvedRevisionHash + backendSnapshotHash + backendJobId`，重启后对账，不能因 FilmCraft undo/recovery 就取消自己的 Revision/Job。
- [export_tools.rs](https://github.com/storytold/filmcraft/blob/ba6fe10529c7bf5d2a9283f9de2e35c0ccff926c/crates/engine/src/export_tools.rs) 证明 `wait:false` 返回 job/poll/cancel，`wait:true` 仍可在成功结果里携带 `offlineMedia`；适配器非阻塞提交，完成时同时检查 engine result、offlineMedia、产物 hash、ffprobe 和 QA。
- [control_server.rs](https://github.com/storytold/filmcraft/blob/ba6fe10529c7bf5d2a9283f9de2e35c0ccff926c/apps/filmcraft/src/control_server.rs) 有 64 hex token、4MiB 行限制、16 连接和 120 秒 socket 超时，适合本地人工专家桥，但所有 engine/UI 命令都可达，不能作为移动端/模型原始工具表面。

### 方案比较与决定

| 方案 | 优点 | 不可接受/代价 | 结论 |
| --- | --- | --- | --- |
| 原生 MCP 全量暴露给 Agent，GUI 直接嵌入整套 FilmCraft | 最快获得大量按钮与编辑能力 | 无目录限制、无审批/严格 schema、双项目/Job 状态、UI 技术栈分裂，650+ 命令增加规划与误操作面 | 拒绝作为生产路径；仅用于隔离探针 |
| 本项目统一 EditGraph/EditCommand，FilmCraft 做独立 Rust 后端，GUI/Agent 共用 daemon 命令 | 保留现有安全、审批、恢复和生成链；GUI 手动与 Agent 结果天然可比较/撤销；按能力路由可回退 | 需要写适配器、操作映射和真实媒体矩阵 | 接受（E13 已落档，仅 CFR A/V 白名单开放） |
| 完全不采用，只 FFmpeg | 最少依赖 | 放弃现成 NLE、关键帧参数、调色/混音、代理、交换格式和 command-first 设计 | 保留为兼容/QA 与未覆盖能力后端，而非唯一方向 |
| 一次引入 Photo/Effect/SoundCraft | 功能广 | 多套项目/时间/任务事实源、alpha 风险、打包和许可闭包膨胀 | 首版排除，未来独立适配器评审 |

最终边界：GUI 手动工具和 Agent 规划共用 `EditCommand`/EditGraph，**不是两套执行逻辑**。FilmCraft 只消费受控 staging 中的源资产和 canonical operation，输出必须回 CAS；不拥有用户项目、审批、CAS、远程连接或最终 Job 状态。FFmpeg 仍是 ffprobe、VFR/多流/附件、生成回合成和独立 QA 的基准后端。首版不把 FilmCraft WASM 放进 renderer，也不将 egui 窗口当主工作台；可选“专家模式”另开 FilmCraft 窗口只能作用于派生副本并显式重导入。

- 成品审片复测：根快照与本地 downstream 同名文件逐字节一致。首次运行缺少 protocol/dist/plugin-requirements.js，插件编译子进程未能导入 workspace 依赖；先构建依赖再复验。

### E13 实测落档（2026-11-25）

- 固定 commit `ba6fe105` 经 `cargo build --locked -p filmcraft-cli` 构建成功（`filmcraft-cli 0.20.1`）；与 FFmpeg 静态构建双跑 CFR/VFR/多流/音频/字幕样本及 kill/restart/离线测试：仅 CFR A/V 白名单（单段 trim + h264/aac 导出、音频导出）达标；VFR 被归一化为序列 CFR（不保留源 PTS），字幕流与多音轨在 h264 导出中不透传；kill -9 后项目 revision 完好且可重导出；离线素材 fail-closed（列出 `offlineMedia`、退出码 1，`--allow-offline` 显式放行）。证据见 [research/e13-filmcraft.md](research/e13-filmcraft.md)，复现：`python3 -I scripts/check_filmcraft_e13.py`。

## 14. FilmCraft 序列/轨道不变量到 AVE 多片段串联的迁移（2026-11-30）

源码对象：`filmcraft/crates/project/src/track.rs`、`sequence.rs`（固定源码核验同 §13）。

- `Track::check` 的不变量是「items 按 start 排序、互不重叠、duration > 0」，`Sequence::duration` 取各轨 `Track::end` 的最大值；`TrackItem` 同时保存 `start + duration`（记录时间）与 `source_in + speed`（源时间）。AVE 的 `recordRange`/`sourceRange` 已是同一划分，但过去只有 planner 提示词声明「密铺不重叠」，UI 也无法作者化多片段。
- `Track::item_at` 用 `partition_point` 在有序 items 上定位；`Sequence::edit_points` 把所有 clip 起止点去重排序作为吸附点。AVE 的时间线吸附目前只用场景切点/标记/首尾，多片段下应把序列 edit points 也纳入（后续迭代项）。
- FilmCraft 的序列有唯一 `SequenceSettings.frame_rate`，所有 clip 都向序列帧率归化；AVE 的等价约束此前缺失：`job-supervisor` 只在**单段**方案上设 `constantRate`，多段方案走 VFR，且 `ffmpeg` 的 `concat` 不做帧率整形。实测 25fps+30fps 两段 1s 在 `-r 25` 下得到 51 帧/2.04s（声明 2.0s），QA 直接失败。
- 决定：AVE 采用「首段主轨片段定义序列帧栅格」的简化序列模型（不做完整 SequenceSettings 面板），daemon 侧强制整帧、渲染侧逐段 `fps=<序列帧率>` 归化，工作台提供序列带（追加/移除/清空/提交）作为作者化入口；VFR 单段仍保留原 PTS。

## 15. FilmCraft 字幕样式到 AVE 烧录字幕的迁移（2026-12-01）

源码对象：`filmcraft/crates/project/src/caption.rs`（`CaptionTrack` / `CaptionStyle` / `Caption`）、`filmcraft/crates/engine/src/captions.rs`。

- FilmCraft 把字幕建模为独立**字幕轨**：`CaptionFormat`（Subtitle / CEA-608 / CEA-708 / Teletext）、轨道级 `CaptionStyle`、逐块 `Caption { start, duration, text, speaker, cue_id, settings }`，并保留 `<i>/<b>` 标记与 WebVTT cue settings 以便回写。同一轨道内 caption 不重叠，由 `CaptionTrack::check` 保证。
- `CaptionStyle` 的关键设计是**与分辨率无关**：`size` 注释为「1080 行的像素，随帧高缩放」，`margin` 是帧高的比例，`anchor` 取 Top/Middle/Bottom。AVE 若要支持多分辨率下发（同一方案既用于 360p 预览又用于 1080p 成片），就必须沿用同一思路，否则固定像素字号会在预览和成片间明显不一致。
- FilmCraft 用自带渲染器画字幕（`engine/src/captions.rs` 直接产出字形），AVE 走 FFmpeg/libass，因此等价手段是「自己生成 ASS 脚本 + 固定 `PlayResY`」：libass 按「成片高度 / PlayResY」缩放 `Fontsize`、`MarginV`。实测 `Fontsize=18`（PlayResY=288）在 180p 与 720p 下都渲染出约 4% 帧高的字形，验证了这一映射，可放心用档位而非像素。
- `subtitles` filter 的 `force_style` 是 filter 实例级参数，无法表达逐 cue 不同位置/字号；因此 AVE 的烧录路径改为生成 ASS（每条 (anchor,size) 一条 `Style:`，逐 cue 引用），这也是 FilmCraft「轨道级样式 + 逐块覆盖」模型的最小可行子集：AVE 先只提供 anchor/size 两档，不做字体、颜色、描边、行距。
- 侧车（`metadata`）模式对应 FilmCraft 的 Subtitle 格式输出：文本与时间进容器，样式交给播放器。因此 AVE 在领域层拒绝「metadata + style」，避免承诺一个渲染器永远不会画的样式。
- 未迁移项：CEA-608/708/Teletext 格式、逐块 speaker / WebVTT settings 回写、字幕轨与视频轨解耦（AVE 仍是每段一个 cue，挂在 trim clip 上）。

## 16. FilmCraft 转场模型到 AVE 两种转场的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/track.rs`（`Transition` / `TransitionAlign` / `Track.transitions`）。

- FilmCraft 的 `Transition` 不是枚举，而是「`EffectInstance` + 覆盖区间 `start/duration` + `from`/`to`（可为 `None`，表示从/到空淡入淡出）+ `align` + `reverse`」。转场可作为效果参数任意组合，因此种类理论上无上限。
- `TransitionAlign` 有三档：`CenterAtCut`（默认，围绕剪辑点各占一半）、`StartAtCut`、`EndAtCut`。AVE 之前选的 `EndAtCut` 语义（转场整体落在左段尾部、下段仍从剪辑点开始）对 `xfade` 是最自然的一档：`offset = 左段累计时长 − 转场时长`。
- 关键观察：`align` 与覆盖区间决定**时长与音频对齐**，与「看起来是什么」正交。也就是说同一套几何/时长不变量可以支撑多种外观——AVE 据此把 `kind` 定义为纯像素差异：`crossfade` → `xfade=transition=fade`，`fade` → `xfade=transition=fadeblack`，两者的 clamp、同帧率、每段一条音频、成片时长公式完全一致。
- 未采用的部分：`from`/`to` 可为空的单侧转场（AVE 已有片段级 `fadeIn`/`fadeOut` 覆盖「从黑开场/淡到黑收尾」）、`reverse`、以及由效果注册表驱动的任意转场种类。扩展路径是给 `kind` 增加枚举值并映射到 `xfade=transition=*`，几何不变。
- 实测：同一方案两种 `kind`，转场窗口 `[1.6, 2.0)` 内 `fadeblack` 的 `YAVG` 最低约 2.6（全黑），`fade` 最低约 98（两段混合），窗口外两者逐帧一致——证明 `kind` 没有影响时间线，只影响剪辑点画面。

## 17. FilmCraft 音轨条带（Track Mixer）到 AVE 的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/track.rs`（`Track.enabled/muted/solo/volume_db/pan/effects`、`MixerStrip`）、`filmcraft/crates/engine/src/mixer.rs`、`filmcraft/crates/project/src/mixer.rs`。

- FilmCraft 把音频状态分成两层：`TrackItem.gain_db`（片段增益，随片段走）与 `Track.volume_db` + `muted` + `solo` + `pan` + 插入效果（条带级，作用于整条轨）。`FADER_MIN_DB = -96`、`FADER_MAX_DB = +15`，写入时统一 clamp。
- 还有 `mixer.soloSafe` 与 `MixerStrip`（automation、sends、record arm），以及 `master_volume_db`——一套完整的混音台。AVE 的预览档只需要其中最小的一层：条带推子 + 静音。
- 关键设计点：**层级不能折叠**。如果把「音轨静音」编译成「每个片段都 mute」，那么之后单独解除某个片段的静音就会把音轨刻意压掉的音频放回来；反过来把片段增益折叠进音轨推子也会丢掉逐片段的变化。因此 AVE 让 `audioTrackOperations` 成为独立的、混合后施加的一层（渲染上就是 `[acat]` 之后一个 `volume=<dB>`）。
- `solo` 的语义是「有 solo 时非 solo 轨静音」。AVE 目前只有一条音频轨，solo 与不 solo 的听感完全相同，因此工作台把 `S` 显式置灰并给出原因，而不是让它看起来生效但无效果。
- 未采用：`pan`、sends、automation 曲线、master 推子、`soloSafe`。它们都需要多轨或自动化时间线，超出当前「单主轨串联」模型；扩展路径是把 `audioTrackOperations[].trackId` 放宽到多轨并引入 master。

## 18. FilmCraft Motion 到 AVE 逐段画幅的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/effect.rs`（`motion` 效果：`position`（NaN = 居中）、`scale` 百分比 0–10000、`scale_width` + `uniform_scale`、连续 `rotation` 角度、`anchor`、`anti_flicker`）。

- FilmCraft 的 `Motion` 是内建效果（`intrinsic: true`、`accelerated: true`），参数是连续量：百分比缩放 + 任意角度旋转 + 锚点 + 位置。这要求渲染器支持任意角度的重采样与任意位移。
- AVE 的预览档用 FFmpeg 的 `crop`/`scale`/`transpose`，只有 90° 整数倍旋转是无损精确的，任意角度会引入重采样与边缘插值，属于「做不到就别承诺」的范畴。因此把用户模型收敛为两个离散量：目标画幅比例（原画 / 9:16 / 1:1 / 4:5，居中最大偶数框）与画面旋转（0/90/180/270）。这与 FilmCraft 的 `scale` 百分比 + `anchor` 在「居中」这一默认设置下等价，只是不支持任意角度与位置偏移。
- 偶数约束来自 4:2:0：`crop` 宽高为奇会让编码器拒绝（daemon 早已在领域层拒绝奇数 crop）；居中偏移允许为奇，因为只有采样数必须为偶。源画面已是目标比例时不发 `crop`（避免哈希漂移），只保留旋转。
- 预览的「画幅可见性」来自现有 `scale=...:force_original_aspect_ratio=decrease,pad=640:360` 链路：裁剪后的竖屏段被等比放进 640x360 并补黑边，因此无需额外渲染逻辑即可肉眼验证；交片尺寸由首段的 `segmentGeometry` 决定。
- 未采用：任意角度旋转、`position`/`anchor` 偏移、`uniform_scale` 与 `scale_width` 分离、关键帧动画。扩展路径是给 `transformOperations` 增加归一化偏移与浮点旋转（需引入重采样，QA 需放宽几何等值检查）。

## 19. 交付三级审批链与「界面只复述存储事实」的落地（2026-12-01）

源码对象：`filmcraft/crates/engine/src/commands.rs`（`Export` 命令与队列）、`filmcraft/crates/export/src/tests.rs`；AVE 侧对照 `services/daemon/src/rpc-registry.ts`、`storage/sqlite/src/repositories/plan-approval-repository.ts`。

- FilmCraft 的导出是命令 + 队列：`Export` 进入后台队列执行，界面通过进度事件跟随；没有「审批」概念，因为它是本地单用户应用。
- AVE 的三级审批（preview → final → export）是产品边界而非实现细节：每级由 daemon 生成 `ApprovalRequest`，批准后以 `startJob` 启动对应 `JobSnapshot`，`JobSnapshot.approvalId` 把「审批」与「执行」精确配对。因此界面不需要维护自己的交付状态机——它可以把两者连成一条只读的链路条。
- 实测发现一个容易写错的语义：预览作业终态是 `awaiting_review`（永不 `completed`），若按「本作业是否完成」判定，界面会永远催人审片。正确判据是「下一级审批已被批准」——那正是 daemon 认为预览关卡已通过的证据。
- 端到端证据：真实 Chromium 走完三级审批并下载文件，`ffprobe` 复核 320x180 / 25fps / 50 帧 / 2.0s，说明「保存导出文件」拿到的确实是批准过的成片，而不是预览代理。

## 20. FilmCraft `TrackItem` 的时间二分到 AVE 逐段源区间（2026-12-01）

源码对象：`filmcraft/crates/project/src/item.rs`（`TrackItem.start`、`duration`、`source_in`、`speed`、`in_point`/`out_point`）。

- FilmCraft 每个 clip 同时保存**记录时间**（`start` + `duration`，时间线上的位置）与**源时间**（`source_in` + `in_point`/`out_point`，取素材哪一段）。`speed` 让两者比例可变，所以它不能只存一份。
- AVE 的 `trimOperations` 早就是同一二分（`recordRange` vs `sourceRange`），但工作台只能整体重排：序列片段的 `sourceRange` 在追加时就固定为素材默认窗口。因此「同一个素材取不同入点」在界面上根本无法表达，虽然不是协议限制。
- 决定：序列带增加「逐段」行，逐段编辑源入点与时长；`recordRange` 继续由列表顺序密铺派生（这是 AVE 的简化：不支持 gap 与变速），所以编辑源区间不会移动任何片段的位置，只改它们取素材的哪一段。界面只做形状校验，真实边界交给 daemon 的 `get_asset_metadata(requestedTrimRange)`——这保持了「事实源只有一个」。
- 顺带修掉的界面缺陷：单行 38px 序列带在摘要变长后会把动作行挤到片段块上（Playwright 点不到被覆盖的按钮）。改为固定两行 + 摘要省略 + 作者化控件下移到独立行。

## 21. FilmCraft `Transition.duration` 到 AVE 可写转场时长的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/track.rs`（`Transition { start, duration, align, from, to }`）、`filmcraft/crates/engine/src/commands.rs`（`add_transition` 的 room 夹紧与 `Alignment` 解析）、`filmcraft/crates/engine/src/tests.rs`（三种 `align` 的期望起点）。

- FilmCraft 的转场是「覆盖区间 + 对齐」：`start`/`duration` 是 Timeline 上的真实区间，`align ∈ {CenterAtCut, StartAtCut, EndAtCut}` 决定区间相对剪辑点的落位（测试里 `end` 期望 `cut - dur`、`center` 期望 `cut - dur/2`），三者几何互不相同，画面外观（`effect`）与之正交。
- 时长不是自由填写就完事：`add_transition` 先算剪辑点两侧的余量 `room`（双侧转场是 `2 * min(cut - lo, hi - cut)`，单侧是到片段边缘的距离），再 `dur = min(dur, room)`，最后若 `dur < rate.tick_of(1)` 直接报错「no room for a transition at this cut: the clip(s) around it are shorter than a frame」。也就是说：**夹紧是静默的，夹到不足一帧才拒绝**。
- AVE 此前把转场时长写死在 `CROSSFADE_SECONDS = 0.4`，用户无法表达「短促一甩」或「慢一点化开」，虽然协议里 `transitionOperations[].duration` 一直是任意 `Rational`。这与 FilmCraft 的差异不在能力而在界面：能力早就存在，没人能触达。
- 收敛方式：序列带新增「转场时长」输入（0.1–2.0s，HTML 上界进一步取 `min(2, 最短片段 / 2)`）。`parseTransitionSeconds` 只做形状与档案边界校验并量化到百分之一秒，**整帧取整仍归 `buildSequenceDraft` 的序列栅格**——否则界面会变成第二个时间轴事实源。摘要显示的是夹紧后的值，避免「填 0.6 显示 0.5」的错觉。
- 采纳了 FilmCraft 的「不足一帧就拒绝」：此前 `frames <= 0n` 会静默 `continue`，用户花一次完整渲染才发现某个剪辑点没有淡化。现在抛「…剪辑点余量不足一帧」并点出两侧片段名，错误照样走界面的 `sequenceError` 通道。
- 未采用：`align` 三选一（AVE 只有 `EndAtCut`，即 `xfade offset = 左段 − 时长`）、`reverse`、单侧转场（片段级 `fadeIn`/`fadeOut` 已覆盖）、按秒存储（FilmCraft 用 `Tick`，AVE 存 `Rational` 秒并在栅格上取整）。扩展路径是给 `transitionOperations` 增加 `align` 枚举，渲染器换 `xfade offset` 公式即可。
- 实测：2.0s + 1.6s 双段方案写 0.6s（15 帧）→ 75 帧 / 3.0s；写 0.5s（12.5 帧）在 `submit_plan` 被 `Transition duration must align to whole frames` 拒绝；Chromium 里把输入框改成 0.6 时摘要显示 `1 个 0.5s 交叉淡化`，因为 1.6s 段的一半是 0.5s——夹紧在界面上是可见的。

## 22. FilmCraft `SequenceSettings` 到 AVE 可写成片画幅的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/sequence.rs`（`SequenceSettings { width, height, frame_rate, par, sample_rate, drop_frame, preset, … }`）、`filmcraft/crates/project/src/settings.rs`（`ProjectSettings` 只管默认转场时长、ingest、scratch 等项目级偏好）。

- 关键分层：**画幅与帧率属于 sequence，不属于 clip**。FilmCraft 的 `SequenceSettings::default()` 是 1920x1080 / 23.976 / `par = (1,1)`，导入的素材按自己的尺寸被放进这个固定画布；`ProjectSettings.default_transition_duration_frames` 这样的「默认值」又单独放在项目偏好里，不和时间线几何混在一起。
- AVE 的对照：帧栅格其实早就是序列属性（`sequenceRate` 取自主轨首段，并据此整帧取整所有片段），但**交付画幅仍是隐含的**——`segmentGeometry()` 把首段的裁剪/旋转结果当成成片尺寸，`checkCandidate()` 也据此断言。结果是：320x180 的素材只能交付 320x180，横屏素材无法交付成竖屏画幅，而这两件事在真实交付里是最常见的需求（平台规格）。
- 收敛方式：给 draft 增加可选 `outputFrame { width, height }`，语义是「每段裁剪/旋转后等比装入这个画幅，不足处补黑边」，渲染上就是 `[vcat]` 之后一次 `scale=W:H:force_original_aspect_ratio=decrease,pad=W:H:(ow-iw)/2:(oh-ih)/2,setsar=1`——和预览档对小代理做的完全同一个滤镜，只是尺寸由作者给。这样多段混合画幅（竖屏段 + 横屏段）也只有一个交付尺寸。
- 为什么约束在 **偶数** 与 **64–3840**：编码是 4:2:0，奇数边根本编不出来（与 `crop` 的偶数约束同源）；上下界是为了挡住 1x1 与 8K 这类无法在预览档兑现的请求。校验同时放在 zod 与 `validateEditPlanSemantics`，因为已批准方案会从数据库读回来，不一定再过 RPC。
- 没有采用的部分：`par`（非方形像素）、`frame_rate` 可写（改帧率等于重定时，需要重采样音频与逐帧插值）、`preset` 命名、`drop_frame` 时间码显示、色彩管线。扩展路径是先把 `outputFrame` 扩展成完整 `sequenceSettings`，再让 `constantRate` 变为可写。
- 实测：320x180 样片 + `outputFrame = 640x360`，三级审批后交付文件 `ffprobe` 为 640x360 / 25fps / 50 帧 / 2.0s；`641` 宽在 `submit_plan` 被 `Output frame sides must be even for 4:2:0` 拒绝。

## 23. FilmCraft 多视频轨与 Motion 位置到 AVE 画中画轨的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/track.rs`（`Track`/`Sequence.video_tracks` 列表）、`filmcraft/crates/project/src/item.rs`（上层轨的 `TrackItem` 仍只描述自己的记录/源区间）、`filmcraft/crates/project/src/effect.rs` 的 `motion`（`position`：NaN 表示居中、`scale` 百分比、`anchor`）、`filmcraft/crates/engine/src/clip_ops_tests.rs`（`video_tracks[1]` 上的叠加片段）。

- FilmCraft 的合成是「若干条视频轨自上而下叠放」：主轨是 `video_tracks[0]`，其它轨道上的片段按自己的 `start`/`duration` 出现，位置与大小由片段的 Motion 效果（连续 `position` + 百分比 `scale`）给出，透明度/混合另有参数。轨道数与顺序是工程结构，位置是**片段属性**。
- AVE 的协议层其实早就是同一分层：`OperationBase.trackId` 允许 `v1`/`v2`，领域层强制「v2 的片段必须成对给 `overlayX`/`overlayY`、v1 一个偏移都不能有」，渲染器把 v2 轨 `concat` 后 `overlay=x:y:eof_action=pass`。真正缺的是**入口**：工作台只发 v1，于是这条路径从未被真实渲染验证过，等于「协议里有、产品里没有」。
- 收敛方式：把 Motion 的连续量换成两个离散旋钮——四个角（左上/右上/左下/右下）+ 占成片宽度的 25/33/50%（FilmCraft 的 `scale` 百分比在这里退化为三档）。尺寸按源宽高比推算并奇数向下取偶，边距取画幅宽度的 2.5% 同样取偶：`overlay` 的 x/y 落在亮度平面上，奇数偏移会让色度整体错半像素。
- 位置数学必须用**合成空间的画幅**而非交付画幅：`overlay` 发生在 `[vcat]` 之后、成片 `scale/pad` 之前，所以工作台的 `sequenceFrameSize` 复刻了 daemon 的 `segmentGeometry`（首段裁剪框 + 四分之一转交换宽高）。否则选了「成片 1080×1920」以后角标会跑到画面外或离边缘很远。
- 起点是叠加片段的属性：FilmCraft 上层轨片段的 `start` 决定它什么时候出现，AVE 的 `recordRange.start` 本来就是同一语义，只是领域层原先要求所有轨道都从 0 密铺。放宽后规则变成「每条轨从自己的首段起密铺」——v1 仍钉在 0，v2 可以从任意整帧开始，同一轨内不允许空洞；再补一条「叠加轨整体必须落在扣除转场后的成片之内」，因为叠加到节目结束之后等于永远看不到。
- 渲染上不能直接把叠加输入 `setpts` 推后：`overlay` 的第二输入迟到时 framesync 会憋住主轨帧（默认 `eof_action=repeat` 的等待行为），输出的时间轴会整体错位。可行做法是**补透明帧**：`tpad=start_duration=<s>:start_mode=add:color=black@0.0` 后面接 `format=yuva420p`，`overlay=...:eof_action=pass:format=auto` 按 alpha 合成，起点因此不影响落点。
- 有意为之的限制：只允许单条叠加片段（协议支持多条但界面只发一条）、叠加时长与起点都夹到主轨总长、v2 不携带音频（`ops.forEach` 里音频只按 v1 生成）、叠加轨内部不能有空洞。扩展路径是让 v2 的 `recordRange` 支持多段与空洞（渲染上再多几次 `tpad`/`trim`），并把界面放宽到多条叠加。
- 实测：320x180 样片 + 1 秒纯白卡片放在 (160,90)（缩放到 160x90）且从 0.6s 开始，预览 0.2s 时右下象限 `YAVG` < 160（还没出现）、1.0s > 200（正在出现）、1.8s 又 < 160（已经结束），其余三象限始终 < 160；成片仍 640x360 / 50 帧 / 2.0s。

## 24. FilmCraft 单侧转场/`opacity` 到 AVE 逐段淡入淡出的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/track.rs` 的 `Transition { from: Option<ClipId>, to: Option<ClipId>, align }` 与 `filmcraft/crates/engine/src/commands.rs` 的 `add_transition`（单侧转场时 `align` 被强制为 `StartAtCut`/`EndAtCut`）、`filmcraft/crates/project/src/effect.rs` 的 `opacity` 效果（0–100%，可关键帧）、`filmcraft/crates/project/src/settings.rs` 的 `default_audio_transition_duration`（默认 1 秒）。

- FilmCraft 里「淡入」有两个来源：一是**单侧转场**（`from` 或 `to` 为 `None`，几何上占据片段的一端，`align` 因此退化为 Start/EndAtCut），二是片段的 **`opacity` 效果**（百分比参数，可上关键帧做任意淡变曲线）。前者是剪辑点层面的资产，后者是片段属性。
- 画面与声音是**两个独立时长**：`ProjectSettings.default_transition_duration_frames`（画面）与 `default_audio_transition_duration`（声音，默认 1s）分开设置，Premiere 也是如此（视频转场与音频转场可以分别拖到不同的剪辑点）。
- AVE 的现状：契约里 `trimOperations[].fadeIn/fadeOut` 和 `audioOperations[].fadeIn/fadeOut` 一直都在，领域层也校验「两段斜面之和不超过片段时长」，渲染器也编译成 `fade` / `afade`——但工作台从未发出这些字段，于是「从黑开场」在产品里不可达。
- 收敛方式：**一个长度同时驱动画面与声音**（`fade` + `afade` 同值）。理由是本档的预览模型只有「片段级线性淡变」，没有 `opacity` 关键帧曲线；给人两个旋钮却只能做出同一条直线，比给一个旋钮更糟。两条真实约束照抄 FilmCraft 的语义：斜面之和不得超过片段时长（FFmpeg 的 `fade` 重叠会把尾巴冻在最后一帧），以及按序列栅格向下取整（淡变点落在帧边界上）。
- 一个刻意的不对称：**没有音频流的片段照样淡画面**，只把音频操作省掉。增益/静音需要「恰好一条音频流」才能确定作用对象，而淡变对无声片段而言本来就没有声音可淡——为此报错只会让用户为了加一个画面淡入去补一条静音轨。
- 未采用：`opacity` 关键帧曲线、画面与声音分别设长度、把淡变编译成单侧 `Transition`（本档的 `xfade` 需要两段且以剪辑点为锚，表达不了「段落内部的淡变」）。扩展路径是给 `audioOperations` 增加独立时长字段，再由界面暴露两个旋钮。
- 实测：2.0s 样片 + 淡入 1.0s + 淡出 0.5s，预览首帧 `YAVG` 比中段低 30 以上、1.9s 处低 10 以上、前 0.2s 平均电平比中段低 6 dB 以上，成片仍 50 帧 / 2.0s —— 淡变只改像素与采样，不改时间线。

## 25. FilmCraft 按剪辑点的 `Transition` 到 AVE 可逐点关闭的转场（2026-12-01）

源码对象：`filmcraft/crates/project/src/track.rs`（`Track.transitions: Vec<Transition>`，每个 `Transition` 有自己的 `start`/`duration`/`from`/`to`）、`filmcraft/crates/engine/src/commands.rs` 的 `add_transition`（一次只作用于一个剪辑点）。

- FilmCraft 的转场是**剪辑点上的资产**：`Track.transitions` 是一个列表，每个元素自带区间与两侧 clip；因此同一条序列里可以一处化开、一处硬切，甚至同一剪辑点叠多个转场（组合）。AVE 早先只有一个全局开关（`sequenceTransition`），把所有剪辑点同进同出——对「开场化开后硬切进入旁白」这种基本节奏就无能为力了。
- 收敛方式：把「关掉某处转场」表达成 `SequenceClip.transitionIn = false`，构建时该剪辑点不产生 `transitionOperations` 条目。好处是所有下游（成片时长 = Σ段 − Σ实际转场、字幕时钟、转场条数摘要、`estimate_timeline` 的 `transitionCount`）自动一致，不需要在别处再记一份「哪些剪辑点有转场」。
- 顺手修掉的两个真实缺陷（都是写下混合用例才暴露的）：
  - **timebase 不匹配**：`concat` 输出被重新基准到 `1/1000000`，而下一段的 `setpts` 保留源时基，`xfade` 直接报 `First input link main timebase (1/1000000) do not match ... (1/12800)` 并让整次渲染失败（exit 234）。修法是每段结尾 `settb=<序列时基>`，转场轨内部的成对 `concat` 也补 `settb`。此前「所有剪辑点都有转场」时第一个 `xfade` 的左输入是裸段（源时基），恰好躲过了这个坑。
  - **混音短两个采样**：硬切 `concat` 后接 `acrossfade`，编码出来的音频时长是 124798 而不是 124800（AAC priming 与滤镜内部分配的舍入）。QA 逐流比对「时长 × 时基 = 方案时长」，因此必须在混合节目末尾 `apad,atrim=duration=<成片时长>`，把长度钉回方案里的数字，而不是接受滤镜图的近似。
- 后续落地（两段都已完成，见 §29）：`transitionIn` 先是升级为 `kind | false`（`undefined` = 跟随序列带的种类），随后又加了 `transitionLength`（`undefined` = 跟随序列带时长）。界面变成「跟随 / 硬切 / 交叉淡化 / 黑场过渡」四选一，右侧再跟一个只作用于本剪辑点的时长输入。
- 未采用：同一剪辑点叠加多个转场、`align` 三选一（AVE 的转场按当前实现结束在剪辑点上，等价于 FilmCraft 的 `End at Cut`；`Start at Cut` / `Center at Cut` 会改变成片时长的算法，未做）。
- 实测：三段各 1s、只在第二处放 0.4s 交叉淡化 → 65 帧 / 2.6s（1+1+1−0.4），全片解码通过；修复前同一方案在 FFmpeg 配置阶段失败。

## 26. FilmCraft `ExportSettings` 码率模式到 AVE 成片画质档位的收敛（2026-12-01）

源码对象：`filmcraft/crates/export/src/settings.rs`（`ExportSettings` 的 `bitrate_kbps` / `max_bitrate_kbps` / `bitrate_mode` / `H264Profile` / `Scaling` / `LoudnessNormalization`）、`filmcraft/crates/export/src/presets.rs`（`DEFAULT_PRESET = "Match Source – Adaptive High Bitrate"` 与按平台分的 short-form 预设、`SHORT_FORM_LUFS = -14`）、`filmcraft/crates/export/src/determinism_tests.rs`。

- FilmCraft 把交付规格集中成一份 `ExportSettings`：**画幅与缩放策略**（`Scaling::ScaleToFit | ScaleToFill | StretchToFill`）、**码率**（`bitrate_kbps` + 上限 + `BitrateMode`）、**档次**（H.264 profile，含 High 10 的 10-bit）、音频码率与响度归一（short-form 预设固定 −14 LUFS / −1 dBTP），再配一堆命名预设覆盖常见投放目标。
- 关键设计判断：FilmCraft 明确追求**逐次、逐机的字节一致**（`determinism_tests.rs`，硬件编码默认关闭，因为 NVENC/VideoToolbox 会产出不同码流）。AVE 的整套审批链也都建立在「同一方案 → 同一字节」上（`renderRecipeHash`、QA 里比对 blob 哈希），所以画质必须**进方案**而不是存在某个全局偏好里。
- AVE 的收敛：`outputQuality` 三档（`high`/`standard`/`light` → CRF 18/23/28，`-preset medium` 固定）。选择恒定质量而不是码率，是因为渲染器只跑一遍 libx264、没有二次码率控制；CRF 让「花的比特」由内容决定，也让档位差异可以在测试里用文件大小直接量出来。预览档固定在 CRF 23（它永远只是代理，且审片人批准的就是这一版像素，所以不随档位波动），导出作业不重编码——`deliverExport` 打包的就是审阅过的成片字节。
- 一个刻意不做的事：`Scaling::ScaleToFill` 没有跟着进来。AVE 的画幅适配目前只有「等比装入 + 补黑边」，而「填满裁切」已经可以通过逐段画幅（居中裁到目标比例）再套 `outputFrame` 得到；同一件事给两个入口正是本仓反复避免的重复事实源。真要支持时，正确做法是给 `outputFrame` 增加 `scaling` 枚举，并让逐段画幅与它互斥/优先级明确。
- 未采用：码率模式与 kbps 目标、H.264 profile/10-bit、响度归一（`loudnorm` 是双pass 滤镜，会破坏单遍确定性）、命名预设簿。
- 实测：同一 2 秒方案以 `high` 与 `light` 各渲染一遍，已审阅成片的字节数后者小于前者的 80%，帧数与时长的 QA 断言不变。

## 27. FilmCraft Add Edit（`edit::razor`）到 AVE 片段内切开的收敛（2026-12-01）

源码对象：`filmcraft/crates/engine/src/commands.rs` 的 `sequence.addEdit`（`Cmd+K`，`{"time":ticks?}`）与 `sequence.addEditAllTracks`、`timeline.razor`；`edit::razor` / `edit::razor_items` / `edit::captions::split_captions_at`（外部 `filmcraft-edit` crate）。

- 语义要点（从命令实现读出来的三条）：
  - **只切内部**：`it.start < t && t < it.start + it.duration` —— 播放头落在片段首尾时不算切点，因为那本来就是一条切缝；
  - **作用对象可分辨**：有选中且选中项就在播放头下时只切选中的片段，否则按目标轨切；`addEditAllTracks` 才是「所有轨都切」；
  - **字幕跟着切开**：`split_captions_at` 把跨切点的 cue 一分为二，而不是让一个字幕横跨新切缝。
- AVE 的现状与差异：序列带只有整段的追加/移除/重排，没有切。而且 AVE 的「播放头」是**素材预览**的时间轴（`playheadSec` 用于设入出点、单段裁剪），不是成片时间——两者在有转场时并不相等。所以界面不假装共用播放头，而是给一个显式的「切开@秒（成片）」，与「画中画起点」「转场时长」同一套写法。
- 收敛方式：切开就是**两条普通 trim**，不引入任何新协议字段——左半 `sourceRange = {start: 原入点, duration: 左半帧数}`，右半 `sourceRange = {start: 原入点 + 左半帧数, duration: 右半帧数}`，因此画面上是同一段素材、中间多一条硬切。位置取**最近的序列帧**（一半概率向上，这就是播放头在看的那一帧），并要求两侧各至少一帧。
- 属性归属（决定切开后什么跟着走）：画幅与旋转两半继承；**淡入留左半、淡出留右半**（否则一次「淡入」会被复制成两条斜面，视觉上变成闪一下）；新缝 `transitionIn = false`（刚切开的缝不该自动长出转场）；字幕文案留左半、右半清空——FilmCraft 是把 cue 按时长切开，而 AVE 的字幕是「每段一句」，两半都保留会让同一句念两遍，只在左半保留更接近原意。
- 未采用：按目标轨/选区区分（AVE 只有一条主轨 + 一条叠加轨，且叠加轨不参与 razor）、切点联动全部轨（叠加轨的片段没有与主轨对齐的语义）、撤销栈（本项目的工作台状态在会话内，提交前可反复调整）。
- 实测：4 s 片段在 1.5 s 切开得到 38/25 s 与 62/25 s 两段且源起点接续；带 0.4 s 交叉淡化时成片 2.0 s 落在第 2 段 0.4 s 处；Chromium 里切开后的三段方案 2.4 s 走完审批并真实渲染。

## 28. FilmCraft 静帧（`MediaKind::Still`）到 AVE 静帧导入的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/settings.rs`（`ProjectSettings.default_still_duration = 5s`）、`crates/engine/src/settings/prefs.rs`（`TimelinePrefs::still_duration(rate)` 经 `duration_in` 换算并向下取整到整帧、至少一帧）、`crates/engine/src/commands.rs`（`full_duration` / `source_range`：静帧没有入出点时长为 Still Image Default Duration）、`crates/engine/src/clip_ops/common.rs`（`source_view` 与 `subclip` 把 `MediaKind::Still` 或 `duration <= 0` 一律按时长偏好的窗口看待）、`crates/engine/src/clip_ops/file.rs`（静帧忽略 `m.info.duration`，用 `still` 时长）、`crates/engine/src/media_pool.rs`（`still_geometry` 只读文件头拿尺寸与 EXIF 朝向，从不为一张图把解码帧留在池里）。

- 读出来的四条语义：
  - **静帧没有自己的时长**：`m.info.duration.0 <= 0` 与 `MediaKind::Still` 等价处理，放置时长为偏好值；改变的是「在时间线上停多久」，不是素材属性；
  - **时长对齐的是序列帧率**，不是静帧的（静帧根本没有帧率）：`still_duration(s.sequence_rate())`；
  - **静帧不提供帧率**：`SequenceSettings.frame_rate` 永远存在，静帧被排在它上面；
  - **几何探测不解码**：尺寸/朝向只读文件头。
- AVE 现状与差异：导入一张 PNG 以前会得到一条 `avg_frame_rate = 25/1`、无时长的视频流——那是 image2 解复用器的默认帧步，不是作者帧率；序列带不接受静帧（首段没有恒定帧率就拒绝建栅格），渲染器把一段 5 秒的「静帧片段」渲成一帧。
- 收敛方式：
  - **探测即定性**：`isStillDemuxer()` 认 `image2` / `image2pipe` / 一切 `*_pipe`（FFmpeg 里只有这些解复用器把文件读成「一张图」，也只有它们接受 `-loop 1`），命中时给视频流打 `still: true` 并**丢掉**解复用器自报的 25/1——理由与 FilmCraft 一致：静帧没有帧率，假装有 25fps 会让栅格选择、同帧率校验、时长对齐全部走错分支；
  - **栅格来自第一个带帧率的片段**（原先要求首段）：静帧与 VFR 片段都被 `fps` 重采样到该栅格；整条序列只有静帧时用 `STILL_ONLY_SEQUENCE_RATE`（30/1，FilmCraft 的 `SequenceSettings.frame_rate` 总有值，AVE 必须给幻灯片一个默认值），工作台与渲染器读同一个常量；
  - **默认停留 5 秒**（`STILL_DEFAULT_SECONDS`，FilmCraft 的 `default_still_duration` 同值），向下对齐栅格；静帧片段入点恒为 0，界面用「静帧」徽标替代入点输入框；
  - **渲染用 `-loop 1 -framerate <栅格> -t <窗口 + 1s>`** 把一张图铺成一段再走普通 trim；静帧为主的序列 `settb` 用栅格自身时基（图片解复用器自报 1/25，与 30fps 栅格混用会让 `xfade` 撞上两个时基）；
  - **静帧没有音轨**：混音走既有的 `anullsrc` 静音补位，所以静帧既能淡入淡出也能参与交叉淡化；`validateEditPlanSemantics` 不再要求静帧段带音轨，但非静帧段的要求不变。
- 未采用：项目级「静帧默认时长」设置（AVE 目前是契约里的共享常量，FilmCraft 存在 Project Settings / 用户偏好两处）、EXIF 朝向迁移、图片序列（编号文件按动画读入）、动画 GIF（`gif` 解复用器自带时长，仍当普通视频）。静帧的代理文件是一帧 mp4：时间线预览与缩略图仍按时间轴取帧，这条路径未单独验证。
- 实测：真实 FFmpeg 双段渲染（1s 视频 + 2s 橙图）成片 640×360 / 25fps / 75 帧 / 3.0s，静帧窗口内 1.5s 与 2.9s 的 `YAVG` 与橙图原图差 ≤ 4、前段 0.5s 差 > 20；静帧起头（2s 图 + 1s 30fps 视频 + 0.4s 交叉淡化）成片 30fps / 78 帧 / 2.6s，0.4s 仍是图、2.4s 已不是；Chromium 里导入 PNG 后 `+序列` 直接得到「1 段 · 总时长 5s · 30/1 fps 栅格」，逐段行没有入点输入框。

## 29. FilmCraft `Transition.duration` 到 AVE 逐剪辑点转场时长的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/track.rs`（`struct Transition { start, duration, align, reverse, from, to }`：区间与时长都挂在**每个**转场资产上）、`crates/project/src/settings.rs`（`default_transition_duration_frames = 24` 只是新转场的初始值）。

- 读出来的语义：FilmCraft 没有「序列转场时长」这种东西——序列级的数字只是默认值，写进转场后每个剪辑点各存一份；因此「开场 0.8s 慢化、中段 0.1s 快切、结尾 0.4s」是同一序列里完全正常的状态。AVE 之前是所有剪辑点共用一个时长（序列带上的一个输入框），逐点只能关不能改长短。
- 收敛方式：`SequenceClip.transitionLength?: string`（作者输入的秒数，`undefined` = 跟随序列带）。判断逻辑集中到新的 `planSequenceCuts(clips, rate, kind, bandFrames)`：逐剪辑点解析长度（空/不可读 ⇒ 跟随序列带）→ 向下对齐帧栅格 → 夹到两侧相邻片段各一半以内，返回 `{ index, kind, frames, duration, seconds }`。`sequenceTransitions`（方案）与序列带摘要（界面）都只读这一个函数，所以「摘要说的秒数」与「渲染器用的帧数」不会再分叉。
- 顺手修掉的一个真实缺陷：摘要以前用「最短片段的一半」估算统一时长（0.6s 输入 → 显示 0.5s），而构建器按每个剪辑点的两侧各一半夹（同一输入 → 12 帧 = 0.48s）。界面报 0.5s、渲染用 0.48s，两个数字都对不上。现在摘要打印的就是写进方案的秒数（0.48s）。
- 混合时长的摘要写法：各剪辑点秒数一致时沿用「N 个 0.4s 交叉淡化」；不一致时退化成「N 个 0.48s/0.2s 转场」，不假装它们一样长。
- 未采用：`align`（`Start at Cut` / `Center at Cut` 会改变成片时长与字幕时钟的推导，需要先决定 AVE 的成片时长定义）、`reverse`、同一剪辑点叠加多个转场。
- 实测：`web` 单测三段各 2s、剪辑点时长 0.8s 与 0.1s（0.1s 向下取整为 2/25s）→ 方案里两条 `transitionOperations` 的 `duration` 分别为 4/5 与 2/25；空字符串与 `abc` 都回落到序列带的 0.4s（10 帧）；被关掉的剪辑点不贡献时长。Chromium 里把第 2 段转场时长改成 0.2s → 摘要 `1 个 0.2s 交叉淡化`，切成黑场过渡后是 `1 个 0.2s 黑场过渡`，清空后回到 `1 个 0.4s 交叉淡化`，切成硬切后该输入框随转场一起消失。

## 30. FilmCraft `SequenceSettings.frame_rate` 到 AVE 可写序列帧率的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/sequence.rs`（`SequenceSettings { width, height, frame_rate, par, sample_rate, drop_frame, … }`，新序列默认 1920×1080 / 23.976）、`crates/engine/src/settings/prefs.rs`（`sequence_rate()` 是 `still_duration`、吸附、帧步进等一切时间换算的基准）、`crates/export/src/settings.rs` 的 `ExportSettings::resolve(seq_w, seq_h, seq_rate, seq_sr)`（`self.frame_rate.filter(valid).unwrap_or(seq_rate)`：导出帧率缺省就是序列帧率）。

- 读出来的语义：FilmCraft 的序列帧率是**工作栅格**——时间线上的 tick、静帧默认时长、吸附、`add_edit` 的帧步进都换算到它；导出那边再给一个可选覆盖，缺省沿用序列帧率。也就是说「序列帧率」不是导出选项，而是这条序列自己的定义性参数。
- AVE 现状与差异：AVE 没有序列设置，栅格是**推导**出来的（第一个带恒定帧率的片段；纯静帧序列用共享的 30）。这带来两个具体问题：一是「把 25fps 素材按 30 交付」做不到（只能先转码再导入），二是纯静帧序列的 30fps 是契约里发明出来的常量，作者没法改。
- 收敛方式：方案新增可选字段 `sequenceRate`（正有理数）。给了就同时是 (1) 每段被 `fps` 重采样的目标栅格、(2) 成片编码帧率；缺省沿用推导规则，因此所有旧方案无需迁移、RPC 表面不变（`estimate_timeline` 直接吃 draft，不关心帧率）。`describeSequence` / `razorSequence` / `buildSequenceDraft` 接受作者帧率，界面据此排版并把 5 秒静帧默认、`+序列` 入点、转场整帧夹取全部落到新栅格上。
- 一个刻意不做的事：FilmCraft 里「导出帧率 ≠ 序列帧率」的二次覆盖没有跟进。AVE 的渲染器只跑一条时基（`xfade`/`concat` 都要求单一栅格），同时保留两个帧率会让「记录时间＝成片时间」这条不变量失效；真要支持时正确做法是把序列帧率与交付帧率分开存，并允许交付帧率成为序列帧率的整数倍或约数（否则就要在两处做不同取整）。这条写在 demo/04 里而不是留给读者猜。
- 单段序列为什么也要对齐：作者钉住帧率后，成片会被按该帧率编码，若片段时长不是整帧，编码器会补帧或丢帧，成片长度就不再等于方案写的数字。所以 `validateEditPlanSemantics` 在作者帧率存在时对单段也检查整帧（无作者帧率时单段仍保留源时基，行为不变）。
- 实测：真实渲染 25fps 素材的 1s+1s 方案、作者帧率 30 → `avg_frame_rate` 与 `r_frame_rate` 都是 `30/1`、60 帧、总时长 2.0s（重采样而非拉伸）；`web` 单测 0.1s 片段在 25fps 栅格下取 2 帧（2/25s）、在 30fps 下取 3 帧（1/10s）、在 60fps 下 6 帧；`domain` 单测作者 30fps 接受 2.0s+1.4s、拒绝 1/25s、拒绝 `{0/1}`；Chromium 里「帧率」下拉切到 30 后摘要 `30/1 fps 栅格`，切回跟随素材后 `25/1 fps 栅格`。

## 31. FilmCraft `TrackItem.speed` 到 AVE 逐段变速的收敛（2026-12-01）

源码对象：`filmcraft/crates/project/src/track.rs`（`TrackItem { start, duration, source_in, speed, reverse, frame_hold, … }`：`duration` 是时间线长度、`speed` 是这个片段的播放倍率、`reverse`/`frame_hold` 是另外两件事）、`crates/engine/src/sequence_tools.rs` 的 `timeline_time_of`（`start + (src − source_in)/speed`）、`crates/engine/src/keyframe_move.rs`、`crates/engine/src/presets.rs`（工具函数一律用 `duration × speed.abs()` 算消耗的素材）。

- 读出来的语义：
  - **长度与素材是两件事**：时间线上占 `duration`，读进来的素材是 `duration × speed`；
  - **倍率是每个片段自己的**，同一轨可以一段 0.5× 一段 2×；
  - **反向与定格不是变速**：`reverse` 单独一列，`frame_hold`（定格帧）也是单独状态，`speed <= 0` 被视为无效。
- AVE 现状与差异：`sourceRange.duration == recordRange.duration` 是写死的不变量，`assertRenderablePreview` 明确拒绝「Retiming is not supported by this preview profile」——文档也写着「该预览档不支持变速」。于是想快放/慢放只能先在外面转码再导入。
- 收敛方式：
  - **契约**：trim 上加可选 `speed`（正有理数，允许 0.25×–4×），缺省 1×；
  - **领域**：不变量从「相等」放宽成 `sourceRange.duration == recordRange.duration × speed`（1× 时退化成原规则，旧方案无感）；音轨操作必须复制所属 trim 的源区间（声音跟着画面一起变速）；`0.25 ≤ speed ≤ 4` 才可渲染；
  - **渲染器**：`trim` 出消耗的源区间后 `setpts=(PTS-STARTPTS)/speed` 把时间戳压回片段时长，声音在 `atrim` 后串 `atempo`（0.5–2 单段，之外按 2 或 0.5 分段串联，保音高）；**变速段必定补一格 `fps=<栅格>`**——压密的时间戳如果不重采样，编码器只能猜该丢哪一帧，QA 的「时长 = 方案时长」就会失败（第一次实现正是这么挂的）；
  - **工作台**：速度按钮按 0.5× → 1× → 2× 循环，1× 等于清空字段；`describeSequence` 把 `sourceRange.duration` 算成 `record × speed`，razor 切开时右半的源起点按 `左半时长 × speed` 前进；`resolveSequence` 向 daemon 请求的是**素材窗口**（`sequenceSourceRequest`），再把夹过界的答复除回时间线长度（`sequenceClipFromResolved`），因此「2× 但素材不够长」会老老实实缩短片段而不是渲染出半段；静帧没有源时间，变速按钮不出现、`describeSequence` 直接报错。
- 未采用：`reverse`（需要 `-vf reverse` 或按帧倒排，代价与音高处理都不一样）、`frame_hold` 定格、任意浮点倍率（`atempo` 单段只吃 0.5–2，任意倍率要串联到非整数段，误差会累积到帧边界）、`maintain_pitch` 开关（AVE 一律保音高）。
- 实测：红/柠檬/蓝各一秒的素材放进 **1.4 s 的 2× 片段**（消耗 [0, 2.8)）真实渲染，成片 25fps / 35 帧 / 1.4 s，`YAVG` 在 0.2 s 是红（<110）、0.7 s 是柠檬（110–190）、1.3 s 是蓝（<70）——同一段 1.4 s 原速只到得了红与柠檬，所以这三条断言只有真变速才成立；`web` 单测固定 2× 片段 `sourceRange.duration` = 4 s 而槽仍是 2 s、0.5× 是 1 s、`abc`/`0` 回落到 1×、razor 切开后右半源起点 2 s、静帧变速被拒、`resolveSequence` 的请求/回填换算；`domain` 单测确认 2× 接受 4 s 源、拒绝 2 s 源（不满足 `record × speed`）、5× 与 1/8× 被拒。

## 32. Planner 的系统提示为何必须与线格式同步（2026-12-02）

源码对象：`paseo/`（Planner 的提示词是它唯一的能力说明书：计划器看不到渲染器源码，只能读到 prompt 与工具 schema）、`services/planner-worker/src/prompt.ts` 与 `src/tool-schemas.ts`、`packages/contracts/src/edit-plan.ts`。

- 读出来的语义：
  - **计划器是一个只有 schema 的 agent**：它不读代码、不看渲染器，能做的只有填字段。字段没被提示词提到，等于不存在；提示词写错一条不变式，模型就会稳定地产出被领域层拒绝的方案；
  - **提示词与线格式是两份拷贝**：`EditPlanDraftV1` 长出新字段（`sequenceRate`、`outputFrame`、`outputQuality`、`trimOperations[].speed`）时，schema 自动带上，但提示词不会——两端就漂移了。
- AVE 现状与差异：最近五个迭代新增的旋钮全部只落在契约与渲染器里，`videoPlannerPrompt` 的「已验证能力」仍停在序列栅格与交叉淡化之前；它甚至写着转场「时长不超过任一侧片段时长」，而领域层当时只在**工作台**侧夹到一半。另外静帧导入后提示词仍暗示「任何片段都能变速」，模型照写就得到 `CAPABILITY_UNAVAILABLE` 或一段没有时钟的画面。
- 收敛方式：
  - **提示词按能力清单重写**：栅格（`sequenceRate`、静帧不供帧率、单段也要整帧）、静帧（`still: true`、`sourceRange.start` 必须 0、无 `speed`）、变速（`sourceRange.duration = recordRange.duration × speed`，音轨操作复制同一窗口，0.25×–4×）、转场（时长不超过任一侧片段时长）、交付（`outputFrame` 偶数边、`outputQuality` 三档），并新增第 6 条规划规则「可选字段只在用户明确要求时写，省略即默认」——否则模型会把 `outputQuality: "standard"` 当默认值写满每个方案，交付档位就再也回不到「不写」；
  - **两处校验补洞**（提示词暴露出来的正是领域层没守住的）：转场不得长于任一侧片段（此前只有工作台夹紧，手写方案或模型方案能绕过），静帧不得带 `speed`（此前静帧只是不显示按钮）；
  - **漂移自身变成用例**：`planner-worker` 新增守护测试，把 `submit_edit_plan` 的线格式里出现的每个旋钮名与提示词正文对齐（`sequenceRate`/`outputFrame`/`outputQuality`/`audioTrackOperations`/`transitionOperations`/`trimOperations.items.speed`），并要求提示词写出 `recordRange.duration × speed`、`整帧`、`sourceRange.start 必须是 0`、`省略即默认`——下次契约再长字段，这条测试会先红。
- 未采用：让计划器读渲染器源码或跑 FFmpeg 试错（越权且不可复现）、把提示词做成运行时可配（`videoPlannerPromptSignature()` 进快照后，可变提示词会让同一方案的 `planHash` 失去意义）。
- 实测：`planner-worker` 11 项通过（新增守护用例断言 64 位十六进制提示词签名、6 个旋钮名与 4 条规则文案）；`domain` 单测新增「转场 2.0s 去衔接 1.4s 邻段」被 `/cannot be longer than either clip/` 拒绝、静帧 2.0s 单独合法但带 `speed = 2×` 被 `/still picture cannot carry a playback speed/` 拒绝。

## 33. FilmCraft `History` 到 AVE 序列带撤销/重做的收敛（2026-12-02）

源码对象：`filmcraft/crates/engine/src/lib.rs`（`History { undo, redo, limit, merge_key }`、`UndoMark`、`Session::edit / edit_merged / undo / redo / undo_mark / revert_to`、`fix_state`）、`crates/engine/src/shortcuts.rs`（快捷键表的 snapshot undo/redo）、`crates/engine/src/history_tests.rs`。

- 读出来的语义：
  - **每一步是整份快照加一个标签**：`undo: Vec<(label, Arc<Project>, command_id)>` 存的是**编辑前**的工程，`redo` 存的是编辑后的；标签就是那条命令的名字，History 面板据此画出图标与文案；
  - **合并不是去重**：`edit_merged(label, key, f)` 只有在「`merge_key` 相同**且**栈顶标签也相同」时才把这次编辑并进上一步，所以一次拖拽/连续输入是一步撤销，而两次不同操作即使复用同一个 key 也不会被吞；
  - **撤销/重做都清 `merge_key`**，新编辑直接丢弃 `redo` 分支；
  - **撤销后要修状态**（`fix_state`）：选中的 mask/effect 可能已经不在了。快照恢复不能只换数据，还得把指向旧数据的编辑器状态作废。
- AVE 现状与差异：序列带的所有编辑都是 `setSequence(...)` 直接改 React 状态——移除、清空、切开、重排一旦点错就只能重新搭；`TimelineDeck` 里连"上一步"的概念都没有，侧车字幕、画幅、变速全都一样。另一方面 AVE 的可撤销对象比 FilmCraft 窄得多：一次编辑只动一个值（片段列表），没有选中态、没有 mask、没有跨对象引用。
- 收敛方式：
  - **一步 = 一份片段列表快照 + 标签**：`recordSequenceEdit(history, before, after, label, mergeKey?)` 把 `before` 压进 `undo`、丢弃 `redo`；标签由调用点写成操作者能读的话（`追加「a.mp4」`、`移除第 2 段`、`清空序列`），撤销按钮直接显示「撤销上一步：移除第 2 段」；
  - **合取条件照抄参考**：`mergeKey === history.mergeKey && 栈顶 label === label`，配合 `transition-length:<id>` / `range:<id>` / `caption:<id>` 三个 key，连续输入是一步，换字段就另起一步；`undo/redo` 丢掉 `mergeKey`；
  - **空操作不入栈**：`sameSequenceClips` 做按键名排序后的结构比较——`{ ...clip, x }` 会改变键序，用 `JSON.stringify` 直接比会把"什么都没改"记成一步；
  - **上限 50 步**（参考有 `limit`，超出丢最旧）；撤销一个不存在的东西返回 `null` 而不是抛错；
  - **按钮放在时间线工具栏而不是序列带里**：清空序列会把带本身从 DOM 里去掉，按钮挂在带里就等于"最该撤销的那一刻正好没有撤销键"——这条是写 e2e 时才发现的真实缺陷；
  - **不改 RPC**：撤销只作用于工作台内存里的片段列表，方案仍然只在「提交」时生成，所有审批/Revision 语义不变。
- 未采用：FilmCraft 的 History 面板（列出全部历史步骤并跳转、`revert_to(mark)` 取消一次手势）、`command_id` 图标、在 daemon 侧做 undo（AVE 的工程事实源是 Revision + 审批，客户端撤销不应改写已提交的 Revision）；画中画/成片尺寸/画质/转场带开关这些**不在片段列表里**的状态暂不进历史，边界写在 progress。
- 实测：`web` 单测（11 项）覆盖「追加是一步」「键序不同不算编辑」「两次同 key 输入合成一步且撤回手势前的值」「undo 后 redo 可回来、新编辑清空 redo」「空栈 undo/redo 返回 null」「超过 50 步丢最旧」；Chromium 用例在真机工作台里：追加 → 撤销（带名字）→ 重做 → 追加第二段 → 清空（带消失）→ 工具栏撤销恢复两段 → 在「逐段」改时长两次后 `Ctrl+Z` 一步回到 3s → `Ctrl+Shift+Z` 回到 3.48s → 移除一段后重做键变灰。

## 34. FilmCraft `TrackItem.reverse` 到 AVE 逐段倒放的收敛（2026-12-02）

源码对象：`filmcraft/crates/project/src/track.rs`（`TrackItem { source_in, duration, speed, reverse, frame_hold }`、`moving_source_time_at`：`source_in + duration × |speed| − scaled − 1`、`source_out = source_in + duration × |speed|`）、`crates/project/src/track.rs::TransitionAlign`（同文件里与倒放并列的另一个"时间方向"概念）。

- 读出来的语义：
  - **`reverse` 是一列布尔，不是负 `speed`**：注释写着"Negative = reverse"，但真正被读取的是独立的 `reverse`，`speed` 只取 `abs()`——所以倒放与变速可以同时成立（2× 倒放 = 以两倍速回放同一窗口）；
  - **倒放不改素材窗口**：`source_out()` 与正向完全相同，`moving_source_time_at` 只是把时间线时间**从窗口末尾往回数**，并 `− 1` 让最后一帧正好落在出点上（其 tick 是左闭右开，不减就会越界一帧）；
  - **与 `frame_hold` 正交**：`frame_hold` 是冻结某一帧，`effect_time_at` 只在 Hold Filters 时受影响；倒放完全不碰它。
- AVE 现状与差异：契约里只有 `speed`（正有理数）与 `reverse: false` 的缺省；渲染器一律从 `sourceRange.start` 正向读窗口，`setpts` 只做压/拉时间戳。用户想倒放只能先在外面转码再导入，且导入后素材哈希、入点、变速全部重算。
- 收敛方式：
  - **契约**：`trimOperations[].reverse?: boolean`（FilmCraft 的同名列），缺省即正向；`sourceRange` 语义不变——仍然正向声明"读哪一段素材"，`recordRange.duration` 仍是时间线长度；
  - **领域**：三条不变量——静帧不能倒放（没有时间轴可倒）、单段倒放不超过 30 秒（`reverse` 必须先缓冲整段，边界写进契约）、`reverse` 只写在 trim 上（写在 `audioOperations` 上会被拒，因为渲染器只看 trim 的旗标，写错地方等于静默失效）；
  - **渲染器**：画面链在 `trim` 之后插 `reverse`、在 `setpts/speed` **之前**，于是"倒着播的窗口"再被变速压进槽位；声音链在 `atrim` 之后插 `areverse`，`atempo` 依旧保音高。参考里那个 `− 1` tick 不需要移植：FFmpeg 的 `reverse` 缓冲后自己重新打时间戳，窗口仍是左闭右开，不存在半帧越界；
  - **工作台**：逐段行的 `⇄` 按钮（静帧不出现），摘要显示「N 段倒放」；方案里只在为真时写 `reverse: true`，正向不写字段，旧方案哈希不变。
- 未采用：`speed` 取负数表达倒放（参考自己的读取路径都只看 `reverse`，两套表达会分叉）、`frame_hold` 定格（另一件事，见 §31 的未采用清单）、对整条序列一次性倒放（那是"倒放成片"，应在导出层做，而不是逐段旗标）。
- 实测：`daemon.e2e` 用红/柠檬/蓝各一秒的素材渲染同一段 1.4 s 窗口两次——第一段正向 `[0,1.4)`、第二段倒放 `[1.4,2.8)`：0.2 s 红（`YAVG` < 110）、1.3 s 柠檬（110–190）、**1.5 s 蓝（< 70）**、**2.7 s 柠檬（> 110）**；后两条正是"从窗口末尾往回播"的唯一解，正向渲染会把它们对调；成片仍 25fps / 70 帧 / 2.8 s，说明倒放只改帧序。`domain` 单测覆盖「静帧倒放被拒」「31 s 倒放被拒」「2 s 倒放通过」「audioOperations 带 reverse 被拒」；`web` 单测覆盖「倒放不改 sourceRange.duration」「方案写 `reverse: true`」「正向不写字段」；`planner-worker` 的旋钮守护断言提示词里出现 `trimOperations[].reverse` 与「静帧不能倒放」。

## 35. FilmCraft `ExportSettings.range` 到 AVE `outputRange` 的收敛（2026-12-02）

源码对象：`filmcraft/crates/export/src/format.rs`（`ExportSettings.range: Option<TimeRange>`，注释写着"Timeline range (default: In/Out if set, else the whole sequence)"、`validate()` 调 `validate_range`）、`crates/export/src/run.rs`（`export_range`：显式 range 优先，否则 mark_in/mark_out（出点 +1 帧、至少一帧），否则整条序列；`validate_range`：起点 ≥ 0、时长 > 0、终点不溢界；`frame_span`：把时间区间换算成整数输出帧 `[f0, f1)`）、`crates/export/src/settings_tests.rs`（range 与文件名/编码参数的组合用例）。

- 读出来的语义：
  - **区间是"取哪一段写出去"，不是"时间线多长"**：序列的 item、duration、字幕、转场全都不动，只有导出那一步按 range 裁剪；
  - **显式区间压过 In/Out 标记**，两者都没有就是整条序列——默认值不是"从头开始"，而是"全长"；
  - **两端会被换算成输出帧边界**（`frame_span` 用 `frame_at(start)` 与 `frame_at(end-1)+1`），所以区间不是随便的浮点秒；
  - 区间只做形状与边界校验（`validate_range`），"是否在序列内"由 `q.check_bounds()` 保证。
- AVE 现状与差异：方案只能交付整条成片；`deliverExport` 把审过的成片字节原样打包，因此"只交前 15 秒 / 中间这一分钟"只能在别的工具里再剪一刀，或者把片段重新搭一遍（丢掉原始入点与字幕时间）。
- 收敛方式：
  - **契约**：`EditPlanDraftV1.outputRange?: TimeRange`（program 时间），缺省 = 整条成片，旧方案与旧哈希不变；
  - **领域**：非负起点 + 正时长、两端落在栅格整帧上（多段用 `sequenceRate`，单段用它自己的恒定帧率——单段方案也能交一段区间；纯 VFR 节目没有帧边界，直接拒绝并要求改成裁剪）、起点 + 时长不超过程序时长；
  - **渲染器**：程序照常拼完（每段裁剪、转场、叠加、音轨推子都不变），最后对 `[vcat]` 做 `trim=start:duration,setpts=PTS-STARTPTS`、对混好的 `[aprogram]` 做 `atrim=start:duration,asetpts=PTS-STARTPTS`；QA 的期望时长从"程序时长"换成"区间时长"，所以这条不变量仍然只有一个来源；
  - **字幕**：cue 仍是 program 时间的事实，交付时按区间起点平移并被区间裁掉（头被切、尾被切、完全在外就消失）——和画面走同一条规则，烧录与侧车都一致；
  - **工作台**：序列带动作行新增「区间 起 / 长」两个输入（空 = 全长），两端向下对齐帧栅格后在摘要显示「区间 0.4s 起 · 1s 长」；用了派生栅格（"跟随素材"也有栅格），所以不必先钉帧率。
- 未采用：In/Out 标记（AVE 的序列带没有 mark in/out 状态，显式区间就是入口；等标记进方案时再让标记做缺省区间）、按输出格式各自的区间（AVE 的交付链路只有一条成片）、交付时重编码（`deliverExport` 必须继续原字节打包）。
- 实测：`daemon.e2e` 用红/柠檬/蓝各一秒的三秒节目只交付中间一秒：成片 **25 帧 / 1.0s**，0.1s 与 0.9s 的 `YAVG` 都落在柠檬区间（110–190）——红被丢在区间之前、蓝被丢在之后，只有真的裁过程序才成立；原本在 program 1.2–1.8s 的侧车 cue 回读为 `00:00:00,200 --> 00:00:00,800`，说明字幕跟着区间走；越界区间（2s 起 + 2s 长）在 `submit_plan` 阶段被 `/must fit inside the program/` 拒绝，全片仍可解码。`domain` 单测覆盖合法 0.4s/1.4s、越界、非整帧（0.1s = 2.5 帧）、负起点、零时长、纯 VFR 无帧边界六种；`web` 单测覆盖「空字段 = 全长」「1.5s 落成 37/25s」「只写起点报错」「不足一帧报错」「无栅格报错」与「方案写/不写 `outputRange`」；Chromium 用例在序列带填入 0.4 / 1 后断言摘要「区间 0.4s 起 · 1s 长」，清空后消失。

## 36. FilmCraft `CaptionStyle.color` / `outline` 到 AVE 字幕颜色与描边的收敛（2026-12-02）

源码对象：`filmcraft/crates/project/src/caption.rs`（`CaptionStyle { font, size, color: [u8;4], background, background_color, align, anchor, margin, line_spacing, outline: f32, outline_color: [u8;4], font_style }`、默认值 `size 54 @1080`、`color` 纯白、`background true` + 半透明黑、`outline 0.0`、`anchor Bottom`）、同文件的 `CaptionAlign`／`CaptionAnchor` 枚举与 `from_name` 的宽容解析。

- 读出来的语义：
  - **颜色是 sRGB+alpha，描边是"1080 行下的像素宽度"**：两者都不属于某个字体档位，而是和字号、位置并列的独立旋钮；
  - **默认是白字 + 无描边 + 半透明底色**：底色是 FilmCraft 的默认，但它是**另一件事**（`background`），不是描边；
  - **颜色和描边互不推导**：`outline 0` 不代表没有颜色，反之亦然。
- AVE 现状与差异：`CaptionStyle` 只有 `anchor` 与 `size` 两档，ASS 样式行把 `PrimaryColour` 写死 `&H00FFFFFF`、`Outline` 写死 `1`——用户只能选"字多大、放哪儿"，不能"黄字、加粗边"。FILM 的 `background` 在 AVE 的 ASS 行里也没有对应的 `BorderStyle`（一直是 1 = 描边+阴影，`BackColour` 不生效）。
- 收敛方式：
  - **契约**：`CaptionStyle` 新增可选 `color: "white"|"yellow"|"black"` 与 `outline: "none"|"thin"|"thick"`；`resolveCaptionStyle` 改成 `{ ...DEFAULT, ...cue.style }`，所以只写"顶部大字"的 cue 仍然拿到完整的四个字段，渲染器不必再猜；
  - **ASS**：`PrimaryColour` 由颜色决定（`&H00FFFFFF` / `&H0000FFFF` / `&H00000000`，ASS 是 `&HBBGGRR`），`Outline` 由描边决定（0 / 1 / 3）；默认白 + 细时**样式名与样式行与旧脚本逐字节相同**，因此旧方案的 recipe 哈希不变、旧的像素用例不改；
  - **样式名**：只有非默认项才进名字（`AveBottomMediumYellowThick`、`AveBottomMediumBlackNone`），默认仍是 `AveBottomMedium`——名字是样式去重的 key，也是渲染器 trace 的名字；
  - **工作台**：字幕行新增「颜色」「描边」两个下拉（仅烧录可用，侧车禁用），摘要按非默认项追加「·黄字·粗边」；
  - **提示词**：`style` 的形状补全到四个字段，漂移守护断言 `color`/`outline` 的枚举确实出现在提示词与线格式里。
- 未采用：`background` 底色（FilmCraft 默认开，但 AVE 的 ASS 行是 `BorderStyle 1`；底色要另开 `BorderStyle 3` 并重新校准所有像素用例，留作独立一轮）、任意 sRGB 颜色与任意描边像素（契约里只放 libass 能精确复现的档位）、`font`/`font_style`（AVE 目前只用内置 Arial，字体打包还没做）。
- 实测：`daemon.e2e` 在柠檬底色上用三条同一位置、同一字号的 cue 各改一个旋钮——白字粗边 / 白字无描边 / 黑字粗边，只渲染一次，量下三分之一的 `YMIN`/`YMAX`：白字粗边 `{5, 240}`（白字顶到 240、黑边压到 5）、白字无描边 `{137, 240}`（最暗就是卡片本身，没有黑边）、黑字粗边 `{8, 153}`（没有白字，最亮仍是卡片）；成片仍 75 帧 / 3.0s 且不含字幕流。`caption-ass.test.ts` 断言 `PrimaryColour`、`Outline` 字段与样式名（含"只写位置"时回落到 `AveTopLarge`、白/1）；`planner-worker` 的线格式断言补上两个枚举；Chromium 用例在字幕行选中「黄 / 粗」后摘要变为「字幕 2 条 · 烧录顶部大·黄字·粗边」，侧车模式下两个下拉禁用。

## 37. FilmCraft `CaptionStyle.background` 到 AVE 字幕底色的收敛（2026-12-02）

源码对象：`filmcraft/crates/project/src/caption.rs`（`background: bool` 与 `background_color: [u8;4]`，默认 `true` + `[0,0,0,191]`；`outline: f32` 是另一件事）。

- 读出来的语义：**底色与描边是两个开关**，FilmCraft 的默认组合是"75% 黑底 + 无描边"，而 AVE 此前连底色都没有——ASS 行一直是 `BorderStyle 1`（只描边），`BackColour` 写了也不生效。
- ASS 的表达边界：libass 用同一个 `BorderStyle` 二选一——`1` 描字边、`3` 画字底框，且 `Outline` 在 `3` 下变成"框的边宽"。所以"文字描边 + 底色"这两件事在 ASS 里**不能同时存在**，不像 FilmCraft 那样可以叠加。
- 收敛方式：
  - **契约**：`CaptionStyle.background?: "none" | "box"`，缺省 `none`（旧方案与旧哈希不变）；文档写明"开了色块就不用文字描边"；
  - **渲染器**：`box` → `BorderStyle 3`、`BackColour &H40000000`（FilmCraft 的 191/255 alpha → ASS 透明度 64）、框边宽取 `max(2, outline 档位)`——`none` 也要 2 单位才能在字周围留出可读的条；`none` → 保持 `BorderStyle 1`、`&H80000000`、`Outline` 按档位；
  - **样式名**：`box` 以 `Box` 后缀进入名字（`AveBottomMediumBox`、`AveBottomMediumYellowThickBox`），默认仍无后缀——名字是去重 key，也是 trace 的名字；
  - **工作台**：字幕行新增「底色」下拉（无色 / 黑底，仅烧录），摘要追加「·黑底」；提示词里的 `style` 形状补上第三个枚举，漂移守护同步断言。
- 未采用：任意底色颜色与透明度（`background_color` 的 sRGB+alpha 全开需要再开一组 `BackColour` 档位，等有真实需求再做）、把底色与描边同时画出来（ASS 表达不了，硬凑要画图形层，收益不值）、`line_spacing`／`margin` 比例旋钮。
- 实测：`daemon.e2e` 在柠檬底色的四秒节目上放四条同位置同字号的 cue（白字粗边 / 白字无描边 / 黑字粗边 / 白字黑底），一次渲染量下三分之一：`{5,240}`、`{137,240}`、`{8,153}`、**`{9,239}`**——黑底那条没有任何文字描边，却把带内最暗值从 137 压到 9，而白字仍顶到 239；成片 100 帧 / 4.0s 且不含字幕流。`caption-ass.test.ts` 断言 `BorderStyle`/`BackColour`/框边宽（`none` 仍 2、`thick` 变 3）与 `Box` 样式名；Chromium 用例选「黑底」后摘要出现「·黑底」，切回无色后消失。

## 38. FilmCraft `Track.locked` 到 AVE 序列带编辑拒绝的收敛（2026-12-02）

源码对象：`filmcraft/crates/engine/src/commands.rs`（`Track { locked, sync_lock }`；每个改动片段的命令在入口 `if tr.locked { return Err(edit::EditError::Locked) }`，批量命令对锁定的片段 `continue` 并在"一个都没动"时整体报 `Locked`；`#2960` 的注释说明 UI 侧要把命令**灰掉**而不是静默失败）、`crates/project/src/track.rs`（`locked` 与 `sync_lock` 是两件事：前者禁止改这条轨，后者让联动轨跟着动）。

- 读出来的语义：**锁是"这条轨上的编辑被拒绝"，不是"不能播/不能导出"**；拒绝是**命令级**的，一个入口判定，所有按钮共享同一条理由；越权时给的是明确错误（`EditError::Locked`），而不是什么都不发生。
- AVE 现状与差异：时间线左侧的「锁」只挡住源素材的拖动裁剪与 I/O 打点，序列带的追加、移除、重排、切开、清空、逐段参数全都照改不误——同一条轨上有两套规则；而且被挡的 I/O 打点是**静默 return**，用户看不出为什么没反应。
- 收敛方式：
  - **一个判定点**：`editSequence`（序列带唯一的变更入口）在 `v1Locked` 时直接拒绝并给出理由，于是追加/移除/重排/切开/清空/逐段区间/画幅/旋转/变速/增益/静音/转场/字幕/反向全部覆盖，不需要给十几个按钮各写一遍；
  - **理由要留下**：拒绝写进独立的 `sequenceLockNotice`（序列带错误槽显示），因为各 handler 成功路径都会清 `sequenceError`，共用那个槽会被清掉——这是第一次 e2e 失败暴露出来的真实缺陷；
  - **I/O 打点不再静默**：锁定状态下 `markIn`/`markOut` 改为在状态栏说明原因；
  - **未锁定不回退**：解锁后同一次点击立刻生效，撤销/重做不受锁影响（它们恢复快照，不是编辑轨道）；
  - **序列带显示「锁定」徽标**，把"为什么点不动"放在视线里。
- 未采用：FilmCraft 的 `sync_lock`（AVE 只有一条主轨 + 一条叠加轨，叠加轨没有联动项）、把锁定写进方案（锁定是编辑期约束，不是渲染事实；daemon 不该因为工作台锁了轨就拒绝一份合法方案）、整屏灰掉命令（AVE 的序列带按钮没有命令注册表，统一拒绝+徽标是同一语义的更小实现）。
- 实测：Chromium 用例在真实工作台里把 V1 锁上 → 序列带出现「锁定」徽标；点「移除第 2 段」出现「V1 已锁定：先解锁（时间轴左侧「锁」）才能修改序列。」且仍是 2 段；点「清空」仍是 2 段；点「前移第 2 段」顺序不变；解锁后同一次「移除」立刻生效（1 段），再追加回 2 段 / 3s 继续走完原有用例。`npm test` 23 文件 / 134 用例通过（用例总数不变：改的是既有 Chromium 用例内部断言）。

## 39. FilmCraft 的序列 In/Out 点 → AVE 交付区间的缺省来源（2026-12-02）

源码对象：`filmcraft/crates/export/src/run.rs`（`export_range` 的优先级 `settings.range` → 序列 `mark_in`/`mark_out` → 整条序列；`validate_range` 只守非负/正时长/不溢出；`frame_span` 用 `frame_at(end - 1) + 1` 把区间变成帧号）、`crates/project/src/sequence.rs`（`mark_in: Option<Tick>`、`mark_out: Option<Tick>` 是序列自己的字段）。

- 读出来的语义：**三条**，且都不是 AVE 现在的样子：
  1. **优先级是三层**，不是两层：显式 `range` 赢过标记，标记赢过全长。AVE 的契约注释早就写着"explicit range wins over the In/Out marks"，但工作台里根本没有标记，那句话一直是空头承诺；
  2. **出点是含当帧的**（`b = mark_out + frame_duration`），所以标在 1.5s 上、25fps 下交付到 1.54s——不是 1.5s。少加这一帧，用户标出的"最后一帧"就永远不会出现在成片里；
  3. **只标一头也成立**：没标入点就从 0 开始（`mark_in.unwrap_or(0)`），没标出点就到序列末尾（`q.duration()`）。
- AVE 现状与差异：交付区间只有工作台的两个手填输入框（`成片区间起点` / `成片区间长度`），标量必须自己算；序列带里唯一能读的"成片时间"是「切开位置」输入框，却藏在「逐段」面板里，而它是**序列的播放头**——不是某个片段的属性。
- 收敛方式：
  - **领域（纯函数）**：`sequenceMarkedRange(markIn, markOut, rate, programSeconds)` 在帧栅格上取 `floor`，出点 `+1` 帧后再算帧数，超出成片的一端被裁到成片（daemon 的 QA 是拿成片流长度与方案区间比对的，越界的标记会让"期望=区间时长"当场失败）；入点落在成片之外、出点早于入点两种错误**明确拒绝**而不是夹成一帧——FilmCraft 夹是因为它的标记来自播放顺序，AVE 的标记是两个按钮按任意顺序按下的，夹成 1 帧会被读成"按钮没反应"；
  - **成片时钟去重**：新增 `dissolvedProgramSeconds(totalSec, cuts)`，把「记录总长 − 各转场长度」从 `TimelineDeck` 的内联写法提成共享函数，序列带游标、画中画起点、入出点三处都读它（此前画中画边界用的是内联副本）；
  - **工作台**：序列带新增常驻的「游标@」输入（原「切开位置」移出「逐段」面板——序列播放头不是逐段参数）与「入点 / 出点 / 清标记」三个按钮，标记值以 `入 0.5s · 出 1s` 的 chip 显示；摘要写成 `区间 0.48s 起 · 0.56s 长（入/出点）`，手填时写 `（手填）`，让"这个数字从哪来"可见；
  - **优先级落地**：`sequenceRange = 手填 ?? 标记 ?? 全长`，一次点击改不动标记时给出理由（"出点要在入点之后：先把成片游标移到入点右边，再标出点。"）；
  - **标记是序列的字段**：清空序列（或删到 0 段）时标记一起清掉，坐标变动只在读取时按成片裁，因此编辑片段不必重算标记；
  - **预估行说实话**：daemon 的 `summarizeDraftTimeline` 给的是**节目**长度（`effectiveMainDurationSeconds`），不是交付文件长度；工作台在区间存在时补「（交付 0.56 秒）」，避免"序列预估输出 2.6 秒"被读成文件时长。
- 未采用：把标记写进 daemon（`mark_in`/`mark_out` 要新字段甚至新 RPC，而 RPC 面固定 63 个；序列带本身就是工作台的会话态，标记跟着它走）、FilmCraft 的 `validate_range` 溢出语义（AVE 的区间已是 `Rational`，溢出在 Zod 层就被拒）、把 `outputRange` 也塞进 `estimate_timeline` 的返回值（改契约字段会动 R0 fixture，收益只是少算一次减法）。
- 实测：`web` 单测把 3.0s 成片 / 25fps 钉住四组值——只标出点 1s → `0 … 26/25`（含当帧）、只标入点 0.5s → `12/25 … 63/25`、两头都标 → `12/25 … 56/25`（14 帧）、出点写 9s → 与"只标入点"逐字节相同；入点 3s、出点早于入点、缺栅格三种拒绝；并断言 `buildSequenceDraft` 带上标记区间时 `outputRange` 与手填完全一致，`dissolvedProgramSeconds(3, [0.4, 0.4])` = 2.2。Chromium 用例在真实工作台里：游标 0.5 标入点 → 摘要 `区间 0.48s 起 · 2.12s 长（入/出点）`；游标 1 标出点 → `0.48s 起 · 0.56s 长（入/出点）`；再手填 0.4/1 → `（手填）`，清空手填 → 回到 `（入/出点）`；点「预估时长」→ daemon 回 `序列预估输出 2.600 秒（交付 0.56 秒） · 2 段`（真实 `video.v1.estimate_timeline` 往返，证明带区间的草稿被契约接受）；游标 0.2 标出点被拒且 chip 仍是 `出 1s`；清标记后摘要与 chip 一起消失。

## 40. FilmCraft `ExportSettings.scaling` → AVE 成片铺满方式（2026-12-02）

源码对象：`filmcraft/crates/export/src/settings.rs`（`enum Scaling { ScaleToFit(default), ScaleToFill, StretchToFill }`，`serde(rename_all = "camelCase")` 所以线格式是 `scaleToFit`/`scaleToFill`/`stretchToFill`）、`crates/export/src/pipeline.rs`（`Geometry::new`：`scaleToFit` 取 `min(fx,fy)`、`scaleToFill` 取 `max(fx,fy)`、`stretchToFill` 取 `(fx,fy)`，再由 `content`+`offset` 推出"画多大、被裁多少"）。

- 读出来的语义：**序列的画幅**（`SequenceSettings`）与**怎么装进交付画幅**是两件事。前者决定节目本身多大，后者只在交付尺寸与节目比例不同时才有内容可做：等比缩小到整幅可见（补黑边）、等比放大到填满（裁掉溢出）、或非等比拉伸。默认是**补黑边**，所以"填满"是用户显式要求的结果，不是偷偷裁掉客户的画面。
- AVE 现状与差异：`outputFrame` 只有一种装法——`scale=...:force_original_aspect_ratio=decrease,pad=...`（等价 `scaleToFit`）。于是"把 4:3 素材交成 16:9 且不留黑边"在 AVE 里根本表达不出来，只能靠逐段手工裁剪猜比例。
- 收敛方式：
  - **契约**：`EditPlanDraftV1.outputScaling?: "scaleToFit" | "scaleToFill" | "stretchToFill"`，缺省不写 = `scaleToFit`，名字与 FilmCraft 的线格式逐字一致；
  - **渲染**：`deliveryScalingFilter(delivery, scaling)` 一个函数产出三种滤镜串——`decrease,pad` / `increase,crop=W:H` / 直接 `scale=W:H`，三者都 `setsar=1`（编码器写方像素）。预览与成片走同一条滤镜，所以审片代理和交付文件的"装法"不会不同；
  - **工作台**：成片尺寸旁新增「铺满」下拉（信箱 / 裁满 / 拉伸），只有在选了成片尺寸时才可用（原素材按素材自己的画幅交付，这时"装法"没有作用对象），摘要追加「· 铺满 裁满」；
  - **进方案的时机**：只有同时写了 `outputFrame` 且不是默认档时才写 `outputScaling`，因此旧方案与旧哈希完全不变；
  - **提示词**：planner 的可选字段与交付规格两段都补上 `outputScaling`，漂移守护把线格式 key 与提示词同时断言。
- 未采用：FilmCraft 的 `pixel_aspect`（AVE 全链路方像素，非方像素要在每个滤镜与 encoder 里传 SAR，收益不明）、`max_render_quality`（渲染精度是引擎内部策略，不是交付字段）、把 `outputScaling` 变成逐段属性（它属于交付画幅，逐段的取景已经由 `transformOperations` 的 crop 表达）。
- 实测：`daemon.e2e` 用 160x320 纯白竖片交进 640x360 代理，同一方案渲染两次（缺省 / `scaleToFill`），量左三分之一 `YMAX`：缺省 **16**（竖片被缩成 180x360 摆在中间，两侧是补出来的黑边）、`scaleToFill` **235**（放大到 640x1280 再居中裁成 640x360，白片顶到左边缘）——同一个方案字段只改"怎么装"，不改节目本身。`web` 单测钉住三个 key→线格式的映射、未知 key 的拒绝、「信箱」与「原素材 + 裁满」都不写进方案；`planner-worker` 的漂移守护把 `outputScaling` 加进线格式 key 与提示词断言。

## 41. FilmCraft 的 Frame Hold → AVE 的定格帧（2026-12-02）

源码对象：`filmcraft/crates/project/src/track.rs`（`TrackItem.frame_hold: Option<Tick>`；`source_time_at()` 命中它就恒返回该媒体时刻，`effect_time_at()` 只有 `hold_filters` 打开时才连带冻结效果）、`crates/engine/src/clip_ops/video_options.rs`（`frame_hold_options` 的 `holdOn: in|out|playhead|sequenceTime|sourceTimecode`，一律经 `rate.snap()` 对齐到片段帧；`add_frame_hold` 先在播放头处 `razor` 再让右半定格）。

- 读出来的语义：**定格是"这一段的画面读哪一媒体时刻"的重写**，不是特效、不是变速：`source_time_at` 直接返回常量，所以画面不再随时间推进；**声音不受影响**（`frame_hold` 在视频 `TrackItem` 上，音频片段照读自己的窗口）；写入时报的是**素材时间**而不是时间线时间，并且会吸附到片段帧。
- AVE 现状与差异：`trimOperations` 只能表达"读哪一段素材、以什么速度、朝哪个方向读"，所有帧都随时间推进；静帧素材（`still`）是唯一"每一帧都一样"的东西，但那是**素材本身**没有时间轴。于是"把这一秒停住当定格"在 AVE 里只能用「静帧 + 时间线」绕，而且完全没有画面与声音分家的可能。
- 收敛方式：
  - **契约**：`TrimOperationSchema.frameHold?: Rational`（素材媒体时间）。`transformOperations` / `audioOperations` 都从 trim 继承字段，所以两处**显式拒绝**（和 `reverse` 同一个理由：一个决定只有一个归属）；
  - **领域**：`frameHold` 必须落在该段 `sourceRange` 之内（否则这一段等于宣称读一个它从没说要读的帧）、必须非负；与 `reverse`（冻结的画面没有方向）、与 ≠1× 的 `speed`（冻结的画面没有速度）互斥；静帧素材本身就是"定格的一帧"，再定格没有意义；
  - **渲染**：`freezeChain()` 切出定格时刻那一帧（`trim=start=H:duration=1/fps`），再用 `tpad=stop_mode=clone:stop_duration=(record − 1/fps)` 把它复读到这一段结束。尾长用**有理数相减**而不是四舍五入的小数，段长与方案完全相等——QA 是拿成片流时长和方案区间逐样本比对的，短一帧就会全线失败；
  - **工作台**：逐段行新增「❄ 定格」按钮（`aria-pressed` 反映状态），摘要显示「N 段定格」；定格与反向/变速互相拒绝并给出理由（"定格的片段不能倒放：先取消定格，再反向。"），因为静默丢弃是这类开关最常见的 bug；`buildSequenceDraft` 里另有一道防御性校验，避免从 planner 或状态恢复的脏数据悄悄少一个字段；
  - **提示词**：planner 的能力清单补上 `trimOperations[].frameHold` 与三条互斥规则，漂移守护同时断言线格式 key 与提示词文本。
- 未采用：`hold_filters`（效果跟随定格冻结；AVE 的片段级效果只有 fade，定格期间 fade 仍按时间线走，正是 FilmCraft 默认的 `hold_filters=false` 语义）、`holdOn: playhead|sequenceTime|sourceTimecode` 的多入口（工作台一个「定格」= `holdOn: in`，其余入口等真有需求再加）、把定格写进 `sourceRange`（那会改变"读了多长素材"这个契约事实，音轨会跟着错）。
- 实测：`daemon.e2e` 用红/绿/蓝各一秒的素材 + 2 秒槽位（读 [0,2) = 红+绿）渲染两次预览：`frameHold=1/5`（0.2s 红）时 0.2 / 1.0 / 1.9 秒的 `YAVG` 全 < 110（尾帧仍红，而"不动画面"会读到绿）；`frameHold=6/5`（1.2s 绿）时首帧就是绿（110–190）——颜色跟着 `frameHold` 走而不是跟着时钟；同一预览 `ffprobe` 仍是 25/1、50 帧、2.0 秒，`volumedetect` 的 `mean_volume` > −40 dB（声音照常播完）。越界定格（5s）与"定格+倒放"都在 `submit_plan` 阶段被拒。`web` 单测断言 `frameHold = sourceRange.start` 的派生写法、三种拒绝文案；`domain` 单测覆盖窗口内/窗口外/负数、+reverse、+speed、静帧、以及写在 audio 操作上的拒绝。

## 42. FilmCraft `ExportSettings.include_audio` → AVE 的无声交付（2026-12-02）

源码对象：`filmcraft/crates/export/src/format.rs`（`include_audio: bool`，默认 `true`）与 `crates/export/src/settings.rs::has_audio()`（`include_audio && !is_image_sequence() && format != Gif`：**声音是格式与开关共同决定的**，不是"静音"）。

- 读出来的语义：`include_audio=false` 是**没有音轨**，而不是"有一轨静音"。两件事在文件层面完全不同：静音轨仍占字节、仍出现在播放器的音轨列表里、仍会被平台当作有声内容处理；没有音轨则连解码路径都没有。
- AVE 现状与差异：片段静音（`audioOperations.mute`）与整轨静音（`audioTrackOperations.mute`）都只把音量压到 `-inf`，交付文件里**永远有 AAC 音轨**。于是"交付一个无声的循环片"在 AVE 里表达不出来——用户只能自己在别的工具里剥轨。
- 收敛方式：
  - **契约**：`EditPlanDraftV1.includeAudio?: boolean`，缺省不写 = 有声（所有旧方案逐字节不变），只有 `false` 才写进方案；
  - **渲染**：`withAudio` 一个标志贯穿——不加音频专用输入、不建逐段音频链、不建混音/区间裁剪、不 `-map` 音轨也不编码 AAC；于是"静音片段要求单声道/立体声"这类音频约束在有声交付之外根本不会被触发；
  - **QA**：`checkCandidate` 期望的流数随之变成"只有视频"（`expectedStreams = 1 + 0`），`assertCandidateAudio` 不再要求音频流的时长，`volumedetect` 那一步本来就有"没有音频流就跳过"的判断；
  - **工作台**：交付行新增「声音」勾选框（`交付带声音`，默认勾选），关掉后摘要追加「· 静音交付」；
  - **提示词**：planner 的可选字段补 `includeAudio`，漂移守护同时断言线格式 key 与提示词。
- 未采用：把 `includeAudio=false` 与 `audioOperations` 判冲突（FilmCraft 直接忽略；关掉声音时"混音长什么样"确实无关，硬报错只会逼用户先清空一堆操作）、纯音频导出（`Format::Aac/Mp3` 那条路要新的输出容器与 QA 规则，留作独立一轮）、"静音轨 vs 无音轨"两档开关（多一个几乎没人要的中间态，`mute` 已经能表达静音）。
- 实测：`daemon.e2e` 用同一份 2 秒 A/V 样片提交两次预览：默认方案 `ffprobe` 流类型为 `["audio","video"]`；`includeAudio=false` 的方案为 `["video"]`，时长与有声版一致（2.0 秒）——同一个节目、同一段剪辑，只是文件里没有音轨。`web` 单测钉住"缺省不写字段、`audio: true` 不写、`audio: false` 写 `false`"；Chromium 用例取消勾选后摘要出现「静音交付」、重新勾选后消失。

## 43. FilmCraft `ExportSettings.frame_rate` → AVE 的交付帧率（2026-12-02）

源码对象：`filmcraft/crates/export/src/format.rs`（`frame_rate: Option<FrameRate>`，注释就是 "Output frame rate (None = Match Source)"）与 `crates/export/src/settings.rs::resolve()`（交付尺寸/帧率/像素比合并成一份 `Resolved`，`Geometry::new` 再据它决定画多大）。

- 读出来的语义：**序列的帧率**（`SequenceSettings.frame_rate`，剪辑与吸附用的栅格）与 **交付的帧率**是两个字段，缺省才相等。前者决定每个 tick、每个剪辑点；后者只决定写出去的文件每秒多少帧——25 fps 剪的片子交 30 fps 不需要（也不应该）重排任何剪辑点。
- AVE 现状与差异：`sequenceRate` 一旦钉住就同时是剪辑栅格**和**编码帧率（`-r:v` 直接取它），于是"25p 剪辑、30p 交付"根本表达不出来；想换交付帧率就得改序列栅格，那会把每段重采样、剪辑点像素对齐全变一遍。
- 收敛方式：
  - **契约**：`EditPlanDraftV1.outputRate?: Rational`，缺省不写 = 跟随节目自己的栅格（旧方案逐字节不变）；
  - **领域**：交付帧率只要求正有理数（它不参与栅格对齐，也就不该被"整帧"规则约束）；
  - **渲染**：`deliveryRate = outputRate ?? gridRate`；各段仍按 `gridRate` 重采样并 `concat`（拼接要求同率），**整条成片**在字幕烧录之后、编码之前过一道 `fps=<交付率>`，`-r:v`/`-enc_time_base` 也改用交付率——字幕跟着画面一起被重采样，审片代理同样按交付率生成；
  - **工作台**：交付行新增「交付」下拉（跟随栅格 / 24p / 25p / 30p / 50p / 60p），摘要追加「· 交付 30p」；控件名故意叫 `交付速率` 而不是 `交付帧率`，因为序列带的「帧率」是剪辑栅格，两个控件不能被同一个 `getByLabel("帧率")` 命中（这一条在 e2e 里当场炸过一次）；
  - **提示词**：planner 的可选字段补 `outputRate` 并写明"只重采样文件"，漂移守护同时断言线格式 key 与提示词。
- 未采用：把交付帧率并进 `sequenceRate`（那正是现状的毛病）、支持变速交付（FilmCraft 用 `pixel_aspect` 之外的场景表达变速，AVE 没有对应语义）、按交付率重算字幕时间戳（`fps` 只改采样密度，时间轴不变，重算反而会漂）。
- 实测：`daemon.e2e` 用红/绿/蓝各一秒的 25 fps 素材剪出 2 秒节目、`outputRate=30/1` 交付：`ffprobe` 的 `avg_frame_rate` 为 `30/1`、`nb_read_frames` 为 **60**、时长仍 2.0 秒；像素上 0.9 秒仍是红（`YAVG` < 110）、1.1 秒是绿（110–190）——**剪辑点没有滑动**，只是文件被重采样；`outputRate={num:"0"}` 在 `submit_plan` 阶段被领域层拒绝。`web` 单测钉住 `grid` 不写、`30`/`24` 映射与未知档位拒绝；Chromium 用例选 30p 后摘要出现「交付 30p」且同时仍显示「25/1 fps 栅格」，切回跟随栅格后消失。

## 44. FilmCraft 的纯音频格式 → AVE 的 `outputMedia: "audio"`（2026-12-02）

源码对象：`filmcraft/crates/export/src/format.rs`（`Format::Aac | Mp3 | Wav | Aiff | Flac` 的 `is_audio_only()`；`has_video()` 是它的补集，`summary()` 里直接写 "No video"；`extension()` 决定 `.m4a`/`.mp3`/…）、`crates/export/src/settings.rs::has_audio()`（`include_audio && !is_image_sequence() && format != Gif`）。

- 读出来的语义：在 FilmCraft 里"交付什么"由**格式**回答，而不是两个布尔量。`Format::Aac` 意味着：容器是 MPEG-4、只有一条 AAC 音轨、没有画面。`include_audio` 与它是**正交**的两件事（前者管"有没有声音"，后者管"是不是只有声音"），所以 `Aac + include_audio=false` 是无意义组合，必须拒绝。
- AVE 现状与差异：`includeAudio` 只能删掉声音，`outputFrame`/`outputQuality`/`outputRate` 都假定有画面；交付文件永远是 `.mp4` 视频。于是"只要一段音频"（播客片段、配音素材、配乐导出）在 AVE 里做不到——只能先导出视频再用别的工具抽轨。
- 收敛方式：
  - **契约**：`outputMedia?: "video" | "audio"`（缺省 video，旧方案逐字节不变）；
  - **领域**：`audio + includeAudio=false` 拒绝（无意义组合）；`audio` 带任何字幕也拒绝——字幕要么烧进画面、要么作为 sidecar 轨放进容器，没有画面就两处都放不进去；
  - **渲染**：`audioOnly` 只对 **final** 生效，预览仍是有画面的代理（人要审的是剪辑，不是空画面）。整条画面图（逐段 concat、转场、叠加、成片缩放、烧录、交付帧率）在有声无画时**根本不构造**——FFmpeg 对"有输出未连接"的滤镜图直接 exit 234，这是实测踩到的坑；只保留混音，`-map [aprogram] -c:a aac -ar 48000` 进同一个 MPEG-4 容器；
  - **QA**：`checkCandidate` 增加 `audioOnly` 分支——必须**恰好一条** AAC 音轨、没有任何视频流，期望流数不再是 `1 + audio`；`createFinalReviewProxy` 在有声无画时跳过（代理是从视频流剪的），审片靠 QA 的时长与响度数字，导出后仍可在播放器里听；
  - **工作台**：交付行新增「介质」下拉（视频 / 纯音频），摘要追加「· 纯音频交付」；保存导出文件时按 `mediaType` 选扩展名（`audio/*` → `.m4a`）；
  - **提示词**：planner 的可选字段补 `outputMedia` 与两条互斥规则，漂移守护同时断言线格式 key 与提示词。
- 未采用：把 `outputMedia` 做成完整 `Format` 枚举（MP3/FLAC/WAV/ProRes… 每个都要自己的编码器、容器与 QA 规则，AVE 的确定性后端只有 libx264 + AAC；`audio` 这一档已经覆盖真实需求）、纯音频也做"波形审片代理"（要另画一张图，收益只是好看）、纯音频交付时仍写 `.mp4` 扩展名（内容一样但用户预期是 `.m4a`）。
- 实测：`daemon.e2e` 用它跑完整条审批链——预览候选 `ffprobe` 仍是 `["audio","video"]`（剪辑照常审）；final 完成后 `artifacts` 里**没有** review 代理；导出并经 `verify_export` 校验的文件 `ffprobe` 为单条 `aac` 流、`format_name` 含 `mp4`、时长 2.0 秒。同一计划改成 `includeAudio=false` 或加一条字幕，都在 `submit_plan` 阶段被领域层拒绝（两条拒绝文案分别断言）。`web` 单测钉住 `video` 不写字段、`audio` 写 `"audio"`、未知档位拒绝；Chromium 用例选「纯音频」后摘要出现「纯音频交付」，切回视频后消失。

## 45. FilmCraft 的 caption cue 列表 → AVE 每段的字幕句列表（2026-12-01）

源码对象：`filmcraft/crates/project/src/caption.rs`（`Caption { id, start, duration, text, speaker, cue_id, settings }` 与 `CaptionTrack { captions, style, enabled, … }`；`CaptionTrack::caption_at` 按起点二分找可见 cue，`CaptionTrack::sort` 按起点排序，`CaptionTrack::check` 要求 cue 起点有序、时长正、**彼此不重叠**）。

- 读出来的语义：字幕是**序列时间轴上的一条 cue 列表**，cue 只拥有自己的 `range` 与 `text`，与 clip 边界没有任何关系。于是"一个 4 秒镜头里两句台词"和"一句台词跨过剪辑点继续显示"在 FilmCraft 里都不需要特别支持——它们本来就是 cue 列表的自然结果。
- AVE 现状与差异：`SequenceClip.caption?: string` 让"一个片段 = 一句话"，cue 的 `range` 由片段在成片上的窗口算出来。于是想要两句就得先用剃刀把镜头切开（切开后字幕只留在左半），而"跨剪辑点"根本表达不出来。契约层其实早就没这个限制：`SubtitleOperationSchema` 的 `range` 是自由的，域层只要求它落在成片之内、`clipId` 指向真实 trim 片段（`services/daemon/test/daemon.e2e.test.ts` 新增用例正是靠这一点直接提交了三条 cue）。
- 收敛方式：把片段上的一个字符串换成**句列表** `SequenceClip.captions?: SequenceCaptionLine[]`（`{ text, fromSec?, toSec? }`）。
  - **区间语义**：`fromSec`/`toSec` 是**相对该片段成片起点**的秒数（不是素材时间，也不是绝对成片时间），留空分别是段首/段尾——这样重排片段时每句跟着自己的镜头走，与 FilmCraft cue 跟着时间轴"走"的效果一致；`toSec` 允许超过本段时长，多出来的部分就是"跨过下一个剪辑点继续显示"；
  - **成片时钟**：cue 起点 = `sequenceProgramStarts` 推出的该段成片起点 + `fromSec`（淡化在剪辑点回卷，所以绝不能直接用 `recordRange`），终点上限是成片结尾，越界在组方案时就按「第 i 段第 j 句」报错；
  - **不重叠 + 有序**：编译完成先按成片起点排序（同起点保持输入顺序），再逐对检查；两句在成片里任何时刻同时可见就报错并点名两句（`CaptionTrack::check` 的同一条不变量），`opId`/`order`/`cueId` 也按排序后的成片顺序编号（`caption-seq-N`/`cue-seq-N`），不再借用片段序号——侧车与烧录图都假定 cue 有序；
  - **剃刀**：`divideCaptionLines` 按新的切点分配——起点落在右半的句子跟着右半走并把窗口重算到新的段首，起点在左半的句子留在左半（于是它的窗口自然跨过新切缝），与 FilmCraft"切开画面不动 cue 列表"一致；
  - **上限**：一段最多 8 句（方案层本来就有 64 条 cue 上限），超出在组方案与工作台按钮两处都拒绝；
  - **界面**：字幕行从"每段一个输入框"变成"每段一行句编辑器"：`文本 [起点] [终点] ×`＋`+句`；空段也画一条空行，输入即建句（和空字幕轨一样从空白开始），aria-label 用「第 N 段第 M 句文本/起点/终点」并刻意让三个名字互不为子串（`getByLabel` 是子串匹配）；
  - **提示词**：planner 的 `subtitleOperations` 条目补上"同一 clipId 可有多条 cue、cue 区间不必落在该 trim 的 recordRange 内"。
- 未采用：给工作台加一条独立的"字幕轨"（要新的轨道渲染、命中测试与拖动交互，收益是把"归属"从片段搬到时间轴，而 cue 的语义已经由句列表拿到了）、做成全局 cue 列表（重排/删片段时 cue 会失去锚点，只能悬空）、把 `fromSec`/`toSec` 写成绝对成片时间（片段一重排就全错位，而且和 FilmCraft"cue 属于时间轴"的直觉相反——那里的时间轴是序列，不是镜头）。
- 实测：`daemon.e2e` 新用例提交"首段两句（0–0.8 s / 0.8–1.4 s）＋次段一句从 1.4 s 画到 2.6 s（剪辑点在 2.0 s）"的方案，真机 FFmpeg 渲染后 `ffmpeg -f srt` 抽出的侧车逐条断言 `00:00:00,000 --> 00:00:00,800`、`00:00:00,800 --> 00:00:01,400`、`00:00:01,400 --> 00:00:02,600` 且三条按顺序出现，`ffprobe` 时长 3.6 秒、全片解码无错；`web` 单测钉住同镜头两句的区间、缺省边界、跨切点 cue（2.6 s）、cue 编号按成片顺序、以及四类拒绝文案（起点超段、终点不晚于起点、越过片尾、句数超限）；剃刀用例断言 `divideCaptionLines` 把右半的句子重算到 `0.28/0.98`、左半保留跨切缝的句子。Chromium 用例填两句、改第二句的起止秒、删掉一句，摘要从「字幕 1 条」→「字幕 3 条」→「字幕 2 条」。

## 46. FilmCraft 的 `LoudnessNormalization` → AVE 的交付响度（2026-12-01）

源码对象：`filmcraft/crates/export/src/settings.rs`（`LoudnessNormalization { enabled, target_lufs, true_peak_dbtp }`，缺省 `enabled: false, target −23 LUFS, TP −2 dBTP`）、`crates/export/src/audio_out.rs`（`LoudnessReport { measured_lufs, gain_db }`：先测导出区间，再用 `filmcraft_audio_dsp::normalize_gain_db(measured, target)` 算**一个固定增益**，事后用实测值校验误差）、`crates/export/src/presets.rs`（短视频预设统一 `SHORT_FORM_LUFS = −14`）。

- 读出来的语义：响度归一不是「把波形压扁」，而是**先量后乘**：量出这段节目的整体响度（EBU R128 / ITU-R BS.1770），再给它一个恒定的 dB 增益，混音的动态关系原样保留。FilmCraft 还带一个真峰值上限，用来保证加了增益之后不削顶，并把量到的值与增益写进报告。
- AVE 现状与差异：交付文件从来没被量过响度。混音是编辑时的音量（片段增益、A1 推子、淡变）叠加的结果，于是同一条序列常常 −18 LUFS 就出门了，而平台要求 −14、播客要求 −16、广播 EBU R128 要求 −23——用户只能导出去别处跑一遍。
- 收敛方式：
  - **契约**：`EditPlanDraftV1.outputLufs?: Rational`（负值；缺省 = 不动混音，旧方案逐字节不变）；
  - **领域**：只允许负值、−36…−9 LUFS；`includeAudio === false` 时拒绝（没有声音就没有可归一的混音）；
  - **渲染**：只对 **final** 生效。渲染完成后 `ebur128=peak=true` 读一次 `Summary:` 里的 `I:` 与 `Peak:`，增益 = 目标 − 实测，按 −1 dBTP 上限压住（`cappedByPeak` 如实记录），然后跑第二趟 `-map 0 -c copy -c:a aac -ar 48000 -af volume=<g>dB,apad,atrim=end_sample=<n>`——只重编音频，画面与字幕流原样复制；
  - **QA 报告**：写入 `loudness: { targetLufs, measuredLufs, gainDb, achievedLufs, cappedByPeak }`（FilmCraft `LoudnessReport` 的对应物）；
  - **工作台**：交付行新增「响度」下拉（原样 / −14 网络 / −16 播客 / −18 手机 / −23 广播），摘要追加「· 响度 −14 LUFS（网络）」，关掉「声音」时非「原样」选项禁用；
  - **提示词**：planner 的交付规格补上 `outputLufs` 与三条规则（负值范围、预览不受影响、不能与 `includeAudio=false` 同时写）。
- 未采用：单趟 `loudnorm` 滤镜（它是动态归一，会把混音重新压一遍，与 FilmCraft 的「固定增益」语义相反，短素材上尤其明显）、真正的峰值限幅器（`alimiter` 会改变动态，且引入一个 FilmCraft 也没硬性要求的强约束——本轮只做「压不住就如实说」）、把响度写进预览（预览是审片人用来判**剪辑与混音**的，归一化会把「这一段是不是本来就很轻」这件事藏起来）。
- 实测：`daemon.e2e` 用 3 秒黄金样片剪 2 秒、`outputLufs = {num:"-14",den:"1"}` 走完预览 → 成片 → 导出 → `verify_export`。预览实测 **−18.8 LUFS / 真峰 −17.6 dBFS**（没有被归一），交付文件实测 **−14.0 LUFS / 真峰 −12.7 dBFS**——+4.8 dB 的固定增益，落在 −1 dBTP 上限之下；`ffprobe -count_frames` 仍是 50 帧、AAC、2.0 秒，全片 `-xerror` 解码无错。`outputLufs=+14`（正值）、`−3`（越界）、`includeAudio=false` 三例都在 `submit_plan` 阶段被拒。`web` 单测钉住「原样不写字段、−14/−23 映射、未知档位拒绝」。
- 两个踩过的坑（写进 `demo/04`）：`ebur128` 每帧都打一行进度 `I:`，取第一处会把静音当 −70 LUFS（要 +56 dB 增益），必须只认 `Summary:` 之后的值；AAC 重编码补 priming 帧（96000 → 96256 采样）会让候选时长检查直接失败，必须把渲染时的采样数用 `atrim=end_sample` 钉回去。

## 47. FilmCraft 的 `caption_sidecar` → AVE 的交付字幕文件（2026-12-01）

源码对象：`filmcraft/crates/export/src/format.rs`（`caption_sidecar: Option<String>`，注释就是 `Captions ▸ Create Sidecar File: srt or vtt next to the output`）、`filmcraft/crates/engine/src/export_tools.rs::write_sidecar`（从 caption 轨建文档，`document_from_track(track, range.start)` 把 cue 平移到导出区间起点，`cue.end = cue.end.min(range.duration)` 裁到区间末尾，`cue.start < cue.end` 过滤掉整个落在区间外的 cue，写 `<output-stem>.<ext>`，WebVTT 的扩展名固定 `vtt`）、`export_tests.rs::caption_sidecars_keep_only_the_exported_interval`（同一组用例）。

- 读出来的语义：字幕在 FilmCraft 里既是「画面上的字」（burn-in）又是「一个文件」（sidecar），两者都是**导出**决定；文件是 cue 列表本身，时间跟着导出区间走，不跟着镜头走。`Format::Aac` 这类只有声音的导出一样可以带字幕文件——因为字幕根本不需要画面。
- AVE 现状与差异：字幕只有两个去处（`mode: "burn-in"` 烧进画面、`mode: "metadata"` 装进容器），交付永远只有一个文件（`export` artifact）。于是「给 YouTube 一份 .srt」做不到；更硬的一条：纯音频交付**禁止**任何 cue，于是「播客 + 逐字稿」这个最自然的组合在 AVE 里根本不合法。
- 收敛方式：
  - **契约**：`EditPlanDraftV1.outputCaptionSidecar?: "srt" | "vtt"`；`ArtifactKindSchema` 增加 `captions`（不是新 RPC，`read_asset_chunk` 的 `assetId.includes(":")` 分支本来就能读任意 artifact）；
  - **领域**：写了侧车却没有 cue → 拒绝（否则会产出一个空文件当交付物）；纯音频 + cue 的禁令放宽为「纯音频 + cue + 没有侧车」才拒绝；
  - **渲染**：纯音频交付不再构造 `mov_text` 流（`metaCues`/`burnCues` 在 `audioOnly` 下为空，QA 的 `metaSubs` 也归零）；
  - **导出**：`deliverExport` 用同一份 `deliveredCue` 映射（与烧录/容器共用）生成 cue 列表，写成 `captions` artifact，介质类型 `application/x-subrip` / `text/vtt`，并在清单里记 `captionSidecar = { format, blob }`；
  - **文本层**：新的 `services/daemon/src/caption-text.ts` 统一 SRT/VTT 写法（SRT 编号 + 逗号毫秒，VTT 有 `WEBVTT` 头 + 不编号 + 点毫秒，整点四舍五入一次以免 `,1000`，多行文本保留换行、丢掉空行），并把原来只服务容器里那条 `mov_text` 的内联 `fmt`/`toSrt` 收敛进来；
  - **工作台**：交付行新增「字幕文件」下拉（不导出 / SRT / WebVTT），没有 cue 时禁用；交付链路在「保存导出文件」旁多一个「保存字幕文件」，按介质类型给 `.srt`/`.vtt` 扩展名。
- 未采用：把侧车塞进成片容器（那是 `metadata` 模式已经做的事，用户要的是**文件**）、导出成 ZIP（多一个容器/解压步骤，只为省一次点击）、侧车与 `metadata` 互斥（两者语义正交：容器里的轨给播放器，文件给平台；FilmCraft 也不互斥）、`ass`/`ttml` 等更多格式（FilmCraft 自己只写 `srt`/`vtt`，两种已经覆盖上传与网页）。
- 顺带修掉的真 bug：**任何带 `metadata` 字幕的成片都过不了审片代理的 QA**——`createFinalReviewProxy` 只 map `0:v:0` 与 `0:a:0?`（代理本来就不该带字幕轨），但 `checkCandidate` 用计划里的 cue 数去期望流数，于是「代理少了字幕流」被判成 `QA_FAILED · Unexpected candidate streams or dimensions`。该路径此前没有用例走过（字幕用例都是预览作业），本轮的新用例第一次撞上；现在 `checkCandidate` 多一个 `expectSubtitles` 参数，代理检查显式传 `false`。
- 实测：`daemon.e2e` 用黄金样片、`outputRange=[1,2)` 与两条 cue（0.4–1.6、1.6–2.0）走完预览 → 成片 → 导出 → `verify_export`：`captions` artifact 的 `mediaType` 为 `application/x-subrip`，内容逐字节为 `1\n00:00:00,000 --> 00:00:00,600\n被切掉前半\n\n2\n00:00:00,600 --> 00:00:01,000\n剩下的半句\n`（平移 + 裁剪都生效），清单里的 `captionSidecar.blob.sha256` 与该 artifact 相同，成片仍是 audio+subtitle+video；同一计划改 `outputMedia="audio"` 与 `outputCaptionSidecar="vtt"` 后导出文件只有一条 AAC 流，`text/vtt` 以 `WEBVTT` 开头且时间为 `00:00:00.400 --> 00:00:01.600` / `00:00:01.600 --> 00:00:02.000`；「有侧车但没 cue」在 `submit_plan` 被拒。`caption-text.test.ts` 单测钉住两种格式、整点取整（1.9996 s → `00:00:02,000`）、多行/空行处理与 `deliveredCue` 的平移裁剪；Chromium 用例在序列带写一句字幕 + SRT，走完整条交付链后点「保存字幕文件」拿到 `AVE-xxxx.srt`，内容为 `1\n00:00:00,000 --> 00:00:01,600\n旁白一句\n`。

## 48. FilmCraft 的叠加片段不透明度 → AVE 画中画的 alpha 淡入淡出（2026-12-01）

源码对象：`filmcraft/crates/project/src/track.rs`（`has_opacity_masks`：`effect("opacity")` 的 `masks` 里任一 `mode != MaskMode::None` 才算有遮罩透明度；opacity 是**效果**，由 `effects.setParam` 写值、可带关键帧）、`filmcraft/crates/engine/src/clip_ops.rs`（`edit.pasteAttributes` / `edit.removeAttributes` 都把 `opacity` 当作一个可勾选的属性一起搬运或重置）。

- 读出来的语义：上层轨的「不透明度」是片段的**属性/效果**，不是「亮度」；一个角标淡入时透明度从 0 走到 100，画面里应该看到角标一点点浮现，而**不是**一块越来越亮的黑方块。FilmCraft 把它做成带关键帧的效果参数，所以中间值可以是任意曲线。
- AVE 现状与差异：`trimOperations` 的 `fadeIn`/`fadeOut` 已经在主轨上工作（`fade=t=in|out`，画面压黑），但同一个字段落到 v2 叠加轨上时，渲染器仍然走同一条亮度链——角标淡入会变成「黑框变白框」，语义是错的；而且 v2 片段此前根本没有 `fadeIn` 的入口（工作台只给主轨片段淡化）。
- 收敛方式：
  - **语义**：同一对字段按**轨道**解释——v1 是亮度淡化，v2 是 alpha 渐变。渲染器对非 v1 片段先 `format=yuva420p`，再把淡入淡出写成 `fade=...:alpha=1`；主轨那一支保持原样，所以已有像素判据不变；
  - **工作台**：`SequenceOverlay` 增加 `fadeIn`/`fadeOut`（秒），V2 块上两个循环按钮（入 / 出：0 → 0.2 → 0.5 → 1 秒，和主轨「淡化」行同一把阶梯），摘要写成 `画中画 左上 50% @0s 入0.2s 出0.2s`；
  - **对齐与夹紧**：长度按序列栅格向下取整，并被夹进叠加片段自身（淡入先占，淡出拿剩下的），避免比角标还长的渐变把首帧或末帧冻住；
  - **提示词**：planner 明确「trim 的 fade 在 v1 是压黑、在 v2 是透明度」，防止模型把角标的淡入写成亮度变化。
- 未采用：把不透明度做成连续参数或关键帧（FilmCraft 那套需要效果栈 + 关键帧求值器，AVE 目前的方案里没有效果图；两级离散的入/出已经覆盖「角标浮现/消失」这个真实用法）、用 `geq`/`lut` 手工算 alpha（`fade=alpha=1` 就是这件事的内建实现，手写只会更慢更易错）、给主轨也换成 alpha（主轨淡出必须压黑，观众的预期就是黑场）。
- 实测：`daemon.e2e` 用纯白卡片（160x90）叠在黄金样片上，卡片区间 0.6–1.6 s、`fadeIn=0.4s`、`fadeOut=0.2s`：右下象限 `YAVG` 在 0.2 s（未出现）< 160，0.7 s 已高于背景、0.9 s 比 0.7 s 高 20 以上且 > 180，1.2 s（全程不透明）> 200，1.5 s（淡出中途）比 1.2 s 低 20 以上又仍高于背景，1.8 s 回到背景 < 160，另外三个象限在 1.2 s 始终 < 160（只有角标在变）；成片仍是 640x360 / 50 帧 / 2.0s。`web` 单测把 0.5 s/0.25 s 夹成 12/25 与 6/25（25 fps 栅格），并断言「淡入 1s + 淡出 1s」在 0.48 s 的角标上被夹成 12/25 + 无淡出，未写淡化时两个字段都不出现（旧方案逐字节不变）。Chromium 用例点两个循环按钮后摘要变 `画中画 左上 50% @0s 入0.2s 出0.2s`，随后该方案走完审批并真实渲染到 `awaiting_review`。

## 49. FilmCraft 的 `keyframe_distance` → AVE 的交付关键帧间隔（2026-12-01）

源码对象：`filmcraft/crates/export/src/format.rs`（`ExportSettings { keyframe_distance: Option<u32> }`，注释是 "Frames between keyframes (None = 2 seconds)"）、`settings.rs`（`let keyframe_distance = self.keyframe_distance.filter(|k| *k > 0).unwrap_or_else(|| (fps * 2.0).round().max(1.0) as u32)`）、`encoders.rs`（同一个兜底再算一遍，落到 x264 的 `keyint`/`-g`）。

- 读出来的语义：关键帧间隔是**交付文件的编码属性**，按帧数计，不是剪辑属性；FilmCraft 用 `Option` 表示「用户没写」，但一旦进入编码器就把 `None` 折成 2 秒——也就是「不写 = 每 2 秒」，而不是「不写 = 编码器默认」。
- AVE 现状与差异：此前没有任何字段能影响 IDR 位置，成片用 libx264 默认（`-g 250`，且场景切换检测开着），一个 2 秒的片子里可能只有片头一个关键帧，平台拖动进度条时无处可跳；也没有办法让交付与平台建议（例如「每 2 秒一个关键帧」）对齐。
- 收敛方式：
  - **契约**：`outputKeyframeDistance?: uint`（紧跟 `outputCaptionSidecar`）。AVE 在这里**偏离** FilmCraft 的兜底：`None` 表示「保持编码器默认」，不替用户改成 2 秒——否则每个旧方案重新渲染都会换一套字节，而 AVE 的每个门禁判据都建立在「未写字段 ⇒ 输出不变」上。
  - **域校验**：`MIN_DELIVERY_KEYFRAMES = 1` / `MAX_DELIVERY_KEYFRAMES = 600`，非整数或越界 → `PLAN_SEMANTIC_INVALID`；`outputMedia="audio"` 时写它 → `CAPABILITY_UNAVAILABLE`（"An audio-only delivery has no keyframes to space"）。
  - **后端**：只有成片（`kind !== "preview"`）追加 `-g N -keyint_min N -sc_threshold 0`。`-sc_threshold 0` 是必要的：只给 `-g` 时场景切换检测会在硬切处插一个额外 IDR（手工实测 0/10/20/30/38/48 而不是 0/10/20/30/40/50），「等距」就成了谎话；预览不参与，审片人看的仍是剪辑。
  - **工作台**：交付行新增「关键帧」下拉（默认 / 每 1·2·4·10 秒）；秒数在 `buildSequenceDraft` 里按**交付帧率**（`options.deliveryRate ?? view.rate`）换算成帧，未知帧率时抛「关键帧间隔需要已知的交付帧率」而不是猜；纯音频交付时档位自动复位为默认、其余选项带 `disabled`、摘要不显示。
  - **提示词**：planner 的交付规格补上 `outputKeyframeDistance`（帧、1–600、缺省不改、纯音频不能写、写了关场景切换以严格等距）。
- 未采用：照抄 `None ⇒ fps*2`（会把每个旧方案的字节换掉，且 2 秒并非所有平台的真要求）、用 `-force_key_frames expr:gte(t,n_forced*2)`（按时间而非帧数，交付帧率一变间距就不是整数帧，和契约的「帧」语义冲突）、把间隔也应用到预览（预览是廉价代理，改了只会让审片代理的判据跟着抖）、允许任意大间隔（600 帧已经覆盖 25/30/60p 的 10 秒档）。
- 实测：`daemon.e2e` 用黄金样片（3.04s / 76 帧，源在 1.0s 有一处硬切）取前 2 秒、写 `outputKeyframeDistance="10"`，走完预览 → 成片 → 导出 → `verify_export` 后对交付文件跑 `ffprobe -skip_frame nokey -show_entries frame=pts_time`，关键帧恰为 `0, 0.4, 0.8, 1.2, 1.6`——1.0s 的硬切没有多出 IDR，`-sc_threshold 0` 确实生效；不写该字段的对照成片首帧仍是 0 但**不落在**这个栅格上（总数 < 5），所以「缺省不改编码」与「写了才等距」两条都被观测到。`"0"`、`"601"`、`outputMedia="audio"` 三例都在 `submit_plan` 被拒。`web-workbench.test.ts` 钉住 `keyframeSecondsFor`（`auto → null`、`"1" → 1`、未知档位抛错）与帧换算（25 fps → `"25"`、交付 30/1 → `"30"`、未写 → `undefined`）。Chromium 用例在交付行选中「每 1 秒」后摘要出现 `关键帧 每 1 秒`、切回默认消失；切到纯音频交付后摘要消失、档位复位为 `auto`、`option[value="4"]` 带 `disabled`。

## 50. FilmCraft 的 `max_bitrate_kbps` → AVE 的交付码率上限（2026-12-01）

源码对象：`filmcraft/crates/export/src/format.rs`（`ExportSettings { bitrate_mode: BitrateMode, max_bitrate_kbps: Option<u32> }`，"VBR maximum bitrate (None = 1.5 × target)"；`validate_bitrate_mode` 只对 `Crf` 校验 0–51 的 CRF 值）、`encoders.rs`（`let kbps = s.bitrate_kbps.max(100); let max = s.max_bitrate_kbps.filter(|m| *m >= kbps).unwrap_or_else(|| (u64::from(kbps) * 3 / 2)…)`，再落到 `RateControl::Vbr { target_kbps, max_kbps }`）、`presets.rs`（1080p 预设 10/24 Mbps、4K 50/65 Mbps）。

- 读出来的语义：FilmCraft 的码率模型是「目标 + 上限」成对出现（CBR / VBR 1 pass / VBR 2 pass / CRF 四选一），上限必须 ≥ 目标，缺省是目标的 1.5 倍。上限不是画质旋钮，而是**上传/播放预算**：它保证最坏的那一秒不越过平台的限额。
- AVE 现状与差异：交付一直是纯恒定质量（`outputQuality` → `-crf`），没有任何字段能约束最坏情况；一段噪声或快速摇镜可以把 8 Mbps 的限额顶到 20 Mbps，平台侧要么重转要么拒收。也缺少能让「画质档位」与「上传上限」正交表达的方式。
- 收敛方式：
  - **契约**：`outputMaxBitrateKbps?: uint`（kbps 的整数字符串）。语义只取 FilmCraft 的**上界**那一半：AVE 没有码率目标（那会与 `outputQuality` 打架），所以这是恒质量之上的天花板。
  - **域校验**：`MIN_DELIVERY_KBPS = 100`（低于此画面没有意义，FilmCraft 的 `max(100)` 是同一个直觉）/ `MAX_DELIVERY_KBPS = 200_000`（8K 中间片量级），越界 → `PLAN_SEMANTIC_INVALID`；`outputMedia="audio"` 时写它 → `CAPABILITY_UNAVAILABLE`（"An audio-only delivery has no picture bitrate to cap"）。
  - **后端**：成片渲染在 `-crf` 之后追加 `-maxrate Nk -bufsize 2Nk`（两秒缓冲，就是 FilmCraft 预设里 `target`/`max` 的那对节奏）；预览不加——审片代理是廉价代理，给它加天花板只会让判据跟着抖，也让「预览不改字节」这条不变量破掉。
  - **工作台**：交付行新增「码率上限」下拉（不限 / 4 / 8 / 12 / 20 Mbps），摘要写 `码率上限 8 Mbps`；纯音频交付时与关键帧一起复位为不限并禁用、摘要隐藏。
  - **提示词**：planner 的交付规格补上 `outputMaxBitrateKbps`（kbps、100–200000、缺省不限、只压最坏一秒、纯音频不能写）。
- 未采用：把 `BitrateMode` 整个搬过来（AVE 只有 libx264 + 恒定质量一条路，CBR / 2-pass 需要两趟渲染与码率目标，属于另一件事）、`None ⇒ 1.5 × target`（AVE 没有 target 可乘）、`-b:v` 目标码率（会和 `outputQuality` 的 CRF 语义冲突：同一份方案里两个来源决定画质）、给预览也加限制（预览的判据按 CRF 23 校准，改了会让全量像素判据一起动）。
- 实测：`daemon.e2e` 用 `testsrc2+noise` 生成的 640x360 噪声源（CRF 18，码率极高，是「恒质量压不小」的最坏情况），取 2 秒走完预览 → 成片 → 导出 → `verify_export`：写 `outputMaxBitrateKbps="500"` 的交付文件 `ffprobe stream=bit_rate` < 1.2 Mbps（含封装开销），同一方案不写上限时 > 4 倍于此，两份都是 50 帧、全片 `-xerror` 解码无错。`"99"`、`"200001"`、`outputMedia="audio"` 三例都在 `submit_plan` 被拒。`web-workbench.test.ts` 钉住 `bitrateCapFor`（`auto → null`、`"8000" → 8000`、未知档位抛错）与字段落地（8000 → `"8000"`、纯音频 → 不写、未选 → 不写）。Chromium 用例选中 8 Mbps 后摘要出现 `码率上限 8 Mbps`、切回不限消失；切到纯音频交付后摘要消失、档位复位为 `auto`。

## 51. FilmCraft 的 `h264_intra_only` → AVE 的全帧内交付（2026-12-01）

源码对象：`filmcraft/crates/export/src/format.rs`（`h264_intra_only: bool`，"every frame is a keyframe (IDR), for edit-friendly intermediates; High 10 becomes High 10 Intra. **The keyframe distance is ignored.**"）、`encoders.rs`（`cfg.intra_only = s.h264_intra_only;`，与 `cfg.keyint` 并行设置）、`settings.rs`（摘要里写 `, every frame a keyframe` 而不是 `keyframe every N frames`）、`presets.rs`（`high10(crf, intra)` 有一条全帧内的中间片预设，`mxf_out.rs` 也把 `intra` 带进 MXF 参数）。

- 读出来的语义：全帧内是**交付文件的 GOP 形状**（每帧都是 IDR），为的是「可随处起播、随处下刀」——剪辑软件、平台二次剪辑、逐帧抽帧都不需要解码前序帧。它和「关键帧间隔」不是同一维度的两个旋钮，而是同一维度的两种极端：FilmCraft 用注释明确了优先级（间隔被忽略）。
- AVE 现状与差异：此前只有「间隔」一个方向（上一个迭代刚做），没有「每帧都是 IDR」的路径；一个 2 秒的成片在长 GOP 下只有片头是 IDR，想交给下游再剪就得先转码。
- 收敛方式：
  - **契约**：`outputIntraOnly?: boolean`。
  - **域校验**：与 `outputKeyframeDistance` 同时写 → `PLAN_SEMANTIC_INVALID`（"An all-intra delivery keys every frame, so it cannot also space them"）；`outputMedia="audio"` → `CAPABILITY_UNAVAILABLE`（"An audio-only delivery has no frames to key"）。**这里刻意偏离 FilmCraft 的「静默忽略间隔」**：AVE 的每个交付字段都承诺「写了就发生」，同时写两个相反的要求只能报错，不能替作者挑一个。
  - **后端**：成片追加 `-g 1 -keyint_min 1 -sc_threshold 0`（间隔为 1 帧等于每帧 IDR，`sc_threshold 0` 让场景切换无法再插队）；与间隔分支互斥，代码里是一条三目链，域校验保证两者不会同时为真。预览不变。
  - **工作台**：交付行新增「全帧内」勾选，勾上时关键帧下拉其余档位 `disabled` 且自动复位为「默认」，摘要显示 `全帧内（每帧关键帧）`；切到纯音频交付时勾选被禁用并复位。
  - **提示词**：planner 的交付规格补 `outputIntraOnly`（true = 每帧 IDR、代价是体积、与间隔互斥、纯音频不能写）。
- 未采用：按 FilmCraft 的做法静默丢掉间隔（作者的意图不可判定，且 AVE 的验收判据都是「字段 ↔ 可观测行为」一对一）、用 `-force_key_frames` 或 `-intra`（`-g 1` 就是 x264 的原生表达，`-intra` 是别的编码器的旗标）、把全帧内也应用到预览（审片代理的字节与判据都按长 GOP 校准，改了会让一大批像素判据一起动）、新增「中间片」专用预设（AVE 的 `outputQuality` 与这个布尔已经正交，组合即可）。
- 实测：`daemon.e2e` 用黄金样片取 2 秒、`outputIntraOnly: true` 走完预览 → 成片 → 导出 → `verify_export`：交付文件 50 帧的 `key_frame` 全为 1（`ffprobe -skip_frame nokey` 列出 50 个时间戳，`-show_entries frame=key_frame` 逐行都是 `1`），而长 GOP 的对照不满足这一点（关键帧用例里总数 < 5、首帧为 0）；全片 `-xerror` 解码无错。「全帧内 + `outputKeyframeDistance="10"`」与「全帧内 + `outputMedia="audio"`」两例都在 `submit_plan` 被拒。`web-workbench.test.ts` 钉住 `outputIntraOnly` 的落地（`true` → 字段、纯音频 → 不写、缺省 → 不写）与「全帧内 + 间隔」在草稿层就抛出中文错误（比 daemon 的拒绝更早、更好读）。Chromium 用例勾上「全帧内」后摘要出现 `全帧内（每帧关键帧）`、关键帧档位复位为 `auto` 且 `option[value="4"]` 带 `disabled`，取消勾选后摘要消失，切纯音频时勾选 `isDisabled()`。

## 52. FilmCraft 的音频转场族 → AVE 的转场增益曲线（2026-12-01）

源码对象：`filmcraft/crates/project/src/effect.rs`（`EffectKind::AudioTransition` 的三条定义：`constant_gain`、`constant_power`、`exponential_fade`，分类 `A_TRANS = ["Audio Transitions", "Crossfade"]`）、`engine/src/lib.rs`（会话默认 `default_audio_transition: "constant_power"`）、`engine/src/mixer.rs`（`effects.setDefaultTransition` 按 `EffectKind` 决定设的是视频还是音频默认转场）、`engine/src/commands.rs`（`constant_power|constant_gain|exponential_fade|<video transition>` 的公开参数串）。

- 读出来的语义：交叉淡化不是「把两段电平都乘一条直线」那么简单——**穿过剪辑点的增益曲线是有名字的**，Premiere 系的名字就是我们熟悉的三个：Constant Gain（线性幅度）、Constant Power（等功率）、Exponential Fade（指数）。FilmCraft 甚至把「等功率」当默认（`default_audio_transition = "constant_power"`），说明它认为绝大多数素材互不相关，守住电平比守住波形连续更贴近听感。
- AVE 现状与差异：`acrossfade` 自第一个版本起硬编码 `c1=tri:c2=tri`（线性幅度交叉）。这对互不相关的素材会在剪辑点掉约 3 dB —— 观众听到的是「转场处音量塌一下」，正是等功率曲线要解决的问题；而且这个选择此前无法被方案表达或审计。
- 收敛方式：
  - **契约**：`transitionOperations[].audioCurve = "constantGain" | "constantPower"`（可选）。**默认仍是 `constantGain`**（即 `tri`），与 AVE「不写的字段不改变既有字节」的不变量一致；FilmCraft 的「默认等功率」没有照抄，因为它会改变每一个旧方案的渲染结果。
  - **后端**：`constantPower` → `c1=qsin:c2=qsin`，其余 → `tri`。曲线的选择只作用于声音，画面 `xfade` 不受影响。
  - **工作台**：转场区新增「音频」下拉（等增益 / 等功率），选了等功率摘要写 `· 音频等功率`；转场为「无」或片段不足两段时禁用。草稿只写 `constantPower`（等增益就是不写，避免给旧方案添字段）。
  - **提示词**：planner 说明两条曲线的听感差别与「不写 = 等增益」。
- **未采用 `exponential_fade`**：这不是省略，是量出来的结论。FFmpeg 的 `acrossfade` 虽有一个叫 `exp` 的曲线，但在两段互不相关素材的窗口中点实测 **−65.0 dBFS**（单段是 −21.1 dBFS），等于把声音掐断，与 Premiere 的指数淡出（缓起、快收）不是同一件事。AVE 宁可只开两个名实相符的档，也不提供一个名不副实的选项；其余曲线（`qua`/`cub`/`par`/`esin` 等）同理没有对应的语义名，暂不暴露。
- 实测：`daemon.e2e` 造两段 1 秒素材（红底 440 Hz、蓝底 660 Hz，互不相关），各取 1 秒、0.4 s 交叉淡化，走完预览 → 成片 → 导出 → `verify_export`；用 `astats` 量交付文件的两个窗口（0.2 s 单段参考、0.8 s 交叉中点）：`constantPower` 的中点与参考差 < 0.7 dB，`constantGain` 比参考低 2 dB 以上，两者相差 > 2 dB —— 线性交叉掉 3 dB、等功率守住电平都被观测到；两份文件全片 `-xerror` 解码无错。`web-workbench.test.ts` 钉住 `audioCurveFor` 与「只写等功率、等增益不写」；Chromium 用例选等功率后摘要出现 `音频等功率`、切回等增益消失、转场设为「无」时下拉 `isDisabled()`。

## 53. FilmCraft 的 `pixel_aspect` → AVE 的交付像素比（2026-12-01）

源码对象：`filmcraft/crates/export/src/format.rs`（`pixel_aspect: Option<(u32, u32)>`，"Pixel aspect ratio (None = square pixels). Signalled in the H.264 VUI."）、`encoders.rs`（`if let Some((n, d)) = s.pixel_aspect { cfg.sar = (n.clamp(1, 65535) as u16, d.clamp(1, 65535) as u16) }`）、`project/src/sequence.rs`（`MAX_PIXEL_ASPECT = 8.0`；`checked_par` 把零项当「未标记」、把越界比值当损坏文件、其余约到最简；`sane_par`/`par_ratio`/`conformed_size` 是围绕它的几何）、`project/src/item.rs`（`MediaClip::pixel_aspect()`：Interpret Footage 覆盖 > 文件值 > 方形）、`settings.rs`（摘要里印成两位小数的像素宽高比）。

- 读出来的语义：像素比（PAR）是**文件对播放器的承诺**——采样网格多宽多高不变，像素本身是方的还是拉长的由这个数字决定；4:3 像素的 1440x1080 与方形像素的 1920x1080 是同一幅画。它在 H.264 里落在 VUI 的 SAR，写成容器/流里的 `sample_aspect_ratio`。FilmCraft 的校验很克制：零项与 >8:1 一律当「不可信」而不是报错，因为比例来自不可信的媒体/工程/交换文件。
- AVE 现状与差异：所有渲染都在最后一层 `scale` 后硬写 `setsar=1`（方形像素），没有任何字段能表达「这是变形母版」；广播/HDV/变形宽银幕的交付要么被播放器当成方形（画面被压扁），要么得在外部再转一次码。
- 收敛方式：
  - **契约**：`outputPixelAspect?: { num, den }`（有理数对）。
  - **域校验**：照 `checked_par` 的边界但**选择报错而不是静默回落**——两段都必须为正、比值落在 1:8–8:1，否则 `PLAN_SEMANTIC_INVALID`；`outputMedia="audio"` → `CAPABILITY_UNAVAILABLE`（"An audio-only delivery has no picture to signal a pixel aspect for"）。理由：媒体文件的 PAR 来自外部、只能回落，而**方案里的字段是作者写的**，写错了就该被看见。
  - **后端**：成片最后一层缩放把 `setsar=1` 换成 `setsar=<num>/<den>`（三种铺满方式共用同一个收尾）；没写 `outputFrame` 时退化成单独的 `setsar` 滤镜。像素一个都不动，只改信号。预览始终方形：审片代理不该被变形，也保住既有像素判据。
  - **工作台**：交付行新增「像素比」下拉（方形 / 4:3 / 2:1），摘要写 `· 像素比 4:3`；纯音频交付时禁用并复位。
  - **提示词**：planner 说明「信号不是尺寸」、1:8–8:1 的边界与纯音频不能写。
- 未采用：按 `checked_par` 静默回落方形（作者写下的字段被悄悄丢掉，正是本项目反复避免的「方案说谎」）、按 PAR 自动改 `outputFrame` 宽度（那会把「信号」变成「重采样」，与 FilmCraft 的 `pixel_aspect` 语义相反；真要做重采样是另一个字段）、把 PAR 也应用到预览（会让审片代理与既有像素判据一起变）、开放任意有理数输入（工作台的交付行控件已经不少，三个真实形状够用，且 daemon 仍接受任意合法比值）。
- 实测：`daemon.e2e` 用黄金样片取 2 秒、`outputFrame=320x180` + `outputPixelAspect=4/3` 走完预览 → 成片 → 导出 → `verify_export`：交付文件 `ffprobe` 仍是 `width=320,height=180`，但 `sample_aspect_ratio=4:3`、`display_aspect_ratio=64:27`；不写该字段的同一方案对照为 `sample_aspect_ratio=1:1`（所以变化来自字段而不是尺寸），两份都全片 `-xerror` 解码无错。`9:1`、`1:9` 与「纯音频 + 像素比」三例在 `submit_plan` 被拒。`web-workbench.test.ts` 钉住 `pixelAspectFor`（方形 → `null`、`4:3` → `{4,3}`、未知档位抛错）与字段落地（纯音频/缺省不写）。Chromium 用例选 4:3 后摘要出现 `像素比 4:3`、切回方形消失、纯音频时下拉 `isDisabled()`。

## 54. FilmCraft 的 `h264_level` → AVE 的交付级别与「被抬高时如实记录」（2026-12-01）

源码对象：`filmcraft/crates/export/src/format.rs`（`h264_level: Option<u8>`，level × 10，"None = the lowest level that fits. A level below what the stream needs is raised."）、`encoders.rs`（`cfg.level = s.h264_level;` 交给内置 H.264 编码器）、`settings.rs`（摘要里印 `L{}.{}`）、`settings_tests.rs`（导出 Main@L5.1 后用 ffprobe 断言 `profile == "Main"` 且 `level == 51`）。

- 读出来的语义：H.264 级别是**文件对解码器的承诺**——它限制最大帧宏块数（MaxFS）与宏块速率（MaxMBPS），也限制参考帧缓存与码率。写低了不会让画面变小，只会让播放器照着一个装不下的规格去解；所以 FilmCraft 的规则是「低于需要的就抬高」。这不是可选的宽松，而是唯一正确的行为。
- AVE 现状与差异：此前完全交 libx264 自选（我们的 320x180@25 素材实测自动落在 level 30），没有任何字段能声明「这是 4.1 母版」；平台按级别验收时只能事后探测。
- 收敛方式：
  - **契约**：`outputH264Level?: uint`（level × 10）。
  - **域校验**：必须是标准级别之一（`10/11/12/13/20/21/22/30/31/32/40/41/42/50/51/52/60/61/62`），`43` 这种不存在的数直接 `PLAN_SEMANTIC_INVALID`；纯音频交付 → `CAPABILITY_UNAVAILABLE`（没有视频流可声明）。
  - **可计算的「需要」**：`packages/domain` 新增 `H264_LEVELS` 表（每级的 `MaxFS`/`MaxMBPS`）、`H264_LEVEL_VALUES` 与 `minimumH264Level(width, height, fps)`（宏块数按 `ceil(w/16)*ceil(h/16)` 计）。后端在成片编码时取 `max(authored, minimumH264Level(...))` 写 `-level:v <major>.<minor>`；没写 `outputFrame` 时用首个 v1 段经过变换后的几何。
  - **不静默**：`renderToFile` 把 `{ authored, signalled }` 带回 QA 报告（`h264Level` 段），于是「方案说 1.1、文件写 1.2」是可查的事实，而不是一个只有编码器知道的意外。这与本会话一贯的「方案与文件必须对得上」一致；FilmCraft 的抬升是纯内部的，AVE 让它留下证据。
  - **工作台**：交付行新增「级别」下拉（自动 / 3.1 / 4.0 / 4.1 / 5.1），摘要写 `· 级别 4.1`，纯音频交付时禁用并复位。
  - **提示词**：planner 说明单位（×10）、标准级别集合、抬升语义与纯音频不能写。
- 未采用：把级别也应用到预览（代理固定 640x360，级别随几何自动够用；给预览写 `-level:v` 只会改变代理字节）、在契约里接受任意整数再在编码时夹紧（那会让 `43` 变成 `42`，作者永远不知道写错了）、按级别推导码率上限（`outputMaxBitrateKbps` 已经是显式字段，两个来源决定一件事会互相打架）、把 QA 的 `h264Level` 也塞进 `export_summary`（`ExportSummarySchema` 是 strict 的，改它要动契约与 196 个基线 fixture，收益小于风险；QA 产物本身已是项目事实）。
- 实测：`daemon.e2e` 用黄金样片取 2 秒、`outputFrame=320x180`：写 `outputH264Level="41"` 时交付文件 `ffprobe` 的 `level=41`（自动编码时同一素材是 30）；写 `"11"`（1.1 的 396 宏块/帧够 240，但 3000 宏块/秒不够 6000）时文件被抬到 `level=12`，且成片 QA 报告里恰为 `h264Level={authored:11, signalled:12}` —— 抬升既发生了，也留下了记录；`"43"` 与「纯音频 + 级别」在 `submit_plan` 被拒；两份交付全片 `-xerror` 解码无错。`web-workbench.test.ts` 钉住 `h264LevelFor` 与字段落地（纯音频/缺省不写）。Chromium 用例选 4.1 后摘要出现 `级别 4.1`、切回自动消失、纯音频时下拉 `isDisabled()`。

## 55. FilmCraft 的 `Video Transitions` 文件夹 → AVE 的擦除/推入（2026-12-01）

源码对象：`filmcraft/crates/project/src/vtransition.rs`（模块头写明「84 transitions in 10 folders」；`VIDEO_TRANSITION_FOLDERS = ["Animation", "Dissolve", "Grunge & Distort", "Immersive Video", "Lights & Blurs", "Slide", "Smart Tools", "Text", "Transformers", "Wipe"]`，`DIR_OPTS = ["From North", "From East", "From South", "From West"]` 且注释说明 `From West` 是「moves left → right」；`cross_dissolve`、`dip_to_black`、`wipe`、`push` 等都有稳定 id）、`render` crate 按 id 查像素实现（本仓库不含）。

- 读出来的语义：转场不是「一条曲线」，而是**按视觉行为分族的目录**——溶解族改变混合比例，擦除/推入族让一条边界扫过画面。后者的关键性质是「同一时刻画面被分成两个区域，各自仍是原素材的颜色」，这与溶解的「每个像素都是两者加权」在像素上可判定地不同；方向是这族的一个参数（FilmCraft 用 `direction` 枚举），而不是另一个转场。
- AVE 现状与差异：此前只有 `crossfade`（`xfade=fade`）与 `fade`（`xfade=fadeblack`），都是溶解族；想做「硬切感更强的转场」只能在外部剪好再导入。
- 收敛方式：
  - **契约**：`transitionOperations[].kind` 扩为 `["crossfade", "fade", "wipe", "slide"]`。
  - **域校验**：`TRANSITION_LOOKS` 作为运行期兜底（顺序错的存储方案仍被拒），文案改为 `Only crossfade/fade/wipe/slide transitions are supported`；同帧率、整帧对齐等既有不变量对这四种一视同仁。
  - **后端**：`wipe → xfade=wiperight`、`slide → xfade=slideright`（实测这两个方向都是「新画面自左进入、边界向右走」，与工作台标签一致）；`crossfade`/`fade` 映射不变。声音仍按 `audioCurve` 交叉淡化，四种转场共用同一条 `acrossfade`。
  - **工作台**：转场下拉从三项变五项（无 / 交叉淡化 / 黑场过渡 / 擦除 / 推入），摘要照旧由 `SEQUENCE_TRANSITION_LABEL` 生成（`1 个 0.4s 擦除`）。
  - **提示词**：planner 的 `transitionOperations` 一条改成四选一并各自描述视觉行为，避免模型把 wipe 说成「混合」。
- 未采用：把 84 个转场一次搬过来（每个都要有像素判据与参数模型，AVE 的 profile 只需要「能承诺」的几种）、给 wipe/slide 加方向参数（反方向 = 交换片段顺序，再加一个枚举只会让方案更难读）、把擦除做成「带羽化的混合」（那就退回溶解族了，失去这族的意义）、按 FilmCraft 的 `From West` 默认方向命名（AVE 的标签直接说「自左进入」，不引入方位词）。
- 实测：`daemon.e2e` 用红/蓝各 1 秒素材、0.4 s 转场，只跑预览（转场在预览与成片共用同一段滤镜代码），在重叠中点 0.79 s 取左右外三分之一（预览是 640x360，故 200 宽、x=0 与 x=440）：`crossfade` 的左右都是 61（整幅混合），`wipe` 与 `slide` 都是左 41 / 右 81（左侧纯蓝 incoming、右侧纯红 outgoing），差值 > 25 且方向固定 —— 「硬边扫过」与「整幅混合」被互斥地判出来。`web-workbench.test.ts` 钉住 `kind` 原样进方案（渲染器才做 xfade 映射）。Chromium 用例在转场下拉里选「擦除」「推入」后摘要分别出现 `1 个 0.4s 擦除` / `1 个 0.4s 推入`。

## 56. FilmCraft 的 `dip_to_white` → AVE 的白场过渡（2026-12-01）

源码对象：`filmcraft/crates/project/src/vtransition.rs` 的 `Dissolve` 文件夹：`cross_dissolve`、`dip_to_black`、`dip_to_white`、`dip_to_color`（带 `color` 与 `hold` 参数）、`film_dissolve`、`luma_fade` 等并列，都是 `EffectKind::VideoTransition` 的稳定 id。

- 读出来的语义：白场不是「黑场换个颜色」的随意变体，而是**同一族的第二个基准 look**——它把整幅画面推到白再落回来，观感是闪白/回忆/换章；黑场则收束、结束。两者在时间轴上形状相同（整幅亮度先推满再回落），但在像素上一个是最大值、一个是最小值，因此可以互斥地判定。
- AVE 现状与差异：只有 `crossfade`（混合）与 `fade`（压黑）两种溶解；「闪白」在 AVE 里没有任何表达方式。
- 收敛方式：
  - **契约**：`transitionOperations[].kind` 增 `"fadeWhite"`（与 `fade` 并列；JSON 里用 camelCase 与本项目其它枚举一致）。
  - **域校验**：`TRANSITION_LOOKS` 与拒绝文案同步为五项。
  - **后端**：`fadeWhite → xfade=transition=fadewhite`；其余映射不变，声音照旧按 `audioCurve` 交叉淡化。
  - **工作台**：转场下拉增「白场过渡」，摘要 `1 个 0.4s 白场过渡`。
  - **提示词**：五种 kind 各自描述观感（含「适合回忆/闪白」这种用法提示，避免模型只会用交叉淡化）。
- 未采用：`dip_to_color` 的任意颜色（要往契约里塞颜色、还要定义白场是不是它的特例；真实用法里白/黑已够）、给白场单独加 `hold` 参数（FilmCraft 的 `hold` 是 `dip_to_color` 的停留比例，AVE 的转场时长已经能表达停留感）、把白场实现成 `fade` + 调色（那会在回调段落里引入色偏，而 xfade 的 `fadewhite` 就是这条曲线）。
- 实测：`daemon.e2e` 用红/蓝各 1 秒素材、0.4 s 转场只跑预览（转场代码预览与成片共用），在重叠中点 0.79 s 取整幅 `YAVG`：`fadeWhite` 181、`fade` 14、`crossfade` 61，三条判据（>150 / <30 / 50–72）互斥，说明白场既不是黑场也不是混合。`web-workbench.test.ts` 钉住 `fadeWhite` 原样进方案。Chromium 用例在转场下拉里选「白场过渡」后摘要出现 `1 个 0.4s 白场过渡`。

## 57. FilmCraft 的「合成输入 + 解码容差」→ 黄金样片生成的互斥与字节确定性（2026-12-01）

源码对象：`filmcraft/crates/engine/src/voiceover.rs`（`SyntheticInput`：模块头写明「headless sessions (CLI, MCP, tests) use [`SyntheticInput`], a deterministic generated signal that produces exactly as many samples as the timeline asks for」，信号是 440 Hz 正弦/安静，不依赖真实录音）、`filmcraft/crates/export/src/mjpeg.rs` 的回归测试注释（「Lossy implementations need not produce the same bytes/pixels. Keep the mean decoded difference within 4/255 and source-error regression within 1/255 across flat fields, ramps, saturated edges and deterministic noise」）。

- 读出来的两条设计判断：
  1. **测试素材要能自己造**，且造出来的东西与「时间轴要求多少」严格对应；这样无头会话不需要外部素材，也不需要网络。
  2. **有损编码器不承诺字节相同**，只承诺「解码后的均值误差在容差内」。也就是说 FilmCraft 把「字节确定」与「观感等价」分成两件事，对前者只在格式真的保证时才声明。
- AVE 现状与差异：`conformance/r0-baseline/generate_golden_media.py` 的 docstring 自称「deterministic R0 golden media samples」，质检脚本也把每个样片的 `sha256` 打进报告，但实测**同一台机器同一命令跑两次，`multistream_sub.mkv` 的哈希不同**（Matroska 每次写随机 Segment UID），MP4 也会带编码器版本字样——「确定性」只是文档里的一句话，不是可验证的事实。更要紧的是这个生成器被两个 e2e 文件（`daemon.e2e`、`workbench.e2e`）在 vitest 的两个并行 worker 里各调一次，六路 libx264 同时起线程时 x264 创建线程失败，报 `Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height`，于是全量测试偶发**假红**（上一次迭代已把它记成「与本改动无关的失败」）。
- 收敛方式（一个文件，两件事，互不混淆）：
  - **资源争用不是不确定性**：进程间文件锁（POSIX `fcntl.flock`，Windows 走 `msvcrt.locking` 的等价分支——生成器也被 `npm test` 在 Windows 开发机上调起，不能让 `import fcntl` 变成新的失败点）在 `$TMPDIR/ave-r0-golden-media.lock` 上做跨进程互斥，非阻塞轮询 0.05 s、超时 300 s 报错（而不是静默等死）；`--verify` 的解码校验也在同一次持锁内完成，避免一边编码一边全量解码。**不动编码参数**（没有 `-threads` 覆盖），所以画面与码控与改动前逐帧一致。
  - **确定性要真的成立**：四条 ffmpeg 命令都加 `-flags +bitexact -fflags +bitexact`（`BITEXACT` 常量），去掉编码器版本字样与 Matroska 随机 UID。这样 `--verify` 报告里的 `sha256` 才是一个可以跨运行比对的数（跨机器/跨 libx264 版本仍不承诺，这一点与 FilmCraft 的容差立场一致：判据看解码属性，不看哈希）。
- 未采用：给 ffmpeg 加 `-threads 1`（能让并发不崩，但会改掉样片的码控轨迹，等于用「样本变了」换「并发不崩」）、把样片提交进仓库当 fixture（四份二进制会让仓库与 CI 缓存变重，而它们 1.7 s 就能重造）、让 `verify_r0_baseline.py` pin 住四个哈希（那会把「本机 libx264 版本」写进基线，任何 ffmpeg 升级都变红）、把生成器整体换成 Python 自己写 MP4（为了确定性重写一个编码器是本末倒置）。
- 实测：
  - 加锁前 6 并发（`/tmp/gen-race`）：2 个进程 exit=1，stderr 即上面那句 x264 报错。
  - 加锁后 8 并发 `--verify`（`/tmp/par8`）：**8/8 exit=0**，总耗时 5.3 s；8 份产物按哈希分组，四个文件各 8 份完全相同（`08094d71…`、`37dc62b9…`、`9a86ad37…`、`30a7cb29…`）。
  - 两次串行 `--verify`（`/tmp/det-a`、`/tmp/det-b`）：四个文件 `SAME`，含此前哈希每次不同的 `multistream_sub.mkv`。
  - 锁本身的语义单独探过（`/tmp/lockprobe.py`，同一把锁由子进程持有）：持有 1.2 s 时本进程实测等待 1.00 s 后拿到锁；`timeout=0.2` 时抛出 `Timed out after 0.2s waiting for /tmp/ave-r0-golden-media.lock`（不是静默死等）；持有者退出后立即重新获得。
  - 全量 `npm test`：24 文件 / 157 用例全绿；`verify_r0_baseline.py` 仍然报「4 golden media samples verified & decoded」——它校验的是流数与帧率等属性，没有 pin 哈希，因此字节变化不影响基线。

## 58. FilmCraft 的 `AudioSettings.channels` → AVE 的交付声道折叠（2026-12-01）

源码对象：`filmcraft/crates/export/src/settings.rs` 的 `AudioSettings { codec, sample_rate, channels, bitrate_kbps, bits, float, flac_level }`（`channels` 注释写明「1 (mono), 2 (stereo) or 6 (5.1: L, R, C, LFE, Ls, Rs)」，默认 2）与 `crates/export/src/audio_out.rs` 的 `mix_live`：`if self.channels == 1 { vec![st[0].iter().zip(&st[1]).map(|(l, r)| 0.5 * (l + r)).collect()] } else { st }`，模块头写着「the sequence mix at the output sample rate, folded to the output channel count, with Export ▸ Effects ▸ Loudness Normalization (a BS.1770-4 measuring pass over the export range…)」。

- 读出来的三条语义：
  1. **声道数是导出属性**，混音本身是工程的（这里是立体声），导出时折叠；预览不折叠。
  2. **折叠系数是算术平均** `0.5·(L+R)`，不是 −3 dB 功率和 —— 单边有声的素材折完掉 6 dB，这是可以量出来的差别。
  3. **响度归一化测的是折叠后的结果**（`AudioOut::new` 先用 `r.channels` 建 limiter，测量与增益都跑在这个声道数上），所以「先折后测」的顺序是语义的一部分，不是实现细节。
- AVE 现状与差异：交付只有「带不带声音」（`includeAudio`）与「目标响度」（`outputLufs`），没有声道数的概念；一个给手机/播客的单声道母版只能在外面转一遍再交付。
- 收敛方式：
  - **契约**：`outputAudioChannels?: "mono" | "stereo"`。写成枚举而不是整数：FilmCraft 的 6 需要真正的 5.1 混音，而 AVE 的混音是立体声，写 `6` 只会得到一个假的上混。
  - **域校验**：`includeAudio: false` + 声道 → `CAPABILITY_UNAVAILABLE`（没有声音就没有可折叠的声道）；其余组合（含纯音频交付、与 `outputLufs` 同用）都合法。
  - **后端**：折叠不进渲染滤镜图，而是落在交付音频那一趟（与响度共用的 `finishDeliveryAudio`）。先 `ffprobe` 读**交付文件自己**的声道数，再决定 `pan=mono|c0=0.5*c0+0.5*c1` / `pan=stereo|c0=c0|c1=c0`（已经是对应声道数时不动），随后 `ebur128` 在**折叠后**的音频上测量（`-af "<fold>,ebur128=peak=true"`），最后 `-map 0 -c copy -c:a aac -ar 48000` 一趟写回，并沿用既有的 `apad,atrim=end_sample` 采样数钉死。
  - **QA**：`audioChannels: { authored, delivered }` 进报告，同时 `assertCandidateAudio` 的比较基准从「素材的声道数」换成「方案写的声道数」——立体声素材交付成单声道是交付，不是不匹配；预览走原混音（不折叠），它的审片代理复制的是**成片**的音轨，所以代理也用同一个声道数校验，否则每次单声道交付的代理都会假红。
  - **工作台**：交付行新增「声道」（跟随混音 / 单声道 / 立体声），摘要写 `· 单声道交付`；关掉「声音」时下拉禁用并复位。`aria-label` 用「交付声道」，与既有的「交付带声音」不是子串关系。
  - **提示词**：planner 说明两种取值、折叠系数不是功率和、只作用于成片、响度测的是折叠后、与 `includeAudio=false` 互斥。
- 未采用：把 5.1 写进契约再做上混（AVE 没有环绕混音，上混出来的 6 条只是同一条声音的复制）、用 `-ac 1` / `aformat=channel_layouts=mono` 折叠（**实测反例**：这台 FFmpeg 把立体声 AAC 解码流丢右声道而不是求和，交付会凭空响 6 dB）、在渲染滤镜图里折叠（那样纯音频交付与「无画面」的两条分支要走两套逻辑，而且响度还得在另一趟里重折一次才能测对）、把折叠做成动态压缩（折叠是线性的，任何动态处理都会改掉作者的电平关系）。
- 实测：`daemon.e2e` 造一份「左声道满幅 440 Hz、右声道静音」的立体声素材取 2 秒交付——不写字段：`channels=2`、0.2 s 之后峰值 0.0 dB；写 `"mono"`：`channels=1`、峰值 −6.2 dB（功率和会是 −3）；写 `"stereo"`：仍是 `channels=2`、0.0 dB；写 `"mono"` + `outputLufs=−14`：`channels=1` 且实测 −14.0 LUFS（证明测的是折叠后的音频）。四份文件全片 `-xerror` 解码无错，QA 报告里留 `audioChannels={authored:1,delivered:1}` 与 `{authored:2,delivered:2}`；`includeAudio=false` 带声道与 `"5.1"` 两例在 `submit_plan` 被拒。`web-workbench.test.ts` 钉住 `audioChannelsFor` 与字段落地（静音交付不写）；Chromium 用例选「单声道」后摘要出现 `单声道交付`、切回跟随消失、关掉声音时下拉禁用且复位。

