# ICP 与核心用户痛点调研（AVE）

> 生成时间：2026-11-29 · 运行目录：`autoresearch/improve-261129-1051/`

## 1. 理想客户画像（ICP）

依据 [`demo/01-product.md`](../../demo/01-product.md)（§1–§2），AVE 的核心 ICP 是**本地优先、注重素材隐私与成片可控性的桌面视频创作者与小型制作团队**：

- **典型场景**：在桌面端（Windows / macOS / Linux）处理未公开商业素材、客户片源、访谈或实拍镜头，希望借助自然语言 Agent 加速粗剪、去杂物/去人物、切点分析等重复工作，同时对**生成区域（mask/锚帧）、云端外发范围、计算成本、音画质量与最终交付**保留完全的人工审批与可追溯控制。
- **次级协作者**：通过同一桌面工作区配对的 **Android 手机远程监督端**（`viewer` 只读审片 / `operator` 审批、取消、校验下载成片），不承担复杂帧修，也不依赖第三方云托管项目。
- **与竞品差异**：不接受云端编辑器的宽泛版权/肖像授权条款（如 CapCut 云服务 ToS 争议），不接受黑盒抽卡式高积分消耗与不可微调的生成工作流（如 Runway），也不愿牺牲传统时间线与媒体保真（如 Descript 在非口播/多流 VFR 场景的局限）。

---

## 2. 10 大 ICP 痛点与外部/代码证据

### C1 · 模型配置门槛高与真实 Planner 接入黑盒（R3 实机未通过）
- **痛点**：除 Electron 桌面专享 ChatGPT 登录外，创作者接入自有 OpenAI 兼容或本地 LLM（Ollama / vLLM / 企业网关）只能手动设置环境变量 `AVE_PLANNER_BASE_URL` / `AVE_PLANNER_API_KEY`，缺乏引导配置、严格 JSON Schema 工具调用自检（E02）及加密凭据存储；一旦 endpoint 不支持 strict tool-calling，规划直接运行时报错。
- **仓库证据**：`ROADMAP.md:19`（R3 实机验证「未通过 · 真实模型 provider 未接入验收」）、`services/daemon/src/planner-controller.ts:87-108`、`apps/web/src/components/AgentDock.tsx:604-695`。
- **外部证据**：Descript/Runway 创作者在接入 AI 助手时普遍担心厂商绑定与订阅溢价，倾向可控的自带模型或本地模型方案（[reel-stack.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHdVD2W2Tb-Lg3zWz2AGcnd0bZrbw0B_WqKp2Ftw_LsB64KFAdR4OITrGe7-RXYzA5BZIVUg_0ktjh0a4Suz30kM78l335lW-oDxHyQMDJrz9qwZDR2dLvaqnVpdPW6l-4lK-tJZH2y5z2XvXZ8pquH7ly_GqYOzVQtAAm_)）。

### C2 · 能力状态失真与 GPU/SAM2/VACE 不可用时反馈模糊（R4 实机未通过）
- **痛点**：顶栏无条件把静态注册表里的 `sam2` / `vace` 引擎识别为 **`GPU Ready`**，导致无 GPU 或未配置权重的用户误以为局部生成可用，点击对象编辑/追踪直到深层才触发 `CAPABILITY_UNAVAILABLE`；且缺乏一键环境探测与显存/驱动诊断。
- **仓库证据**：`apps/web/src/components/TopBar.tsx:42-46`、`services/daemon/src/rpc-registry.ts:199-207`、`services/daemon/src/media-worker-bridge.ts:106-125,150-156`、`ROADMAP.md:20`。
- **外部证据**：本地 AI 视频流程（ComfyUI/Resolve Neural Engine/局部扩散）最常见挫折之一是显存争用与未预检直接崩溃（[wideframe.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQH8PZQQyrC-NqHOI5QFknya_WCG9wM9Cw7EC4bAq4jPTSvlbRxa5ujnmPX0JHLvj18Vqjc1DqDqJqG9uyt4j4XoBS23RPELzRmNgLSSghPLTSZws2nd9T-HHMOVchmzjFWmZ7qO92-PZ58mYtVSCfzLASmdhokV45khga2jsDxi_A==)）。

### C3 · 生成成本、外发隐私范围与计划变更在审批前不可见
- **痛点**：审批卡片仅展示一行 `diffSummary.summary`，合同里已有的 `generationCostCapMicros`、`externalDestinations`、`requiredInputs`、`expiresAt` 及具体操作明细未渲染；用户无法在点击「批准并执行」前确认花费上限、哪些数据将发往外部以及具体会改哪几段。
- **仓库证据**：`packages/contracts/src/v1.ts:223-255`、`apps/web/src/components/AgentDock.tsx:259-303`、`demo/01-product.md:71`。
- **外部证据**：创作者对 AI 视频工具最大的商业顾虑集中在 Runway 式快速消耗积分的不透明成本，以及 CapCut 云端 ToS 引发的素材外发/肖像隐私焦虑（[elizabethgearhartphd.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGBTBhN6u_0Dh2OSRGU03AITUqVoWMHrH2c8hBl3pvy5t0Pb9Mp1VuKk8H8yuxVD-FWw7gPtdz_1Ai2sG32oAD3QUfJtM9BEL66rqtLTvrcKPeSGuiZhiQwYByoWOxlXgzJvBJd3J0ObYO7GmmTPCzfUw==)、[pexo.ai](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHl-RIxJ16lCJxPvMt11M_Xpsaf6hdU5pt9UqKSl6IJvBYJkasqlYMAJJma_RB20RBN0XP7UCep8ui1Mx63BRVsA9Q_GWx8HGP6p4WjPREYAONT1JlaAJ4V_j9TlMavNDs=)）。

### C4 · 局部对象编辑缺乏精细人工掩码修整与因果/边缘闪烁控制
- **痛点**：对象编辑 UI（`ObjectEditPanel.tsx`）在单帧审片阶段只显示静态图与批准/驳回按钮，无法在画布上点选正/负前景提示点修正漏选、阴影或边缘光晕（尽管后端 `video.v1.inspect_frame` 与 `create_mask_revision` RPC 已支持点选！）；且原片/成片 50/50 对比视图未同步播放头与播放状态，难以逐帧检查纹理闪烁（boiling）与边缘伪影。
- **仓库证据**：`apps/web/src/ObjectEditPanel.tsx:126-130`、`services/daemon/src/media-worker-bridge.ts:278-418`、`apps/web/src/components/MonitorDeck.tsx:484-523`。
- **外部证据**：AI 视频修复/去物最大痛点是「单帧好看、多帧闪烁（texture boiling）」、「边缘光晕」与「阴影/反射残留」，创作者必须通过精细点选与羽化/锚帧逐帧比对才能交付（[montagea.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQE2ziCedNF8GCZ6UPBz-iJZ1wjRqpQIKwqZVpU-uhX2DLnlQ3FXtinbWx7WgjQv0fQKtqXw50gmewD-eLeXNWthycTG4YKoQTeYwW_ibs0WesjIkIw-MCcPTZTSfELFCbyCq_F-fvbYq4uf6imgfxzsxDW7EVN0_BE9pYbKphcc)、[unifab.ai](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGUZy1a3hcrOHSu0nH8KAkXFVZw2lyDg0ITIyfcvlt91aYDDGd_bEgFo1Fla9wU75Xc3hfbhgR-2OrRWcLBYoBevwoh3Kl8blpP1MhORK_JUloY5G8v5RGdAry0ZbQfV1yCKm4XWXSuZg==)、[arxiv.org](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQEnZUcx5MqLR1TEFau8y9wGhHecmxgeHnoHLkpggyeipD8Kj-thULakrPizrIjSiQF3GJbgvQBtN3yui1T__8QRUw3808w1IfrFP7fUyAoEeT98X7XjNof4UA==)）。

### C5 · VFR / 非零 PTS / 多音轨 / 色彩空间问题在导入时缺乏前置告警（E06）
- **痛点**：手机录屏、OBS 与本地 AI 生成素材普遍存在 VFR（可变帧率）、非零首 PTS、旋转元数据、色彩矩阵缺失或多音轨/字幕流。Daemon 虽在 `probeAndIndex` 计算了 `constantRateStreamUids`，但工作台完全不向创作者展示媒体体检/保真风险报告，直到导出或音画漂移才暴露。
- **仓库证据**：`services/daemon/src/backends/ffmpeg-backend.ts:157-175`、`services/daemon/src/job-supervisor.ts:249-250`、`demo/09-risks-research.md:32,72`。
- **外部证据**：Premiere/Resolve 创作者将 VFR 录屏与本地 AI 片段导入剪辑时，最频繁遭遇音画渐进漂移、掉帧与 Rec.601/709 色彩偏移，被迫手工用 MediaInfo/Shutter Encoder 预检转码（[thepostflow.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHVHJT9LUoP2zc4sG0clE9uHlU_EjnYqtpw3fQKhccixLu0VES7DoPF36MsWqSD8tYxzVJoNkMg543Oqiv1NPaWKN0f0vezZCE0YtpoGB6dm-1Izna7T4fsRXI4JN9AINSywLzsAq_YRSoU4YJAtjTG5Q==)、[cinebotica.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQG38iZtTwF_7KGRV_66pOzziLgE-qxlt11pQvl_IH5pUNC7Z6j8axHdEjC8DEp9AoFndGhQn07dPCC3xW-OUk_Lchy1QMw70iLWukNA2bfyg-6gI23SRjWr0x3ZQabNpXrP4epi5VxgLzlWpnBjxOfVR9y4y2wLtakacwIfTeQciERG94OZuw==)）。

### C6 · 交付可追溯性闭环断裂：ExportManifest 与交付校验未接入 UI
- **痛点**：后端已完整实现 `video.v1.get_export_summary` 与 `video.v1.verify_export`，但桌面工作台「审片与交付 Delivery」从未调用这两个 RPC；创作者导出后看不到 `ExportManifest`（源 hash、FFmpeg 构建、renderRecipeHash、approvalId、全片解码校验结果），无法一键自证可交付与源素材未被修改。
- **仓库证据**：`services/daemon/src/rpc-registry.ts:409-424`、`services/daemon/src/store-queries.ts:68-109`、`apps/web/src/components/MonitorDeck.tsx:622-704`、`demo/01-product.md:46,102`。
- **外部证据**：桌面剪辑师反馈预览正常但成片静默损坏/编码错配是常见交付事故，亟需导出后自动解码与哈希核验（[reddit.com](https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFL8mtcM8hZMbPKGb83ap4lQhKCzEe010lFbsRT8ICHR-BjfD7L8AWiKbhbQs9b3jrY_a4Rq2p8D4CnNd7Fz0HqJwHQyL4kyd64Doy-BMn_84PO2h80jo4sbtR_GJ8YlR5K4f_qStssThTUFJOQWKu2A36xU9hhs0w4vhlLw4b0-pG2Dh96bxDIu0ybKjsN6f0QT4yZFIjR1yo=)）。

### C7 · Android 远程监督配对流程不安全且不可用（R5 实机未通过）
- **痛点**：桌面端没有任何配对邀请生成/已配对设备撤销 UI；移动端需要手工粘贴 `wsUrl` / `deviceId` / `credential`，更严重的是 `MobileSupervisorSession.pairAndConnect` 兑换邀请码时竟然要求把高权限 `ownerToken` 传给手机！此外移动端缺少视频预览播放、断线重连提示、`viewer` 只读态隐藏写按钮和过期 revision 警示。
- **仓库证据**：`apps/mobile/src/App.tsx:88-142`、`apps/mobile/src/supervisor-model.ts:74-106`、`packages/domain/src/authorization.ts:38-46`、`ROADMAP.md:21`。

### C8 · 崩溃恢复、任务控制与非破坏历史回退对用户不可见
- **痛点**：Daemon 崩溃重启后 `recoverJobs()` 与 `reconcileInterruptedPlanningRuns()` 虽写入 `NEEDS_RECONCILIATION` / `run.interrupted`，但工作台既无恢复横幅提示，任务卡片也没有「重试 / 暂停 / 恢复」操作按钮（尽管 `AveJobSupervisor.control` 已实现）；同时 F-08 承诺的「非破坏 Revision 历史与回退」在当前版本尚无时间线版本浏览器与回退路径。
- **仓库证据**：`storage/sqlite/src/repositories/job-outbox-repository.ts:943-995`、`services/daemon/src/job-supervisor.ts:48-65`、`apps/web/src/components/AgentDock.tsx:305-357`、`demo/01-product.md:44-45`。

### C9 · 模型许可治理（默认拒绝注册表）与 QA 阈值标定（E12）缺失
- **痛点**：`MODEL_REGISTRY` 仅保存简陋 8 字段，缺失 `demo/09-risks-research.md:61` 规定的 12 项许可/SHA-256/商用限制/审核人字段，且无 UI 展示许可合规与归属声明；同时 `evaluateObjectQa` 将未标定的 `OBJECT_EDIT_QA_LIMITS` 写死为硬判定，违背 E12「未标定只报告、不可作硬门」原则。
- **仓库证据**：`packages/domain/src/model-gateway.ts:8-90`、`packages/domain/src/object-qa.ts:34-58`、`demo/09-risks-research.md:38,61`。

### C10 · 首次上手冷启动、桌面/移动真机发布验收与本地磁盘/可观测性缺口
- **痛点**：
  1. 新用户首次打开看到空白项目列表，无内置黄金样本体验与引导闭环；
  2. 三桌面与 Android 安装包流水线（`native-installers.yml`）仅对 macOS 做基础检查，缺 Windows/Linux 实包 smoke、代码签名/公证验证、SBOM 与 Android APK 构建流水线（导致 R2/R5 实机列全部「未通过」）；
  3. `ContentAddressedStore` 没有任何基于 Revision pin 的 GC 或磁盘准入控制，长期剪辑会无上限占满用户磁盘；
  4. Electron 主进程未接入 `crashReporter` 与脱敏诊断导出，故障排查困难；
  5. 缺固定设备×模型性能基准回归套件及键盘/非颜色可访问性保障。
- **仓库证据**：`apps/web/src/components/ProjectRail.tsx:120-124`、`.github/workflows/native-installers.yml:72-87`、`storage/cas/src/cas.ts:21-242`、`apps/desktop/src/main.ts:47-124`、`demo/01-product.md:72-77`、`demo/08-delivery.md:75-123`。
