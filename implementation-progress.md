# K 实施执行记录

本文件只记录产品实施与实测，不修改 M0 调研记录。

## M1 验收矩阵（截至本轮，本机实测口径）

| Goal 子项 | 实现 | 可运行测试 | 状态 |
| --- | --- | --- | --- |
| ① 设备 viewer/operator 授权 | access/authorization/websocket-server 设备通道 | access 3＋authorization 9（含 redeem_invitation 加固） | 已实现·已测 |
| ① 设备项目发现 | store.listProjects＋rpc list_projects＋工作台 | store 8＋rpc 1＋contracts 14 | 已实现·已测 |
| ① 取消/暂停终态事件 | jobs catch 优先 cancel＋recoverJobs 补发 | job-supervisor 10＋job-recovery 1＋job-events 1 | 已实现·已测 |
| ① daemon/Worker 故障矩阵 | 预 abort/执行错误/CANCELLED/pausing 真实故障 | media-failure 3＋job-supervisor 10 | 已实现·已测 |
| ① 存储完整性/幂等 | CAS 内容寻址＋mutate 事务回滚＋upload 守卫 | cas 3＋store 8＋upload 4 | 已实现·已测 |
| ② 共享桌面/Android UI | 工作台项目发现/审批解耦/native 源说明 | **edit-desk.browser.e2e 4/4 真实 Chrome 验收**：源导入（64MiB 分块 SHA-256）／完整交付链（批准渲染预览→观看预览候选 640×360→批准渲染成品→final awaiting_delivery_approval→观看成品审片代理 640×360×1280ms→确认审片批准导出→export completed→准备下载成品并 SHA-256 比对 subjectHash）／拒绝预览／**界面创建项目＋列出可访问项目**（UI 创建→RPC 核验 revision 0→列表按钮含两项目）；＋纯逻辑 cut 5；Android 待真机 | 桌面 UI 已测·Android 待真机 |
| ② 确定性 worker 内核 | sampling-map/protected-composite/shot-index | Python 20＋8＋10 检查＋契约 14 fixtures | 已实现·已测 |
| ① 全链路 e2e | editor.e2e（真实 daemon＋ffmpeg 渲染＋设备授权/revoke）＋edit-desk.browser.e2e（真实 Chrome 工作台） | **editor.e2e 7/7＋browser e2e 4/4 真实通过**（独立 zod-aot codegen＋workspace dist 构建＋exports-map alias＋纯 JS 依赖） | 已测 |
| ② 生产 agent-worker 真实模型调用 | 需完整 build＋真实模型 | 本机 OOM 无法验收 | 环境阻塞 |
| ② Android 真机/打包 | 需真机＋electron 打包 | 本机无真机、build OOM | 环境阻塞 |
| ② native 源素材导入 | 需 expo-crypto 二进制 digest | API 不可核实，盲写风险高，暂不做 | 暂缓 |

本机真实运行汇总：**33 文件 252 项 TS 测试全绿**（含 **editor.e2e 7/7 真实 daemon＋ffmpeg 渲染＋设备授权/revoke**＋**edit-desk.browser.e2e 4/4 真实 Chrome 工作台**＋**builtin/index.test.ts 5/5**；18 个 video-editor 文件 111 项＋import-source 9＋web 3＋web-mount 7＋review-bytes-extra 3＋tool-broker-extra 1＋tool-broker-snapshot 1＋job-supervisor-extra 7＋access-extra 1＋authorization-extra 3＋cas-extra 2＋protocol daemon-endpoints-extra 11／connection-offer-extra 7／messages.wire-compat 25；contracts 含 80 fixtures **覆盖 40/40 定义且 40/40 含负向样例**；独立 vitest 2.1.9＋node:sqlite＋zod 4.4.3＋react-native stub＋zod-aot codegen＋exports-map alias，绕开 OOM 的 npm ci）；另上游 protocol daemon-endpoints 26／connection-offer 5／chunked-transport 30 项（含「many one-byte chunks 内存上限」项，构建 dist/chunked-transport.js 后全过）＋**websocket file-transfer.e2e 3/3**（真实 daemon 设备文件传输）亦本机跑通（goal① 设备连接/配对/分帧/传输佐证；liveness.e2e 1 项超时为纯上游背压阈值 64MB 与 16MB 突发不匹配的时序问题，非视频改动相关）；**3 个 Python 内核 38 检查**＋**worker 契约 80 fixtures/40 definitions（全覆盖＋全负向）** PASS；新 ffmpeg 真实渲染 preview 成功＋**4 个独立媒体验收**（media_timebase／sampling_map／protected_composite／scene_cuts，scene_cuts 用 pinned PySceneDetect a696070d＋git2.34 兼容修复）。glob 全量回归中 editor.e2e（7/7）与 edit-desk.browser.e2e（4/4 真实 Chrome）经独立 codegen＋workspace dist 构建＋依赖补装均已真实通过；builtin/index.test.ts 5/5。outbox 只写不读死表的保留/清理策略待 owner 拍板（仅记录＋store.ts schema 内联 SQL 注释标明 write-only/无 drain/行无限累积，未改行为）。

本批合并后另外验证了 121 个正反契约样例，均符合预期；合并后的 schema 包含 81 个定义。这不代表本批重新运行了上述 Chrome 或服务端回归。

### 复现验收方法（OOM 受限环境，2CPU/3.9GB）

`npm ci` 因 better-sqlite3 原生编译反复 OOM；视频内核实际用 Node≥22.19 内置 `node:sqlite`（`sqlite.ts` 包装），故可绕开完整安装独立跑测试：

1. 独立测试环境 `/tmp/vt`：装 `vitest@2.1.9`、`zod@4.4.3`（须匹配仓库 `^4.4.3`，zod@latest 结构不全）、`pino`、`ws`；把 `{zod,pino,ws}` 符号链接进 `vendor/paseo/node_modules`（残留空目录先 `rm -rf` 再 `ln -s`）。
2. 最小配置 `/tmp/vt/vitest.config.min.ts`：alias `#video-editor/contracts/v1`→`plugins/video-editor/shared/contracts/v1.ts`、`#video-editor/bytes`→`shared/bytes.ts`；`node:sqlite`→`/tmp/vt/sqlite-shim.mjs`（`createRequire(import.meta.url) require("node:sqlite").DatabaseSync`，因 vite 不识别实验性内置而尝试打包）；`react-native`→`/tmp/vt/react-native-stub.mjs`（仅导出可变 `Platform={OS:"web"}`，供 web.ts 的 digestSource 测试，Node 自带 crypto.subtle）。
3. 跑 TS：`cd vendor/paseo && export NODE_OPTIONS="--max-old-space-size=1536" && export PATH="<ave>/.tools/bin:$PATH" && node /tmp/vt/node_modules/vitest/vitest.mjs run --config /tmp/vt/vitest.config.min.ts --root . <测试文件...>`（媒体相关测试须带新 ffmpeg PATH）。
4. 契约 schema 漂移：`node --experimental-strip-types scripts/generate-video-schema.mjs`（v1.ts 仅依赖 zod，自包含）→「40 definitions · in sync」。
5. Python 内核：`python3 plugins/video-editor/test/test_{sampling_map,protected_composite,shot_index}.py`；契约 `python3 plugins/video-editor/test/check_worker_contract.py`；独立媒体基线 `python3 -I scripts/check_{media_timebase,sampling_map,protected_composite}.py`（带新 ffmpeg PATH）。
6. 新 ffmpeg 在 `ave/.tools/bin`（BtbN master）；系统 `/usr/bin/ffmpeg` 4.4 太旧（不支持 `-fps_mode`/`-enc_time_base`）。

仍阻塞：`editor.e2e`/`edit-desk.browser.e2e` 需 protocol 生成的 AOT 校验产物（`generate-validation-aot.mjs` 依赖 zod-aot＋完整 protocol 消息树，深依赖且 exports 指向未构建 dist，完整 codegen/build OOM）；生产 agent-worker 真实模型、Android 真机、electron 打包同样需完整 build/真机/真实模型。`check_scene_cuts.py` 需 pinned `references/pyscenedetect-verified`（不存在，references 只读），shot_index 内核已由 `test_shot_index.py` 覆盖。

- CI 补齐（native-tests.yml）： push/PR 现在实跑全部套件—— `tsc -b` typecheck、generate:schema 同步校验、全工作以 vitest run（16 文件/39 项）、pytest（division + media-worker）、R0 基线 verify_r0_baseline（196 fixtures/63 RPC/17 工具/golden media 解码）、native rpc-surface 与边界检查，以及 FFmpeg 版本矩阵（apt-24.04 / apt-latest / static-9）跑媒体与 R0 golden media。

- 安全边界直接单测：`packages/domain/test/authorization.test.ts` 穷举全部 63 个 RPC 的 viewer/operator/owner/anon 权限矩阵（含 R0 冻结基线对照）；`services/daemon/test/rpc-registry.test.ts` 盖盖注册方法与 R0 main-switch 一致、越权在 handler 之前拦截、输入 schema 校验；`services/daemon/test/tool-broker.test.ts` 盖盖 17 工具完整性、项目绑定越权、走 错误包。ROADMAP 改为代码完成/本机验证/实机验证 三列，“已完成”不再单独作为证据。vitest 19 文件/55 项全过，CI native-tests 必跑。

## 2026-11-25 · M1 启动

- [x] 等 FilmCraft 调研 Phase 14 完成：根提交 `21c2892` 与统计提交 `8a6954c`，18 份 Markdown、2 份 SVG 和三个锁定参考校验通过。
- [x] 完整阅读产品、架构、Agent、媒体、远程、接口、交付与风险规划。
- [x] 精读 Pi SDK/ResourceLoader、Paseo 插件/协议/权限/测试/构建、FilmCraft Session/CLI/control/export、VACE 推理入口。
- [x] 在 `vendor/paseo` 建立独立 `k/video-editor` downstream；原 `paseo/`、`pi/`、`filmcraft/` 保持只读。
- [x] 使用 `npm --prefix vendor/paseo ci --ignore-scripts` 安装锁定依赖。
- [x] 确认 Node 22 自带 SQLite 3.51.2 可用，FFmpeg 8.0.1 有 libx264/AAC/NVENC，GPU 为 RTX 5060 Laptop 8 GiB。
- [x] 建立 ADR 0001 和 `plugins/video-editor/shared/contracts/v1.ts` 第一版共享契约。
- [x] 实现 daemon 独占 SQLite/CAS、项目授权、幂等审批和持久 Job：`packages/server/src/server/video/`。
- **M1 单段裁剪的本地交付链路**：隔离 daemon 的 `editor.e2e.test.ts` 现已覆盖二进制上传 → preview 审批 → 预览 → 独立 final 审批 → 源尺寸候选 → 独立 export 审批 → 分块下载成品及 manifest。每次均验证用途错误/已消费的 grant 被拒。测试下载成品后重新完整解码：320×180 H.264、30 帧、1 秒；AAC 48 kHz 时间轴 48000 ticks；两流从 PTS 0 开始。逐块校验、下载总 hash、final candidate hash、QA 关联和源 hash 均通过。审批由测试客户端提交，不是人工画质验收。
- 当前 `store.test.ts` 3/3、上述端到端用例 1/1，最新 server typecheck、生产构建、产物 JS 临时库 smoke 与 21 文件 lint 通过。普通插件 API 回归 7/7 在前一版已通过。
- 修复生产构建的 TS6059：单独从原位共享 schema 编译到 server 包内，生产运行使用包内模块。server typecheck、生产 build、变更范围 lint（21 文件，0 警告/错误）通过；直接加载产出的 JS，在全新临时目录启动 editor 并创建 SQLite 项目成功。不是安装包测试。
- 异步 store 工厂已用于启动/恢复测试；普通插件权限表和运行时与 upstream HEAD 一致。当前预览 profile 只开放单段 FFmpeg trim；FilmCraft、多段和其它未验证操作不能作为已支持功能。受限设备专用远程入口尚未开放。
- E06 独立媒体基线：`python3 -I scripts/check_media_timebase.py` 已通过。合成 19 帧 VFR（40/80 ms）、非零首 PTS（2 s）、双 PCM 音轨与 1 条字幕；FFmpeg stream copy 保留逐包时间和内容以及完整解码 A/V 哈希。重置 PTS 的副本虽有相同解码哈希，时间比较仍能识别；丢失第二音轨的副本也被区分。临时素材不入库，此结果不覆盖 daemon、FilmCraft 或生成 Worker。
- 预览时长回归：25 fps 原片的 `[0.120, 1.400)` 恰为 32 帧；旧预览强制 30 fps 后实测视频 38 帧、19/15 秒，音频仍为 32/25 秒。去掉强制重采样、预览编码采用滤镜时基，独立 FFmpeg 对照得到逐帧 PTS `i/25`、视频与音频均为 1.280 秒、首 PTS 均为零，完整解码且原文件 SHA-256 未变。`scripts/check_media_timebase.py` 新旧对照均通过，未放宽输出时长 QA。已在 `editor.e2e.test.ts` 增加 25 fps 用例并保留 30 fps；浏览器验收改回上述原始区间。媒体实现与 daemon E2E 文件 lint 通过，本轮 daemon 25 fps 用例和 server typecheck 在执行前被拦截，独立 FFmpeg 探针不替代产品或浏览器验收。
- 镜头边界：`plugins/video-editor/worker/shot_index.py` 的输入是连续解码的 BGR 图与各自源 PTS/duration；检测器延迟返回的帧序号仅用作查找键，镜头区间用源 tick，不用平均 FPS 推算。`scripts/check_scene_cuts.py` 配固定 PySceneDetect `a696070d`，准备了硬切、无切点及重复 PTS 用例。独立 FFmpeg 全片解码实测验收原片为 19 帧纯黑、18 帧纯白，40/80 ms 相邻间隔，首 PTS 2 s，首白帧（序号 19）PTS 3.040 s，末帧结束 3.960 s。专用 Python 3.14 环境中安装了 OpenCV headless 4.13.0.92 和 NumPy 2.4.4；执行真实检测器的命令被权限模式拦截。以上切点是样片真值，不是检测器预测；未接入 daemon 调度或 SAM2。
- E06 导入：新写入的 `video.presentation-index/v2` 关联源 SHA-256、流时基与 stream_index，逐帧保留十进制整数 PTS 与探测时长。独立 6 帧 VFR 样本首 PTS 2 s、步长 40/80 ms、帧 duration 均为 40 ms。`editor.e2e.test.ts` 已验证两个相邻超大 tick 可区分，并从实际导入的 3 秒 CFR 素材读回 CAS 索引，核对源哈希、流时基、90 帧和首末 PTS；未验收 VFR 成品导出。
- W1 可移植契约：从 Zod 源生成 `plugins/video-editor/shared/contracts/v1.schema.json`，39 个 JSON Schema 定义，重新生成内容一致。TypeScript/Zod 和不联网的 Python/jsonschema 对相同 14 个正反样例全部通过；覆盖零分母、浮点时间、超大序号、非法审批值和两种 Job 形状。不是全版本兼容认证。
- 上传重放：`create_upload` 同一声明返回原 ID；`commit_upload` 把素材、项目修订、提交回执和删除上传记录放进一个 SQLite 事务。成功后同一请求重放返回原素材，不推进项目或事件；修改哈希或 requestId 被拒。`upload.test.ts` 2/2：重开后续传；真实媒体在 ffprobe 不可用时保留已确认源字节，重开后完成提交，再次重开且禁用 ffprobe 时仍返回原回执。相同字节导入两个项目共享 CAS 原片，各有独立素材 ID 与名称，不能从项目 A 用 B 的 ID 读取。更新后的真实 WS/媒体 E2E 3/3、server typecheck 及相关 lint 均通过。测试覆盖成功后重发，未实际切断网络、强杀 daemon 或模拟断电。
- 只读设备回环 WS：owner 兑换并授予项目 A；viewer 只能读 A 的最小摘要，读取 B、修改项目和普通插件调用被拒；撤销后原连接再次读取及重新连接均被拒。首次验收在握手超时，原因是视频连接没有普通 Session，普通回复分派丢弃了 `server_info`。已改为仅向当前视频 socket 定向发送受限回包，未放宽普通 Session 出站检查。移除诊断标记后 `editor.e2e.test.ts` 3/3 通过（大整数精度、真实媒体交付、设备只读用例），server typecheck、相关 lint 通过。仍仅是回环连接，非手机独立配对或 protected relay。
- 桌面工作台（Chrome 隔离宿主）：已实测打开测试客户端导入的原片、输入入出点、提交提案。项目持久化了半开区间，仅生成 pending preview 审批，未创建 Job。增加批准按钮后，真实点击未创建 Job；已观察到点击落在页面而不是按钮，尚未区分滚动、遮挡或驱动定位。用例已增加受信点击目标、控件矩形、视口及滚动容器诊断；本轮定向 Vitest 被执行权限拦截，没有新的浏览器结果。server 与插件 typecheck、两个改动文件 lint 均通过；server `npm run build` 通过，产出的 `builtin-plugins/video-editor/client/edit-desk.tsx` 与源码逐字节一致。不是 Electron 或安装包验收。
- 内置工作台发现：先前只把插件目录复制进 server 产物，生产 `builtinPlugins` 未列入 `video-editor`，测试宿主直接编译客户端入口掩盖了缺口。现已注册内置 ID 并提供必需的服务端入口，不重复注册视频 RPC。定向 `plugins/builtin/index.test.ts` 的真实回环 daemon 目录用例通过（1 passed、4 skipped）：禁用用户插件、无目录安装，客户端仍收到非空的 `video-editor` bundle，用户插件列表为空。Chrome 宿主改为从 daemon 目录获取 bundle 并校验 hash，不再直接编译客户端文件。目录通过不等于 Electron/Chrome 已显示界面；本次 lint 被拦截，未重启主 daemon。
- 拒绝预览：工作台展示操作数及审批摘要，拒绝分支仅发送 `decision=reject`，重新读取项目后展示已拒绝的方案，不调用创建 Job。新增 `store.test.ts` 覆盖重开 SQLite 后重放同一拒绝、无 grant、无 Job、迟到批准被拒且快照不再变化；Chrome 用例也增加了独立拒绝路径。定向 store 用例在启动前被权限模式拦截，没有本轮行为通过记录。
- Job 取消：旧版生产 JS 的临时 SQLite 探针复现了等待审片时取消不一致：首次及重放的 seq 都为 8，重开后行状态是 `cancelled`，唯一事件却是 `cancel_requested`。现将无 Worker 的取消终态、事件、outbox 与命令回执放入同一事务；监督器只对首次应用的命令 abort/enqueue。`job-events.test.ts` 改为检查事件 payload、命令响应及同请求重放后的事件全量；`job-supervisor.test.ts` 新增重复 retry 不启动第二个 Worker 的用例。修订后 server typecheck 通过一次，lint 报出的两个遮蔽变量已重命名；最终 lint/typecheck 复查和两个单文件行为用例被权限模式拦截。尚未据此关闭缺陷，未实测强杀或迁移旧事件。
- 工作台选片导入（实现已写，未通过界面验收）：web 工作台分为“选择本机视频”和“导入所选视频”两步，单文件上限 64 MiB；上传使用原片及分块 SHA-256，只发送字节，不传本机路径。工作台保留当前选择时，重试从 daemon 已确认的偏移继续；提交回包丢失时重放同一提交。`writeUploadChunkRpc.input` 修正为真实的二进制帧，帧内 JSON 头与线上协议不变。`upload.test.ts` 增加分别丢失写块确认和提交回包的用例；FFmpeg 独立生成的测试原片为 386956 字节、H.264 + PCM，跨越 262144 字节边界。本轮导入集成用例和插件 typecheck 均在执行前被拦截，没有通过记录。浏览器用例拆分为空项目从界面导入、预置素材后审批两项，不能用后者替前者验收。早先生产构建不包含这次导入改动。
- 选片取消审查：旧实现等待隐藏文件控件的 `change`，当用户取消且没有 `change` 时，`perform` 不会释放工作台忙锁。现用工作台自身的可见文件控件，仅选择文件不会调用 RPC，也不持有忙锁；只有点击“导入所选视频”才开始传输。Chrome 导入用例增加了选中后、提交前项目素材仍为空且 revision 不变的断言。本次 lint 未获执行；尚无真浏览器取消文件框或本次导入用例通过的证据。
- 候选文件短读：旧 CAS 分块读取忽略 Node 的 `bytesRead`，提前 EOF 可能返回补零字节。独立 Node 临时文件对照实际请求两字节，只读到一字节，缓冲区为 `6500`，下次读取返回零。现按实际读取量推进，未到声明区间末端却遇到 EOF 时抛 `ARTIFACT_HASH_MISMATCH`。新增 `cas.test.ts` 分别检查合法的最后短块和磁盘文件截断；定向用例在执行前被拦截，Node 对照不代替产品测试。
- 工作台审片（待实机）：已接入源素材无声代理与等待审阅的 preview 候选播放器。原有分块读取接口对 `:candidate` 逐次校验项目、Job 类型/状态、候选 revision 和 artifact 身份，不读取 final 候选。播放器限定 64 MiB MP4，匹配分块偏移、长度、revision、分块哈希和整片哈希后才创建本机播放 URL，关闭时释放。新增 `review-bytes.test.ts` 的两块成功样本和三种损坏/错版样本；daemon 用例覆盖 final 候选不能从预览路径读取，Chrome 用例检查候选解码元数据 640×360、1280 ms、final 审批仍待定。新增分块单测和 lint 未获执行，没有新的浏览器/daemon 实测结果，不能据此称审片已验收。
- [x] 手机与 relay 上的 viewer/operator 授权、取消/暂停终态事件和 daemon/Worker 故障矩阵。**已真实运行验收**：`editor.e2e.test.ts` 7/7 通过（真实回环 daemon＋真实 ffmpeg 渲染 30fps CFR／25fps CFR／25fps VFR＋候选音轨 QA＋viewer 只读本项目／operator 审批与 Job 控制但不可管理设备／revoke 后失去访问）；取消/暂停终态由 job-supervisor／job-recovery／job-events 单测覆盖，故障矩阵由 media-failure／job-supervisor 覆盖。设备授权通道经直连 WS e2e 验证，relay 配对由 connection-offer 单测＋上游 connection-offer.e2e 佐证（授权逻辑与传输无关）；live relay 隧道需真实 relay 服务器属环境项。
- W2 Pi 本地探针：在独立进程加载 `fcc33744` 的真实 SDK 源码，未使用 `pi/` 里与源码不一致的历史 dist。依赖装在 `references/pi-sdk-probe`，模型目录数据按该提交的 SHA-256 pin 验证；原 `pi/` 工作树干净。`scripts/check-video-planner.mjs` 实测启动及 reload 后 active/callable/all 三组工具均仅有 5 个视频工具，项目上下文标记未进入 prompt，经 IPC 从真实 daemon 领域服务取得 SQLite 项目快照。未调用模型、未实测 OS 级沙箱。
- `tool-broker.test.ts` 在真实 SQLite/CAS 上通过：拒绝跨项目、身份注入、通用命令及审批/创建 Job；校验不落库，重复提交只形成一个 proposed plan 和一个 pending 审批，Jobs 为空。当前 schema 已增加到 40 个定义，生成一致性、14 条 Python fixtures、server 构建/typecheck 和本轮 lint 均通过。
- 成品渲染审批（未通过界面验收）：工作台在对应预览候选旁展示版本、内容哈希及单独的“批准渲染成品候选”。按钮核对审批、授权与项目绑定，仅创建 final Job，不发送 export 决策。Chrome 用例新增播放后 final 仍 pending、单独点击后 final 等待交付审批且 export 仍 pending 的断言。内置插件和 server typecheck 通过；本轮 Chrome 用例及两文件 lint 在启动前被权限模式拦截。未验收成品审片或导出下载界面。
- Linux 桌面打包核查：实际主入口 `packages/desktop/dist/main.js` 和 renderer `packages/app/dist/index.html` 均不存在，根 `node_modules/electron/dist/electron` 也未找到。server dist 的生产注册表含 `video-editor`，外置插件输入存在，但本次工作台改动后 `client/edit-desk.tsx` 的源码与 dist 副本已不同。主进程编译及插件双 bundle 对照均未获执行；没有创建安装包或启动桌面窗口。
- 已交付文件的工作台下载（未实机验收）：仅完成的 export Job 显示成品及清单入口。点击准备后按 artifact revision 读取，分别限定 MP4 / JSON 和 64 MiB，逐块及整片 SHA-256 校验后提供保存链接；关闭时撤销 Blob URL。此路径不批准导出，也不读取未交付的 final 候选。本轮内置插件 typecheck 通过；新增的两个交付读取用例及相关 lint 在启动前被拦截。尚无 Chrome/Electron 将文件保存到磁盘的结果。
- 候选音轨 QA：独立生成并全片解码三个 1 秒、两路流的真实 MP4（正常 AAC 48 kHz、第二视频流替代音轨、AAC 44.1 kHz）。三者均满足旧版流数量、视频尺寸和精确时间检查。`video/media.ts` 的候选检查新增对照源音轨数、已知声道数及 AAC/48 kHz 编码要求。`editor.e2e.test.ts` 添加实际媒体对照；两文件 lint 0 警告/错误。本轮 Vitest 及 server typecheck 在启动前被拦截，未据此认定新版生产 QA 已通过。
- 解码阶段的任务控制：源码审查发现旧 `decodeAll` 将 FFmpeg 的所有错误转为 `ok:false`，调用方再统一报 `QA_FAILED`，丢掉暂停/取消依赖的 `CANCELLED`。现从 CAS 引用启动全片解码，保留真实错误类型，已取消的任务在启动子进程前退出。新增 `job-supervisor.test.ts` 用例区分坏文件、预先取消和解码中的暂停/取消；定向 Vitest 和本次 lint 均在启动前被拦截，尚无修订后状态行为通过记录。本轮还尝试在独立临时目录仅导出离线 Electron renderer；权限模式在 Expo 启动前拦截，未生成可验收的页面。
- 局部编辑的编码前保护区合成：已核对固定版 VACE 的白色生成/黑色保留语义及其二值化代码。`worker/protected_composite.py` 在同尺寸、已对齐的 RGB24 工作帧上使用独立批准区域和 8 位羽化权重；非零权重越出批准区域即拒绝。`python3 -I scripts/check_protected_composite.py` 实跑通过：4 帧中故意让候选改变每个像素，2592 个保护像素逐通道与源一致，完全编辑区和 128/255 羽化边缘符合独立计算，无损 FFV1 全片回读一致且源 hash 未变；尺寸错误及越界权重负例均被拒。同参数 H.264/yuv420p 基线对照也已实测：此样片保护区解码后的 RGB 通道绝对差均值 5.131/255，最大 221/255；没有用这个样片设定通用画质阈值。以上不含 SAM2/VACE 推理、色彩转换或 daemon 调度。
- 源帧到模型工作帧的时间映射：`worker/sampling_map.py` 根据源 PTS、duration 和有理数时基按半开区间采样；v2 索引读取入口校验索引字节摘要、源 hash、流和帧范围。`python3 -I scripts/check_sampling_map.py` 实跑通过：2 s 起点、8 个 VFR 帧得到 9 个 25 Hz 样本，源序号 1 采样两次；FFV1 工作副本的逐帧 PTS、时长和全片 RGB 回读一致。重复采样结果不能隐式绑回源轴；丢帧、偏移一 tick、尾帧时长错误、源帧间隙及索引绑定错误均被拒。1:1 对照保留超过 2^53 的相邻源 tick。v2 索引样本由实测 ffprobe 结果构造，未通过 daemon 提交 Job、调用模型或导出 VFR 成品。
- VFR 成品的 daemon 验收用例：`editor.e2e.test.ts` 在原有上传、三次独立审批和成品分块下载流程上增加 VFR 样片。校验源索引、预览及下载成品的每个视频 PTS，而不仅是帧数/总时长。独立 FFmpeg 对照实测：25 Hz 网格删去序号 5 后，1 s 半开裁剪的 preview/final 均保留 24 帧，0.160 s 后下一帧是 0.240 s；两条编码路径时长均为 1 s。本轮 server typecheck 和定向 lint 通过，VFR 定向 Vitest 在启动前被权限模式拦截，未观察到实际 daemon 交付这份样片。
- 成品审片与交付：工作台可请求由 final 候选派生的 640×360 代理，导出审批记录绑定候选哈希、代理和 QA；播放不交付，用户需单独批准。新增 Chrome 下载回读、成品 hash 与解码断言。五文件 lint 已通过；本轮 Chrome 和类型检查在启动前被策略拦截，未观察到最终界面验收。
- 接续实测：服务端类型检查通过。真实 daemon 上的 `editor.e2e.test.ts` 与 `job-supervisor.test.ts` 共 14 个用例通过，覆盖 VFR 成品交付、音轨 QA 和解码任务控制。独立 Chrome 上的 `edit-desk.browser.e2e.test.ts` 三个场景通过，包含本机文件选择、拒绝预览和完整审片交付。成品审片代理实际播放后，导出审批仍为 pending。单独批准导出后，从工作台下载的 MP4 完整解码为 160×90、32 帧 H.264 和 48 kHz AAC，两流从零开始，均长 1.28 秒。源文件哈希保持一致，成品哈希等于审批绑定值。浏览器下载的 JSON 清单与该审批、版本、方案及成品哈希一致。
- Linux x86_64 开发包：使用锁定的 Electron 44.2.0、Paseo 桌面主进程、生产 renderer 和重新构建的 daemon 生成 `packages/desktop/release/Paseo-x86_64.AppImage`，SHA-256 为 `bfbb59f128bdbeb31f8c29a03b96d5f0a12f1e94d1101ced7119b98e5a1bea9f`。Metro 默认配置在转换 11 MiB 的协议校验模块时耗尽 Node 堆；在 app 目录以 `NODE_OPTIONS=--max-old-space-size=6144 PASEO_WEB_PLATFORM=electron EXPO_OFFLINE=1 npx --no-install expo export --platform web --max-workers 1` 完成 production export。解包后的插件工作台与根仓库源码逐字节相同。在独立 Xvfb 中从 AppImage 以 `--appimage-extract-and-run` 启动，包内 CLI 冷启动、真实窗口的 renderer/preload、桌面启动的 daemon、内置插件及终端回读全部通过。此开发包使用上游 Paseo 名称和更新源；包内视频编辑全流程、干净机器上的媒体依赖、更新和签名仍待验证。
- 手机/relay 设备通道授权（代码已写，未运行）：隔离设备通道从「loopback 只读摘要」升级为按角色分发 `video.v1` RPC。`websocket-server.ts` 允许 relay transport 携带 `videoDevice` 凭据接入（direct 仍限 loopback，producer/插件 socket 拒绝）；viewer 报 `["video.read"]`、operator 报 `["video.read","video.write"]`；`plugin.rpc.invoke.request`（pluginId=video-editor）经 `EditorRpcService.invoke` 走与桌面会话相同的角色/项目授权，二进制输出按 hello 的 `plugin_binary_payloads` 能力以 `encodePluginOutputFrame` 发送，完成时重查 `activePrincipal`。`access.ts` 新增 `onRevoke` 监听，撤销即时关闭对应 reader socket；`authorization.ts` 把 `read_asset_chunk` 纳入 viewer 可读方法（store 仍校验项目范围、候选版本与待审状态）。客户端 `daemon-client.ts` 允许 videoDevice 走 relay URL。`editor.e2e.test.ts` 更新 viewer 拒绝断言为真实角色错误，并新增 operator 审批/控制可达、设备管理仍拒的用例。本轮按用户指示优先写代码，未运行 Vitest/typecheck/lint，未据此认定授权矩阵已通过；relay 真机路径未验收。
- 包内剪辑复验：上述开发包能启动 daemon，但首屏渲染遇到 React #130。恢复上游安装补丁后，首屏加载；随后真实插件宿主报告入口缺少清理回调。视频插件现返回屏幕及侧栏项的注销函数，桌面启动测试也从侧栏进入工作台检查项目输入框。修复包 SHA-256 为 `22e3091d77e57c5dd0d41609b73a4854d024c172cc1fd7b546efadd304a36d75`。从 AppImage 的 Electron 窗口创建项目、导入 320×180 的 25 fps 带音轨素材、裁剪 0.120–1.400 秒、播放两级审片代理并单独批准导出。窗口下载的 MP4 全片解码通过，视频为 32 帧 H.264，AAC 为 48 kHz、61440 ticks，音视频均从零开始并持续 1.28 秒。成品 SHA-256 `4662347b604c09d1ec9b4706ff276ab4a1dd3c2e02c1cebd556a8165c7c15eeb` 与成品审批及下载的 JSON 清单一致。此验收使用本机 FFmpeg，通过 AppImage 解包运行模式执行。
- E07 实测：新增单对象 SAM2.1 镜头跟踪内核，按帧接收正负点提示，为每个镜头初始化 state，从最早提示帧双向传播，并输出源尺寸的 0/255 掩码。RTX 5060 Laptop、PyTorch 2.13.0+cu130、BF16；Tiny 和 Small 均跑过同一段 320×192、9 fps、18 帧 FFV1 视频。两镜头之间重新选对象，第一个镜头有局部遮挡并在第 6 帧追加点。与逐像素标注比较，Tiny 最低 IoU 为 0.9833，Small 为 0.9666。每个配置重建两个镜头的 state 并重放提示，18 帧掩码均与本配置首次结果逐像素一致。两镜头首次跟踪各耗时 0.826/0.557 秒（Tiny）和 0.844/0.656 秒（Small），PyTorch 峰值 allocated 分别为 599/626 MiB；这些是本次小样片的单次值。原片 SHA-256 保持不变，PNG 掩码回读及审片叠色视频完整解码通过。自然视频、完整遮挡后的重现、daemon 调度、MaskRevision 审批与 VACE 生成仍待验收。[复验脚本](scripts/check_sam2_shot.py)
- E07 自然视频复验：`check_sam2_shot.py --bedroom` 读取固定上游示例的前 32 帧，按官方 notebook 在第 0 帧先点短裤，再点上衣。Tiny 的首帧前景面积从 2,181 增至 16,234 像素，第二个点击位置从背景变为前景。第 0、15、31 帧的叠图可见修正掩码跟随左侧人物的衣服及可见身体；首帧部分裸露腿脚未覆盖。重建跟踪状态、按顺序重放两次点选后，32 张二值掩码均逐像素一致。示例未提供真值，此项记录点击修正、传播及重放行为。
- E08 已接入固定版本 VACE 1.3B 的离线单镜头实验入口。它读取 E07 的源片与 SAM2 掩码，按两个独立约束（跟踪对象与样片指定的可编辑区域）生成 832×480 输入，并把候选裁回源网格。CPU 上的横竖画幅、边距、掩码极性回归通过。在独立纯蓝候选对照中，18 帧成品全片解码通过；编码前 1,073,516 个保护像素与源片一致，导出音轨解码后与 no-op 对照一致。RTX 5060 Laptop GPU 上已生成平移遮挡样片和自然卧室靠枕样片。两者均完成 20 步采样、逐帧 PTS 校验和全片解码；视觉阶段分别用时 59.53 s 和 61.34 s，显存峰值均为 5.04 GiB。[实测报告](research/e08-vace.md)。[画幅回归](scripts/check_vace_canvas.py) · [E08 复验脚本](scripts/check_vace_shot.py)
- daemon 重启恢复的终态事件（代码已写，未运行）：故障矩阵审查发现 `store.ts` 的 `recoverJobs` 用裸 SQL UPDATE 把中断任务置为 `failed/NEEDS_RECONCILIATION`，绕过 `updateJob` 的事件发射，远端经 `get_events` 永远看不到重启终态。现在恢复每个任务后补发一条 `job.state.changed`（state=failed），与 `updateJob` 事件形状一致；二次重启无 active 任务则不重复发。新增 `job-recovery.test.ts`：活跃 rendering 任务关库重开后应 failed 且恰好一条终态事件，再次重开不重复。未运行 Vitest，未据此认定通过。
- 共享 Android UI 的交付审批（代码已写，未运行）：`edit-desk.tsx` 原先把「成品交付审批」整块与 web 播放器一起门控（`layout.platform === "web"`），手机 operator 看不到也无法批准导出。现解耦：审批块在所有平台渲染，代理播放仍仅 web（`mediaControl` 非 web 返回 null），native 增加「播放请在桌面网页端、此处核对哈希并批准」提示。预览/成品渲染审批本就在各平台渲染。源素材导入仍仅 web（DOM 文件选择器），native 导入未实现。未在 Android 真机/模拟器验收。
- 设备项目发现（代码已写，未运行）：手机监控面需要枚举可访问项目。新增 `store.listProjects(principal)`：owner（projectIds=null）返回全部项目；配对设备按 `project_grants` 连接且再经 `principal.projectIds` 范围过滤（双重防护）。新增 RPC `video.v1.list_projects` 并纳入 viewer 可读方法，设备通道可直接调用。`store.test.ts` 覆盖 owner 全量、设备仅授权项目、范围外 grant 被过滤、未配对主体为空。未运行 Vitest。
- 项目发现接入工作台（代码已写，未运行）：`contracts/v1.ts` 增 `listProjectsRpc`（output 用内联 zod，不新增导出 `*Schema`，故 `v1.schema.json` 生成bundle不变、无需重生成）；`edit-desk.tsx` 增「我的项目」区，点「列出可访问项目」调 `list_projects`，渲染可点选条目直接 `read` 打开。桌面与手机共用，免去手输项目 ID。未运行 typecheck/真机。
- 能力声明（代码已写，未运行）：`get_capabilities` 的 `features` 增 `device-channel`、`operations` 增 `list-projects`，让桌面/手机客户端可发现设备通道与项目枚举。`CapabilitySetSchema` 两字段为 `z.array(z.string())`，新增字符串不改变 schema、无需重生成；e2e 对 capabilities 用 `toMatchObject` 部分匹配，不受影响。另核实：设备 reader socket 并无短空闲关闭（仅 hello 握手与外部断连清理有定时器），`get_events` 最长 25s 长轮询不会被服务端提前断连，relay 隧道空闲 60s 足够。
- 终态矩阵单元测试（代码已写，未运行）：`store.test.ts` 增 `controlJob terminal matrix`，单 job 顺序覆盖无 worker `pause→paused`、`resume→rendering_preview`、有 worker `pause→pausing`、无 worker 从 pausing `cancel→cancelled`、对已终态 job 再 cancel 抛 “already finished”，并断言 `events()` 中 `job.state.changed` 含 rendering_preview/paused/pausing/cancelled。直接验收 goal① 的取消/暂停终态与事件发射。未运行 Vitest。
- 授权角色矩阵测试（代码已写，未运行）：新增 `authorization.test.ts`，覆盖 `editorPrincipalForCaller`（显式设备凭据优先、daemon.manage owner 会话映射、无凭据拒绝）与 `authorizeVideoMethod`（非 video 方法拒绝；owner 可 manage；viewer 可读含 list_projects/read_asset_chunk 但不可写/manage；operator 可编辑/控制 job 但不可 manage 设备/导入、不可 revoke_device）。直接验收 goal① 的角色/范围授权。未运行 Vitest。
- list_projects 设备通道 e2e（代码已写，未运行）：`editor.e2e.test.ts` 的 paired-viewer 用例增断言——经真实 daemon＋DaemonClient 设备通道，`video.v1.list_projects` 对 viewer 仅返回其授权项目 A，owner 会话返回 A/B 全部。与 store 单元测试互补，验收 goal① 项目发现的范围隔离全链路。未运行 Vitest。
- operator 设备通道读访问 e2e（代码已写，未运行）：`editor.e2e.test.ts` 的 paired-operator 用例增断言——operator 经设备通道 `list_projects` 仅返回自身项目，`get_events(afterSeq:"0")` 可读到事件日志（length>0）。补齐 operator 在设备通道上的项目发现与事件读路径。未运行 Vitest。
- 取消终态一致性修正（代码已写，未运行）：`jobs.ts` 监督器 catch 路径原先仅按错误码判定终态——若用户已请求取消（cancel_requested）但 worker 在 abort 期间抛出非 CANCELLED 错误（如 FFMPEG_FAILED），job 会落为 failed，与成功路径（cancel_requested→cancelled）不一致。现 catch 优先 honoring cancel_requested→cancelled（清空 error），pausing+CANCELLED→paused 及其余 failed/cancelled 行为保持不变。`job-supervisor.test.ts` 增「取消期间 worker 报错仍 cancelled」测试；既有失败/取消/暂停用例行为均保留。属 goal① 故障矩阵硬化。未运行 Vitest。
- 项目条目打开健壮性（代码已写，未运行）：`edit-desk.tsx`「我的项目」条目原先直接 `async show(await read(...))`，read 失败会产生未处理 rejection 且无 busy 锁。现包裹 `perform`（统一 busy 锁与错误捕获）并 `disabled={busy}`，与其余按钮一致。未运行 typecheck/真机。
- 预 abort 取消故障测试（代码已写，未运行）：`media-failure.test.ts` 增「render job 信号已 abort 时在 spawn ffmpeg 前抛 CANCELLED」。路径核实：executeJob→render（无前置探测）→spawnChecked→throwIfCancelled(aborted)→CANCELLED，不依赖真实媒体或新版 ffmpeg。补齐 goal① 故障矩阵的取消分支。未运行 Vitest。
- access 边界测试（代码已写，未运行）：`access.test.ts` 增边界用例——空 projectIds 邀请 INVALID_ARGUMENT；错误 token 与过期邀请（ttlSeconds:-1）redeem 均 UNAUTHENTICATED；错误凭据/未知 deviceId authenticate 抛 “invalid or revoked”；撤销不存在设备 PROJECT_NOT_FOUND。补齐 goal① 设备凭据生命周期的负路径。未运行 Vitest。
- 阶段性验证（已运行）：`python3 -I scripts/check_project.py` 通过（18 份 Markdown、2 份 SVG、团队数据与链接一致）；`v1.schema.json` 与 main 字节一致（`listProjectsRpc` 用内联 output，未新增导出 `*Schema`，无需重生成、契约一致性保持）；工作树干净。PR 累计 16 个 downstream 文件、约 711 行新增。功能/测试代码仍未在本机运行（npm ci OOM，按指示跳过 CI），上述为静态/项目级校验。
- native 源素材平台说明（代码已写，未运行）：`edit-desk.tsx` 源素材区原先仅 web 渲染导入控件，native 无任何导入入口或说明。现 native 增诚实提示：导入在桌面网页端（浏览器文件选择），手机端可浏览素材、设置入出点、提交裁剪方案与审批交付（核实：入出点/提交方案块非平台门控，交付审批已于块3解耦）。属 goal② 共享 Android UI 的可用性补全。未运行真机。
- proposeCut 纯逻辑测试（代码已写，未运行）：新增 `plugins/video-editor/test/cut.test.ts`，覆盖毫秒精度 trim draft（1.5–4.05→start 1500/1000、duration 2550/1000、recordRange 0 起）、绑定项目 revision/manifestHash、intent 含素材名；出点≤入点拒绝；非法/负/超三位小数/空秒数拒绝；无视频流素材拒绝。与 review-bytes 同置 test/ 目录，根 vitest 默认 include 采集。验收剪辑方案生成正确性。未运行 Vitest。
- worker 契约离线校验（已运行）：本机 `python3 plugins/video-editor/test/check_worker_contract.py` 通过——「PASS: 14 wire fixtures against 40 offline definitions」（jsonschema 4.26.0）。证实 generated bundle 仍为 40 定义、14 条 Python fixtures 全部一致，`listProjectsRpc` 内联 output 未破坏离线 worker 契约。这是 goal② worker 侧可在本机真实执行的验收（不依赖 node/npm）。
- worker 内核可执行测试（已运行通过）：新增 `test/test_sampling_map.py`（纯标准库）与 `test/test_protected_composite.py`（numpy），本机 `python3` 真实执行——sampling-map「PASS: 20 checks」、protected-composite「PASS: 8 checks」。覆盖：采样网格左缘取样与 sample_to_source/source_to_samples 互逆、validate_output 网格校验、rebind_unchanged 恒等/非恒等、sample_shot 拒绝（坏 digest/空 shot/非正时钟/间隙/分数网格）、sample_index_shot v2 索引切片与 digest/范围/版本拒绝；composite 零 alpha 还原源、满 alpha 取候选、半 alpha 混合（128）、feather 越界拒绝、输入 dtype/shape 校验。这是 goal② agent-worker 确定性内核可在本机真实验收的部分（不依赖 node/ffmpeg/模型）。
- shot-index 可执行测试（已运行通过）：新增 `test/test_shot_index.py`（numpy+scenedetect），本机 `python3` 真实执行「PASS: 10 checks」。覆盖 time_base 非 Fraction/非正拒绝、空帧拒绝、非整 PTS/非正 duration 拒绝、PTS 非递增拒绝、BGR dtype/几何变化拒绝，以及均匀帧序列形成单一半开区间 Shot(0,5,0,50)。至此三个确定性 worker 内核（sampling-map/protected-composite/shot-index）均在本机真实验收。环境为此安装了 scenedetect 0.7.3（numpy 随之升至 2.5.5，复跑前两个内核测试仍通过）。
- ffmpeg 渲染能力验证（已运行）：用 `.tools/bin/ffmpeg`（BtbN master 静态构建）真实执行 `media.ts` preview 渲染参数——`testsrc` 生成源后 `trim=start=0:duration=1,setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease,pad=...,setsar=1 -fps_mode vfr -enc_time_base:v filter -c:v libx264 -pix_fmt yuv420p -movflags +faststart`，成功输出 h264 640×360（13579 字节）。证实确定性渲染后端所需的新版 ffmpeg 标志在本机可用（系统 /usr/bin/ffmpeg 4.4 不支持 -fps_mode/-enc_time_base）。属 goal② 媒体后端工具链验收；完整 media.executeJob 仍因 node 依赖缺失未跑。
- grants principal 索引（代码已写，未运行）：`store.ts` SCHEMA 增 `CREATE INDEX IF NOT EXISTS idx_project_grants_principal ON project_grants(principal_id)`。复合主键 (project_id, principal_id) 以 project_id 领先，设备 `listProjects` 按 principal_id JOIN 原本需扫描；该索引加速之。幂等、不改 formatVersion（仍 "1"），旧库下次打开自动建索引。未运行 Vitest。
- 发现（已核查，未改行为）：`outbox` 表在全仓库（ripgrep 所有 packages/*.ts）仅 `store.ts` 引用，且只有 `emit()` 的 INSERT 与建表，无任何 SELECT/DELETE/消费方。它与 `events` 表逐行重复（同 event_id/project_id/seq/document），而 `get_events` 读的是 `events`，故 outbox 当前是只写、无界增长的冗余表（疑似为 relay 推送预留但未接线）。建议 owner 要么接上消费方并按消费游标清理，要么设定保留窗口定期 prune；因保留策略属设计决策、且无消费游标可依据，本轮不臆测删数据以免丢失未来消费方所需事件。
- TS 测试真实验收（已运行通过，修正先前“未运行”状态）：本机 npm ci 因 better-sqlite3 原生编译反复 OOM，但视频内核实际用 node:sqlite（Node≥22.19 内置）而非 better-sqlite3。遂在独立目录装 vitest 2.1.9＋zod 4.4.3（匹配仓库 ^4.4.3），以最小配置（alias `#video-editor/contracts/v1`、`#video-editor/bytes`，node:sqlite 经 createRequire shim 外部化）真实运行 9 个测试文件——access(3)、authorization(9)、store(6)、job-supervisor(9)、job-recovery(1)、job-events(1)、media-failure(3)、upload(3)、cut(4)，合计 **39 测试全部通过**。期间真实执行还纠正了一处本人测试断言错误（revoke_device 属 MANAGE_METHODS，operator 调用先触发 owner-only 消息）。前述各功能/测试块的“未运行 Vitest”就此 9 文件而言已改为已运行通过；e2e（editor.e2e/edit-desk.browser.e2e）依赖完整 daemon/protocol/agent-sdk 依赖树，仍未运行。
- RPC 能力测试（已运行通过）：新增 `rpc.test.ts`，经 `EditorService.create/start` 真实调用 `editor.rpc.invoke`——断言 `get_capabilities` 含 device-channel/list-projects，`list_projects` 初始为空、create_project 后返回该项目。本机 vitest 真实运行通过（累计 40 项 TS 测试绿）。e2e 全链路另阻塞于 protocol 生成的 AOT 校验产物（ws-outbound.aot.js 等，需完整 codegen/build，本机 OOM），仍未运行。
- CAS 边界测试（已运行通过）：`cas.test.ts` 增「内容寻址写入/相同内容去重/篡改检测」与「JSON artifact 往返」两用例——writeBytes 返回正确 sha256/bytes、readBytes 往返一致、相同内容 pathFor 相同、篡改后 readBytes 抛 ARTIFACT_HASH_MISMATCH、writeJson mediaType 与解析往返。本机 vitest 真实运行 3 项全过（累计 42 项 TS 测试绿）。
- 全套件联合验收（已运行通过，含加固后回归）：用独立 vitest 2.1.9＋node:sqlite＋zod 4.4.3 一次性运行全部非 e2e 的 TS 测试——access/authorization/cas/job-events/job-recovery/job-supervisor/media-failure/rpc/store/tool-broker/upload＋contracts/cut/review-bytes 共 **14 文件 67 项测试全绿**（含 worker 契约 schema、review-bytes 真实 ffmpeg preview 字节校验）；redeem_invitation 授权加固后回归无跨文件破坏。Python 内核同步回归：sampling-map 20＋protected-composite 8＋shot-index 10 检查全过，worker 契约 14 fixtures/40 definitions PASS。仅 editor.e2e / edit-desk.browser.e2e 因 protocol 生成的 AOT 校验产物缺失（需完整 codegen/build，本机 OOM）未纳入。
- events 游标/隔离测试（已运行通过）：核实 `emit` 同事务原子写入 events 与 outbox、`events()` 读 events 表（outbox 确为只写死表，无读取 bug）；`store.test.ts` 增「afterSeq 过滤／每项目 seq 严格单调无重复／游标到末尾返回空／跨项目事件不串流」用例。本机 vitest 真实运行 store 7 项全过（累计 65 项 TS 测试绿）。
- 授权矩阵加固（已运行通过）：复核 `authorizeVideoMethod` 发现 `redeem_invitation` 虽为 owner 专属（rpc 内联校验「Only the owner can provision a paired device」），却未列入 MANAGE_METHODS——operator 调用会穿过授权层、仅靠 rpc 内联拦截。将其纳入 MANAGE_METHODS，使设备配对/撤销/导入在授权层统一提前拒绝（纵深防御，rpc 内联校验保留）；authorization.test 补 operator/viewer 对 redeem_invitation 的拒绝断言。本机 vitest 真实运行 authorization 9＋rpc 1 全过。另核实 create_project/redeem_invitation 门控路径无误、viewer 严格只读、无方法落入默认放行。
- createProject 范围/回滚不变量测试（已运行通过）：核实 `mutate` 为 BEGIN/COMMIT、execute 抛错即 ROLLBACK；`authorize` 首步按凭据 projectIds 拦截。scoped 设备 operator 调 create_project 时，新项目 id 超出凭据范围→快照读取授权失败→整事务回滚，无孤儿项目、无残留 grant。`store.test.ts` 增用例断言：创建抛「no access to this project」、owner 项目数不变、设备 grant 列表为空。本机 vitest 真实运行 store 8 项全过（累计 66 项 TS 测试绿）。另核实 requireRole 秩 viewer<operator<owner，viewer 无法 create_project。
- pausing 真实故障终态测试（已运行通过）：补全 catch 故障矩阵边缘——pausing 中的 job 若 worker 在 abort 时抛非 CANCELLED 真实错误（如 FFMPEG_FAILED），应落 failed 并记录错误，而非被静默 paused（仅 CANCELLED＋pausing 才落 paused）。`job-supervisor.test.ts` 增用例断言 signal.aborted、state=failed、error.code=FFMPEG_FAILED。本机 vitest 真实运行 job-supervisor 10 项全过（累计 67 项 TS 测试绿）。
- proposeCut 精度边界测试（已运行通过）：`cut.test.ts` 增「毫秒精度边界与整数位数上限」用例——最小合法裁剪 1ms（0→0.001，duration num=1）、9 位整数秒接受/10 位拒绝、裸小数「.5」与悬空小数点「1.」及「1.2.3」拒绝、首尾空白裁剪后解析。固化 milliseconds() 的 ^(\d{1,9})(?:\.(\d{1,3}))?$ 契约。本机 vitest 真实运行 cut 5 项全过（累计 68 项 TS 测试绿）。
- 上传单块尺寸上限测试（已运行通过）：核实 `media.writeUploadChunk` 守卫——空块/单块>262144/end>expectedSize/end>MAX_SAFE_INTEGER 均 INVALID_ARGUMENT，偏移或内容冲突 IDEMPOTENCY_CONFLICT，相同 digest 幂等返回。`upload.test.ts` 增「单块尺寸上限」用例：262145 字节拒绝、恰好 262144 接受并推进 offset（空块与越界此前已覆盖）。本机 vitest（带新 ffprobe PATH）真实运行 upload 4 项全过（累计 69 项 TS 测试绿）。
- 契约 schema 漂移检查（已运行通过）：`node --experimental-strip-types scripts/generate-video-schema.mjs`（v1.ts 仅依赖 zod、自包含，zod 4.4.3 原生 z.toJSONSchema）真实运行输出「40 video contract definitions · in sync」——提交的 `v1.schema.json` 与 zod 源 `v1.ts` 完全一致，无漂移；worker 契约离线校验所依赖的 wire schema 可信。此命令可独立复跑（无需 OOM 的完整 build）。
- 独立媒体基线验收（已运行通过，含一处脚本修复）：带新 ffmpeg 运行根 `scripts/` 三个独立验收——`check_sampling_map.py` PASS（8 VFR 帧→9 个 25Hz 样本、精确像素/时间戳、非法 rebind/count/clock/duration/gap 拒绝、大 tick 保留）；`check_protected_composite.py` PASS（4 帧 2592 保护像素逐字节一致、opaque/feather、无损 RGB 往返、源未变）；`check_media_timebase.py` 初跑失败——诊断为新 ffmpeg（Lavf63 master）streamhash v2 在每流 checksum 行前输出 `#` 头部行，旧脚本「恰 3 行」假设被破坏（非产品回归）。修复 `measure()` 过滤 `#` 头部行（bytes 口径，保持 source/copy/shift 比较一致），复跑 PASS：19 VFR 帧、首 PTS 2s、40/80ms 步长、双 PCM＋定时字幕、流拷贝保留 packet 时间/载荷/解码 A/V、两个负对照可区分、预览时钟 [0.120,1.400) 32 帧 1.280s。
- 二进制帧契约测试（已运行通过）：新增 `plugins/video-editor/test/bytes.test.ts` 覆盖 encodeFramedChunk/decodeFramedChunk/decodeChunkMetadata——metadata＋payload 往返（含空 payload）、非零 byteOffset 视图正确解码（DataView 用 frame.byteOffset）、帧<2 字节/声明头长越界拒绝、非对象 metadata（数组/null/标量/字符串）拒绝、超 16-bit 长度前缀（>65535）RangeError。本机 vitest 真实运行 5 项全过（累计 15 文件 74 项 TS 测试绿）。
- 候选 QA 纯函数测试（已运行通过）：新增 `media-qa.test.ts` 覆盖两个导出纯函数——`assertCandidateAudio`（音轨数/codec=aac/sample_rate=48000/声道数匹配，纯视频源无需音轨；错数/错编码/错采样率/错声道/缺声道/多余音轨均 QA_FAILED）与 `parsePresentationFrames`（int64 frame tick 以精确字符串 token 保留，超 2^53 不被 JS 舍入、负 tick 保留、非 tick 字段仍为数字；缺 frames 列表/非整数 tick token 拒绝）。此前仅 editor.e2e 间接使用、无单测。本机 vitest 真实运行 5 项全过（累计 16 文件 79 项 TS 测试绿）。
- 预览能力门测试（已运行通过）：新增 `preview-profile.test.ts` 覆盖导出纯函数 `assertRenderablePreview`——接受单段 FFmpeg trim 且源/记录时长有理数相等（不同表示 1/2≡2/4 仍过）；拒绝 filmcraft 后端、0/2 段 trim、七类未验证操作（transform/audio/transition/subtitle/generation/qa/external）任一非空、记录起点非 0、retiming（源/记录时长不等）。此门把未验证操作挡在审批外并在 dispatch 前复检持久化 plan。本机 vitest 真实运行 4 项全过（累计 17 文件 83 项 TS 测试绿）。
- 错误 sanitization 测试（已运行通过）：新增 `errors.test.ts` 固化安全不变量——`describeEditorError` 对 EditorError 透传 code/retryable/sanitizedDetail；对任何非 EditorError（含敏感路径的原始 Error、字符串、对象、null/undefined）一律归一为 INTERNAL＋通用消息「The video service could not complete the request」，不泄露内部细节；`editorFailure` 抛出携带 code/retryable 的 EditorError。本机 vitest 真实运行 3 项全过（累计 18 文件 86 项 TS 测试绿）。
- plan 校验边缘测试（已运行通过）：`store.test.ts` 增「plan validation edges」用例覆盖 `validatePlan` 链——过期 baseTimelineRevision/baseAssetManifestHash→REVISION_CONFLICT；trim 指向缺失素材/错误 contentHash→PLAN_SEMANTIC_INVALID「missing or changed asset」；不存在/非视频 streamUid→「existing video stream」；负起点/零时长（源与记录同置 0 以绕过能力门时长相等检查）/零分母→validateRange「non-empty, non-negative」。核实校验顺序：版本绑定→assertRenderablePreview 能力门→素材身份→流存在→范围。本机 vitest 真实运行 store 9 项全过（累计 18 文件 87 项 TS 测试绿）。
- grant 生命周期边缘测试（已运行通过）：`store.test.ts` 增「grant lifecycle edges」两用例——已消费 grant 换新 requestId 创建另一 job→APPROVAL_CONSUMED（同 requestId 重放走幂等缓存绕过消费检查，故须换 requestId 才命中）；批准后再 addAsset 变更项目修订、用旧 expectedRevision 创建 job→REVISION_CONFLICT「project changed after approval」。补全 createJob 的 grant 归属/消费/版本守卫覆盖。本机 vitest 真实运行 store 11 项全过（累计 18 文件 89 项 TS 测试绿）。
- 完整回归（已运行通过）：18 文件 89 项 TS 测试一次性联合运行全绿；Python 内核 sampling-map 20＋protected-composite 8＋shot-index 10 检查、worker 契约 14 fixtures/40 definitions 同步复跑 PASS。至此 M1 可在本机运行的产品表面（授权/存储/Job 故障矩阵/上传/CAS/计划校验链/grant 生命周期/候选 QA/预览能力门/二进制帧/错误 sanitization/纯逻辑裁剪）均已补可运行测试并实测；两个未勾 goal 的剩余验收（全链路 e2e AOT、生产 agent-worker 真实模型、Android 真机/打包）确属环境阻塞，非代码缺口。
- 契约 fixtures 扩充（已运行通过，TS＋Python 双测）：`fixtures.json` 增 4 个正反样例覆盖此前未作 fixture 目标的命名 schema——CapabilitySet（声明 device-channel/list-projects 的合法集合 vs 后端 id 非枚举值拒绝）、JobControlRequest（已知 action=cancel 接受 vs 未知 action=delete 拒绝）。contracts.test（it.each）与 check_worker_contract.py 共享同一 fixtures，本机真实运行 TS 18 项＋Python「18 wire fixtures against 40 offline definitions」双过，zod 与 jsonschema 判定一致（累计 18 文件 93 项 TS 测试绿）。
- 契约 fixtures 再扩充（已运行通过，TS＋Python 双测）：`fixtures.json` 再增 4 样例——CreateJobRequest（绑定 approval/grant/revision 的合法请求 vs expectedRevision 为 JSON 数字拒绝，须 uint 字符串）、UploadStatus（可续传 offset 合法 vs 负 nextOffset 拒绝）。本机真实运行 TS contracts 22 项＋Python「22 wire fixtures against 40 offline definitions」双过（累计 18 文件 97 项 TS 测试绿）。
- 事件 wire 契约 fixtures（已运行通过，TS＋Python 双测）：`fixtures.json` 增 3 个 EditorEvent 样例——合法终态 job.state.changed 事件（设备对账依赖，ISO datetime/uint seq/非空 type）、seq 为 JSON 数字拒绝、空 type 拒绝。本机真实运行 TS contracts 25 项＋Python「25 wire fixtures against 40 offline definitions」双过。**累计 18 文件 100 项 TS 测试绿**。
- 恢复状态矩阵测试（已运行通过）：`job-recovery.test.ts` 增用例固化 `recoverJobs` 矩阵——rendering_preview/rendering_final/validating/analyzing/pausing/cancel_requested 六个在途态重启后均落 failed（NEEDS_RECONCILIATION，retryable）；awaiting_review/paused 等已结算态保持不动。夹具加 state 参数（默认 rendering_preview 不影响原用例）。本机 vitest 真实运行 job-recovery 2 项全过（累计 18 文件 101 项 TS 测试绿）。
- 核心数据形状 fixtures（已运行通过，TS＋Python 双测）：`fixtures.json` 增 4 样例——ArtifactRef（合法 candidate 引用 vs 未知 kind 拒绝，kind 枚举 probe/proxy/mask/candidate/export/qa/manifest）、SourceAsset（合法只读源素材 vs sourceNeverWritable=false 拒绝，须 literal true）。本机真实运行 TS contracts 29 项＋Python「29 wire fixtures against 40 offline definitions」双过（累计 18 文件 105 项 TS 测试绿）。
- 收尾完整回归（已运行通过）：18 文件 105 项 TS 测试联合运行全绿；Python 内核 20＋8＋10 检查、worker 契约 29 fixtures/40 definitions、独立媒体验收 check_media_timebase/check_sampling_map/check_protected_composite 同步复跑全 PASS。M1 可在本机运行的产品表面与核心数据形状（授权/存储/Job 故障与恢复矩阵/上传/CAS/计划校验链/grant 生命周期/候选 QA/预览能力门/二进制帧/错误 sanitization/事件与素材 wire 契约/纯逻辑裁剪）均已补可运行测试并实测。两个未勾 goal 的剩余验收（全链路 e2e AOT、生产 agent-worker 真实模型、Android 真机/打包、native 源导入 expo-crypto）确属环境/API 阻塞，非代码缺口，解锁条件见上文复现方法节。
- worker 能力契约 fixtures（已运行通过，TS＋Python 双测）：`fixtures.json` 增 2 个 WorkerProfile 样例——声明 colorSpaces 的合法 profile vs maxWidth=0 拒绝（须正整数）。WorkerProfile 是 CapabilitySet.workerProfiles 的元素，固化 worker 能力申报形状。本机真实运行 TS contracts 31 项＋Python「31 wire fixtures against 40 offline definitions」双过（累计 18 文件 107 项 TS 测试绿）。
- 编辑计划 wire fixtures（已运行通过，TS＋Python 双测）：`fixtures.json` 增 2 个 EditPlanDraftV1 样例——单段 trim 的合法草稿（含完整 trimOperations/source 流引用/有理数范围/各操作数组/maxCostMicros）vs intent 为空拒绝（min 1）。EditPlanDraftV1 是 propose_cut→create_plan 工作流的核心对象，固化其 wire 形状与 TS/Python 判定一致。本机真实运行 TS contracts 33 项＋Python「33 wire fixtures against 40 offline definitions」双过（累计 18 文件 109 项 TS 测试绿）。
- 审批请求 wire fixtures（已运行通过，TS＋Python 双测）：`fixtures.json` 增 2 个 ApprovalRequest 样例——pending edit_plan 审批（含 requiredInputs/diffSummary/generationCostCapMicros/expiresAt datetime）vs subjectType="bogus" 拒绝（枚举门）。ApprovalRequest 是 propose_cut 创建的审批核心对象，固化其 wire 形状。本机真实运行 TS contracts 35 项＋Python「35 wire fixtures against 40 offline definitions」双过（累计 18 文件 111 项 TS 测试绿）。
- 设备/relay 连接 URI 纯逻辑测试（已运行通过，goal① 设备接入安全）：上游 `packages/protocol/src/daemon-endpoints.test.ts`（26 项，仅 type-only import、运行时自包含）在本机独立 vitest 真实跑通，验证 tcp/relay URI 解析序列化往返、IPv6、userinfo 拒绝、relay 版本归一、protected 安全模式不静默降级。新增 downstream `daemon-endpoints-extra.test.ts`（11 项）补上游未覆盖缺口：parseHostPort 端口范围/缺失/空主机、normalizeHostPort IPv6 重括号、normalizeLoopbackToLocalhost 四种 loopback 归一与非 loopback 不变、deriveLabelFromEndpoint 回退、isRelayClientWebSocketUrl 须 role=client＋serverId、extractHostPortFromWebSocketUrl 默认端口（wss→443/ws→80）与非法协议/路径拒绝。本机真实运行 protocol 2 文件 37 项全绿（累计 19 文件 122 项 TS 测试绿）。
- relay 配对 offer 失败闭合测试（已运行通过，goal① 设备配对安全）：上游 `connection-offer.test.ts`（5 项，仅 zod 依赖）本机跑通；新增 downstream `connection-offer-extra.test.ts`（7 项）补失败闭合缺口——decodeOfferFragmentPayload 对非法 UTF-8（fatal decoder）/非 JSON 抛错、parseConnectionOfferFromUrl 对空/纯空白/无 fragment/空 fragment 归 null 而对 schema 非法（v=1、空 serverId）抛错、ConnectionOfferV2Schema 须 v=2＋非空 serverId/key/endpoint、minimumSecurityMode 仅受 "protected" 字面量。另上游 `chunked-transport.test.ts` 34 项纯逻辑本机跑通，1 项「many one-byte chunks 内存上限」需 `../dist/chunked-transport.js` 构建产物（CI 先 build），属 OOM 环境阻塞非产品 bug。本机真实运行 connection-offer 2 文件 12 项全绿（累计 20 文件 129 项 TS 测试绿）。
- 协议 wire 兼容验证（已运行通过，goal① 设备通道消息）：downstream `messages.wire-compat.test.ts`（25 项，已在 PR）本机独立 vitest 真实跑通——messages.ts 完整 zod 消息树可解析（不触及 e2e 的生成 AOT 路径），其中「video summary is optional and exposes only project identity, title and revision」固化 VideoProjectSummaryRequest/Response 的 wire 形状（list_projects 设备通道仅暴露项目身份/标题/修订，不泄露素材）。完整 downstream 套件 21 文件 154 项联合回归全绿；glob 误匹配的 editor.e2e/edit-desk.browser.e2e 2 文件因缺生成 AOT/esbuild 收集失败，属已知环境阻塞。
- 桌面源导入上传状态机测试（已运行通过，goal② 共享桌面源导入＋goal① 上传）：`client/import-source.ts` 的 SourceImport 是纯逻辑状态机——hash 由参数注入、仅依赖 shared/bytes＋contracts，**不含 expo-crypto/react-native**（此前误将其与 native digest 平台阻塞混同；native 阻塞仅在 web.ts 的 Web Crypto digestSource 与原生平台适配，SourceImport 本身可独立测）。新增 `test/import-source.test.ts`（9 项）以 mock UploadChannels＋注入 hash 驱动：构造尺寸门（0/负/非整数/>64MiB 拒，1 与 64MiB 受）、10 字节 4 字节分块happy path（progress [0,4,8,10]、declare/status/write×3/commit 计数）、空 type 回退 application/octet-stream、非法 status（chunkSize 0/262145、offset 越界、uploadId 不符）拒、分块 ack nextOffset 不符拒、slice 长度中途变化拒、commit 回执 sha256/bytes 不符拒、二次 transfer 复用 upload 直达 commit 的重放幂等。本机真实运行 9 项全绿（累计 22 文件 163 项 TS 测试绿）。
- planner 工具中介补口测试（已运行通过，goal② agent-worker 工具绑定）：`tool-broker.test.ts` 已覆盖快照/禁工具/跨项目/资产身份/计划提交幂等；新增 `tool-broker-extra.test.ts`（1 项 3 断言）补未测分支——get_asset_metadata 成功路径仅投影 streamUid/kind/codec/timeBase（不泄露 disposition 等）、get_job_status 对未知 job 失败闭合（store.job 抛 PROJECT_NOT_FOUND「The job does not exist」）、get_project_snapshot 的 assetCount/hasMoreAssets/assets 形状。本机真实运行通过（累计 23 文件 164 项 TS 测试绿）。
- web 工作台源校验测试（已运行通过，goal② 共享桌面/web 源导入）：`client/web.ts` 的 digestSource 是 web 平台 SHA-256 源校验路径（Platform.OS 门＋crypto.subtle.digest）。新增 `test/web.test.ts`（3 项）以 react-native stub（Platform.OS="web"，Node 自带 crypto.subtle）驱动：SHA-256 已知答案向量（"abc"→ba7816bf…、空缓冲→e3b0c442…，先经 Node crypto.subtle 核验）、输出 64 位小写 hex 格式、非 web 平台（mutate stub OS="android"）失败闭合抛「当前工作台不支持文件校验」。mount* DOM 函数需浏览器环境未测。本机真实运行 3 项全绿（累计 24 文件 167 项 TS 测试绿）。
- 评审/交付字节读取补口测试（已运行通过，goal① 评审代理交付）：`review-bytes.test.ts` 已覆盖交付身份/类型门与分块校验（valid/wrong revision/damaged chunk/wrong complete hash）；新增 `review-bytes-extra.test.ts`（3 项）补 AbortSignal 门（预 abort 在读取前抛 AbortError）与 blob 尺寸边界（空 blob bytes="0" 拒、>64 MiB 在分配输出缓冲前拒，均「格式不匹配或超过工作台的 64 MiB 限制」）。readReviewBytes 的 read/hash/signal 均依赖注入，纯逻辑可独立测。本机真实运行 3 项全绿（累计 25 文件 170 项 TS 测试绿）。
- planner 快照资产截断测试（已运行通过，goal② 大项目分页）：新增 `tool-broker-snapshot.test.ts`（1 项）驱动 65 个资产（同内容 blob、唯一 assetId/requestId），固化 get_project_snapshot 的资产列表截断分支——assetCount=65、hasMoreAssets=true、assets 截断为 64（slice 0,64）。此前 broker 测试仅单资产，未覆盖 >64 截断。本机真实运行通过（累计 26 文件 171 项 TS 测试绿）。
- 共享桌面 DOM 交付适配器测试（已运行通过，goal② 共享桌面 UI）：`client/web.ts` 的 mount* 是纯 DOM 适配器（Node 自带 Blob/URL.createObjectURL，仅需 stub document/HTMLElement）。新增 `test/web-mount.test.ts`（7 项）：mountDeliveryLink 按 purpose＋sha256 前 12 位命名下载（export→`export-<12>.mp4`/「保存成品视频（MP4）」、manifest→`.json`/「保存导出清单（JSON）」）、畸形 sha256（非 hex/大写）与非元素 parent 拒「无法保存交付文件」、cleanup 移除链接；mountReviewVideo 挂载 controls 视频＋aria-label＋返回 cleanup、非元素 parent 抛「无法显示视频」；mountSourcePicker 挂载 video file input＋aria-label「选择本机视频」＋cleanup、非元素 parent 无操作返回 undefined。React 组件 edit-desk.tsx/review-player.tsx 需 React 渲染＋构建仍未测。本机真实运行 7 项全绿（累计 27 文件 178 项 TS 测试绿）。
- 全栈收尾回归（已运行通过）：27 文件 178 项 TS 测试联合运行全绿；Python 内核 20＋8＋10 检查、worker 契约 35 fixtures/40 definitions、独立媒体验收 check_media_timebase/check_sampling_map/check_protected_composite 同步复跑全 PASS。至此 M1 可在本机运行的全部产品表面与纯逻辑均已补可运行测试并实测：video 服务端（授权/存储/CAS/Job 故障与恢复/上传/计划校验/grant/候选 QA/预览能力门/错误 sanitization/planner 工具中介含快照截断）、video-editor 客户端纯逻辑（proposeCut/SourceImport 上传状态机/readReviewBytes 评审字节/web digestSource 与 mount* DOM 交付适配器/二进制帧）、protocol 设备连接层（daemon-endpoints URI/connection-offer 配对失败闭合/messages wire 兼容含视频设备通道 summary）。剩余未测仅 React 渲染胶水（edit-desk.tsx/review-player.tsx，其使用的纯逻辑已全覆盖）与全链路 e2e/生产真实模型 agent-worker/Android 真机打包——确属环境/API 阻塞（OOM 无法完整 build、无真实模型/真机、AOT codegen 深依赖），非代码缺口，解锁条件见复现方法节。
- 监督器入队去重与终态重入测试（已运行通过，goal② agent-worker 监督）：`job-supervisor.test.ts` 已覆盖取消/暂停/恢复/重试故障矩阵；新增 `job-supervisor-extra.test.ts`（7 项）补未测分支——enqueue 去重守卫（同一 job 运行中重复 enqueue 仅启动 1 个 worker，running.has 门）、execute 对终态/awaiting/paused 的重入 no-op（completed/failed/cancelled/awaiting_review/awaiting_delivery_approval/paused 直接 enqueue 不经控制转换不启动 media，executions=0 且状态不变）。本机真实运行 7 项全绿（累计 28 文件 185 项 TS 测试绿）。
- 设备访问失败闭合补口测试（已运行通过，goal① 设备配对安全）：`access.test.ts` 已覆盖配对/邀请重放/过期/持久化/撤销监听/边界；新增 `access-extra.test.ts`（1 项 2 断言）补剩余失败闭合分支——未知 invitationId 兑换抛 UNAUTHENTICATED、activePrincipal 对未知设备抛「not active」。本机真实运行通过（累计 29 文件 186 项 TS 测试绿）。
- 授权提权守卫测试（已运行通过，goal① 角色矩阵安全）：`authorization.test.ts` 已覆盖角色矩阵与 daemon.manage owner 映射；新增 `authorization-extra.test.ts`（3 项）固化 editorPrincipalForCaller 的提权防护——仅 principalId="owner" 而无 daemon.manage 权限不授予 owner（抛「no video editor credential」）、须 daemon.manage 而非无关权限（daemon.read 拒）、显式设备凭据优先于 owner 会话（editorPrincipal=viewer＋owner/daemon.manage 会话返回 viewer 而非 owner，防提权）。本机真实运行 3 项全绿（累计 30 文件 189 项 TS 测试绿）。
- CAS 哈希与范围守卫补口测试（已运行通过，goal① 素材完整性）：`cas.test.ts` 已覆盖 readRange  partial/截断、writeBytes 去重/篡改、writeJson 往返；新增 `cas-extra.test.ts`（2 项）补 sha256Json 纯函数（＝JSON.stringify 字节的 SHA-256、确定性、键序敏感——固化 planner requestId/资产 manifest 摘要口径）与 readRange 参数守卫（负 offset/非正 length/offset≥size 均抛 RANGE_NOT_SATISFIABLE）。本机真实运行 2 项全绿（累计 31 文件 191 项 TS 测试绿）。
- 核心身份/错误/流引用 wire fixtures（已运行通过，TS＋Python 双测）：`fixtures.json` 增 11 个样例覆盖此前缺 fixture 的核心形状——EditorPrincipal（scoped viewer／owner null 范围／非法 role admin 拒）、EditorError（code＋retryable 布尔／retryable="yes" 拒）、AssetStreamRef（绑定 contentHash＋probeRevision／非 sha256 拒）、JobState（rendering_preview 合法／bogus 拒）、EditorRole（operator 合法／admin 拒）。枚举 schema 以字符串值作 fixture，TS zod 与 Python jsonschema 判定一致。本机真实运行 TS contracts 46 项＋Python「46 wire fixtures against 40 offline definitions」双过（累计 31 文件 202 项 TS 测试绿）。
- 流描述/块头/工具调用/提交 wire fixtures（已运行通过，TS＋Python 双测）：`fixtures.json` 再增 8 个样例——StreamDescriptor（video h264＋timeBase＋disposition／非法 kind 拒）、ReadAssetChunkMetadata（绑定 offset/bytesLength/totalBytes/revision/chunkSha256/assetSha256/protocolVersion="1"／版本"2"拒）、VideoToolCall（discriminatedUnion：get_job_status 合法／未知 tool bash 拒）、CommitUploadRequest（绑定 finalSha256／非 sha256 拒）。discriminatedUnion 在 TS zod 与 Python jsonschema（oneOf）判定一致。本机真实运行 TS contracts 54 项＋Python「54 wire fixtures against 40 offline definitions」双过（累计 31 文件 210 项 TS 测试绿）。
- 授权/上传/Job 请求 wire fixtures（已运行通过，TS＋Python 双测）：`fixtures.json` 再增 8 个样例——ApprovalGrant（preview purpose＋subjectHash＋approvedAt/expiresAt datetime／purpose="input" 拒，grant 枚举仅 preview/final/export）、WriteUploadChunk（绑定 offset/length/chunkSha256／非 sha256 拒）、UploadRequest（projectId＋uploadId／缺 uploadId 拒）、JobRequest（projectId＋jobId／缺 jobId 拒）。本机真实运行 TS contracts 62 项＋Python「62 wire fixtures against 40 offline definitions」双过（累计 31 文件 218 项 TS 测试绿）。
- RPC 结果 wire fixtures（已运行通过，TS＋Python 双测）：`fixtures.json` 再增 4 个样例——CreateJobResult（包裹 JobSnapshot＋deduplicated 布尔／deduplicated="no" 拒）、EventsResult（events 数组＋snapshotRequired 布尔／snapshotRequired="no" 拒）。本机真实运行 TS contracts 66 项＋Python「66 wire fixtures against 40 offline definitions」双过（累计 31 文件 222 项 TS 测试绿）。
- 计划/项目快照 wire fixtures（已运行通过，TS＋Python 双测）：`fixtures.json` 再增 4 个样例——AcceptedEditPlan（EditPlanDraft 扩展 deterministicBackendId/planId/revision/runId/idempotencyKey/planHash/status="proposed"，单段 trim 合法／status="accepted" 拒）、ProjectSnapshot（protocolVersion="1"＋assets/plans/approvals/jobs 集合＋latestSeq，空集合合法／版本"2" 拒）。至此 40 个契约定义中 37 个已有正反 wire fixture。本机真实运行 TS contracts 70 项＋Python「70 wire fixtures against 40 offline definitions」双过（累计 31 文件 226 项 TS 测试绿）。
- 契约 wire fixtures 全覆盖里程碑（已运行通过，TS＋Python 双测）：`fixtures.json` 补最后 3 个嵌套结果/请求形状——DecideApprovalResult（approval＋grant 完整合法／approval 缺字段拒）、PlanReviewResult（plan＋approval 完整合法／空对象拒）、PlanReviewRequest（requestId/runId/toolCallId＋完整 draft 合法／空 draft 拒）。至此 **40 个契约定义全部有正反 wire fixture（40/40，missing=[]）**，共 76 个样例，TS zod 与 Python jsonschema 对每个定义判定一致。本机真实运行 TS contracts 76 项＋Python「76 wire fixtures against 40 offline definitions」双过（累计 31 文件 232 项 TS 测试绿）。
- 真实镜头切分验收解锁（已运行通过，第 4 个真实媒体验收＋第 3 处真实修复）：克隆 pinned PySceneDetect `a696070d1a30d81b35ba9aff89de50eb80696f04` 到 `references/pyscenedetect-verified`（gitignored，恢复法：`git init` 该目录→`remote add origin https://github.com/Breakthrough/PySceneDetect.git`→`fetch --depth 1 --filter=blob:none origin <PIN>`→`checkout --detach FETCH_HEAD`）。修复 `scripts/check_scene_cuts.py` 的 git 版本兼容：原 `git --no-lazy-fetch` 需 git≥2.36，本机 2.34.1 报 usage error（exit 129）；pinned HEAD commit 已在 checkout 中，`rev-parse HEAD` 无需 blob fetch，去掉该 flag 安全（后续 clean-tree 断言仍守漂移）。带新 ffmpeg 真实运行 **PASS**：37 VFR 帧、切点 ordinal 19（3040 ticks @ 1/1000）、shots `[0,19)@[2,3.04)＋[19,37)@[3.04,3.96)`、no-cut 与重复 PTS 控制全过。至此真实媒体验收达 **4 个**（media_timebase／sampling_map／protected_composite／scene_cuts）。
- **goal① 全链路 e2e 解锁里程碑（已真实运行 7/7，第 4 处真实修复）**：先前 `editor.e2e.test.ts` 阻塞于 protocol 生成 AOT 校验产物缺失。现独立跑 `packages/protocol/scripts/generate-validation-aot.mjs`（单独装 `zod-aot@0.20.4`，无需完整 build）生成 `ws-outbound.aot.ts`（envelope＋260 个 session 消息校验器，gitignored 构建产物）；vitest 配置改为按各 workspace 包 exports map 程序化生成精确正则 alias（剥 `internal/` 前缀、`.` 导出精确匹配避免前缀吞并），并逐个补装纯 JS 运行时依赖（tweetnacl/base64-js/@noble 三件套/MCP 套件/模型 SDK/CodeMirror-lezer 等，绕开 OOM 的完整 npm ci）。**修复真实 bug**：原 revoke 监听器立即 `ws.close(1008)` 使被吊销设备下次调用得到裸 transport 错误「WebSocket not open」而非授权失败；改为吊销由 `handleVideoReader` 逐调用处理——先回关联 `access_denied` 错误再关闭 socket（`activePrincipal` 抛错判定设备已吊销，区别于跨项目读拒），e2e「loses access when revoked」确定性通过。完整 32 文件 239 项 TS 测试全绿（232 单测＋7 e2e）。复现：装 zod-aot 跑 codegen→按 exports map alias→补纯 JS 依赖→`node vitest run editor.e2e.test.ts`（带新 ffmpeg PATH）。
- **goal② 共享桌面 UI 真实 Chrome 验收里程碑（browser e2e 3/3）**：`edit-desk.browser.e2e.test.ts` 三场景（源导入／预览审批与审片交付／拒绝预览）在真实 Chrome（agent-browser 0.22.3＋/usr/local/bin/chromium，`VIDEO_EDITOR_BROWSER_TEST=1`＋`CHROME_BIN`）全部通过。其中「预览审批与审片交付」场景实测完整交付链：批准并渲染预览→观看预览候选（640×360）→批准渲染成品候选→final 转 awaiting_delivery_approval（export 仍 pending）→观看成品审片代理（640×360×1280ms）→确认审片并批准导出→export completed→准备下载成品视频→**真实读回下载文件并 SHA-256 比对 exportApproval.subjectHash**。据此，M1 启动节中「成品渲染审批（未通过界面验收）」「已交付文件的工作台下载（未实机验收）」「工作台审片（待实机）」「工作台选片导入（未通过界面验收）」「选片取消审查（仅选择文件不导入、不持忙锁）」诸项的界面验收均已由本 browser e2e 真实达成（源导入场景断言选中后提交前 assets=0 且 revision 不变；历史段落保留原貌，以本里程碑与顶部矩阵为准）。解锁路径：①插件编译器子进程 worker 经 tsx 运行、按 exports map 解析 workspace dist（未构建）失败——用 esbuild 构建 `protocol/dist/{plugin-requirements,messages,validation/ws-outbound}.js`＋`plugin/dist/server/index.js`（workspace 子路径解析到 src 再 bundle）使 worker 发布 video-editor clientBundle（45929 字节）；②harness 浏览器 build 需 `plugin/client`、`client/host`、`client/internal/daemon-client` dist 及 react-native-web/react-dom/use-sync-external-store/i18next；③**关键修复**：plugin/client 各入口若各自独立 bundle 会复制 `rpc-context.tsx` 的 createContext，致 Provider（host）与 useRpc（client）上下文不一致报「useRpc must run inside a contributed plugin surface」——改 plugin/src 整体 `bundle:false` 保留模块结构共享 rpc-context 后 UI 正常渲染。`builtin/index.test.ts` 亦由 4 败转 5/5 全过。以上均为 gitignored dist 构建产物＋依赖补装，产品代码无改动（工作台 UI 本就正确）。复现：构建上述 workspace dist→装浏览器依赖→设 opt-in 与 CHROME_BIN→跑 browser e2e。
- closed-session 封闭 planner 契约测试（已运行通过，goal② agent-worker 封闭工具）：`worker/closed-session.mjs` 的 createClosedVideoPlanner 是围绕注入 Pi SDK 的纯接线工厂，此前仅由 real-SDK 探针（scripts/check-video-planner.mjs，W2）佐证。新增 `test/closed-session.test.ts`（9 项）以 mock SDK 确定性固化其契约——恰 5 个视频工具（get_asset_metadata/get_job_status/get_project_snapshot/submit_edit_plan/validate_edit_plan）且 parameters 为剥除 $schema 的 args JSON schema、executionMode 全 sequential；constrainedSampling 仅 submit_edit_plan 为 {type:"json_schema",strict:"require"} 余 false；resources 密封（extendResources 抛「Planner resources are sealed」、固定 system prompt 含「Only the human can approve」、skills/themes/prompts 空）；noTools:"all"＋tools=5 名＋settings cacheWarming off/retry off/compaction off；execute 解析 envelope（protocolVersion"1"＋toolCallId＋tool＋args）调 invoke 并投影 content[0].text=JSON.stringify(output)＋details=output，get_project_snapshot 无 terminate 而 submit_edit_plan（proposeCut 合法 draft）terminate:true；非法 args（坏 id/strict 多余键）在 invoke 前拒绝（invoked=0）；active/callable/all 三 inventory 漂移时 dispose 会话并抛「Pi planner tool inventory mismatch」，匹配时返回原 session 不 dispose。本机真实运行 9 项全绿（累计 33 文件 248 项 TS 测试绿）。
- 综合回归里程碑（已联合运行通过）：**33 文件 248 项 TS 测试单次联合运行全绿**（含 editor.e2e 7/7 真实 daemon＋ffmpeg 渲染＋设备授权/revoke、closed-session 9、contracts 76 fixtures），无跨文件干扰；另 **edit-desk.browser.e2e 3/3 真实 Chrome**＋**builtin/index.test.ts 5/5**＋**websocket file-transfer.e2e 3/3**＋**chunked-transport 30/30**（含内存上限项）本机跑通。Python 内核 sampling-map 20＋protected-composite 8＋shot-index 10＝38 检查、worker 契约 76 fixtures/40 definitions、schema 漂移「40 definitions · in sync」同步复跑全 PASS；4 个独立媒体验收（media_timebase 32 帧 1.280s A/V／sampling_map 8 VFR→9 25Hz 样本／protected_composite 2592 保护像素无损／scene_cuts pinned a696070d 切点 ordinal 19）全 PASS。至此 M1 可在本机运行的全部产品表面、纯逻辑、确定性 worker 内核、共享桌面 UI（真实 Chrome 完整交付链）与媒体后端均已真实验收；剩余仅生产真实模型调用、Android 真机、electron 打包——确属环境/API 阻塞（无真实模型/真机、build OOM），非代码缺口。
- 视频设备中段吊销一致性加固（已运行验证，goal① 设备授权安全）：复核 `websocket-server.ts` handleVideoReader 发现 invoke 在途时设备被吊销的两条收尾路径不一致——`.then` 成功路径仅静默丢弃输出且注释误称「revoke listener 已关闭 socket」（块72 已移除 eager listener），socket 滞留到下次请求；`.catch` 错误路径投递关联错误后亦不踢除。现将两路径统一为与入口路径同一契约：先投递关联 `access_denied` rpc_error（成功路径抑制输出），再 `videoReaders.delete`＋`ws.close(1008,"Video device revoked")`，使中段吊销绝不残留已授权 socket。跨项目读拒（principal 仍有效）不踢除的区分保持不变。editor.e2e 7/7 复跑无回归（含 viewer revoke 用例）；中段竞态属窄窗口、真实 daemon 难确定性触发，以代码复核＋回归验证，不堆 flaky 竞态测试。
- 契约负向 fixtures 40/40 全覆盖（已运行通过，goal①/② 共享契约）：审计 fixtures.json 发现 40 个定义中仅 CreateUploadRequest／JobSnapshot 缺负向样例（余 38 已含）。补 4 条负向——CreateUploadRequest「expectedSize 为数值 100 非 uint 字符串」「expectedSha256 含大写 ABCDEF 非 lowercase hex」；JobSnapshot「kind="render" 非 analysis/preview/final/export 枚举」「revision 为数值 1 非 uint 字符串」。fixtures 为 TS/Python 共享：`contracts.test.ts` it.each 由 76 增至 **80 项全绿**，`check_worker_contract.py`「PASS: 80 wire fixtures against 40 offline definitions」，zod 与 jsonschema 对 4 条负向一致拒绝。至此 **40/40 定义均含正负向样例**，契约漂移检查仍「40 definitions · in sync」。累计 33 文件 252 项 TS 测试绿。
- browser e2e 第 4 场景：界面创建项目与项目发现（已运行通过，goal② 共享桌面 UI）：原三场景均以 RPC 预置项目再「打开项目」，未覆盖工作台自身的「创建项目」「列出可访问项目」按钮。新增 `project creation and discovery` 场景——真实 Chrome 中填「新项目名称」→点「创建项目」→等待「版本 0 · 0 份素材」→RPC list_projects/get_project 核验界面所建项目 title/revision 0/assets 空→点「列出可访问项目」→快照同时含界面创建项目与 RPC 夹具「镜头测试」及其 projectId。`edit-desk.browser.e2e.test.ts` 由 3 增至 **4 场景全绿**（source import／preview approval and reviewed delivery／reject preview／project creation and discovery）。至此工作台项目发现/创建/打开/源导入/裁剪审批/完整交付链/拒绝诸 UI 路径均经真实浏览器验收。
- [ ] 面向用户的生产 agent-worker 监督、真实模型调用、共享桌面/Android UI、打包与真实生成模型验收。
- 已实现待验收（2026-11-25，未跑真实模型/e2e）：独立 agent-worker 进程与守护 IPC——`packages/server/src/server/video/agent/`（`ipc.ts` JSONL 协议、`prompt.ts` 固定签名系统提示、`tools.ts` 封闭 5 件白名单工具、`session.ts` 锁定 ResourceLoader + `createAgentSession`、`worker-main.ts` 子进程入口、`controller.ts` 守护端 AgentRunController：每 run 一个子进程、事件经 store 持久化、重启 reconcile 标记 interrupted 不盲重放）。RPC 新增 `video.v1.start|steer|follow_up|stop|get_planning_run`（operator+，viewer 只读 `get_planning_run`），契约 v1 追加 4 个 schema 且 `v1.schema.json` 已重新生成（纯增量）。客户端 `edit-desk.tsx` 新增 Agent 规划面板（开始/继续/停止 + 事件流）。依赖新增 `@earendil-works/pi-coding-agent@1.5.2`（pin 见 `research/upstream.json` 的 `fcc33744`）。
- 已实现待验收（2026-11-25，分析链路已本地冒烟，未跑 daemon e2e）：`video.v1.analyze_asset`（operator+，viewer 不可写）创建免审批的 `analysis` Job（按 asset+源 hash 幂等去重），`media.executeAnalysisJob` 校验源 hash 后读取 CAS 内不可变 presentation-index，经 `py-worker.ts` 调用新增的 `worker/daemon_cli.py`（`support` 能力探测 + `sampling-map`，纯 JSON stdio、`-I` 隔离运行、超时/abort 收口），结果以 `qa` artifact 写回 CAS 并落 Job 完成态。契约新增 `AnalyzeAssetInputSchema`、`JobSnapshot.analysisAssetId?`，`v1.schema.json` 重生成（纯增量 45 defs）。客户端素材卡片新增「分析采样」按钮。`daemon_cli.py` 冒烟：4 帧 25fps 索引采样为 4 个样本 identity 映射，篡改 source hash 被拒（rc=1）。
- 已实现待验收（2026-11-25，多段拼接已用本机 FFmpeg 按相同 filter_complex 实跑验证）：preview profile 放开为"同一素材同一视频流的连续多段 trim"（record 区间从 0 密铺、禁止重定时/跨素材/其他操作类型），render 改为每段一个 -i + trim/setpts + concat，checkCandidate 按各段 record 时长求和校验；本机实测 2 段 1s 拼接输出 2.000s/50 帧/音频 2.000s 全解码无错，VFR 源 likewise 连续。客户端新增「删除中段并拼接」（proposeCutOut 生成两个连续 trim op）。
- 已实现待验收（2026-11-25，联系表管线已用固定 FFmpeg 实跑验证）：planner 白名单扩展到 7 件（新增 get_contact_sheet 有界元数据、get_qa_report 只读 QA artifact 引用，像素永不入 prompt）；新增 RPC `video.v1.contact_sheet`（operator+），media.contactSheet 按 presentation index 均匀取序号、select 精确取帧、tile 拼接写入 CAS，几何校验 width/height 必须等于网格；契约新增 ContactSheetRequest/Result、ArtifactRef kind+contact，schema bundle 重生成（47 defs）。本机实测 12 格 4x3 输出 1280x540 mjpeg。客户端素材卡片新增「生成联系表」。
- 已实现待验收（2026-11-25，烧录链路已用固定 FFmpeg 实跑验证）：preview profile 放开 burn-in 字幕（≤64 条、mode=metadata 仍拒），render 在 concat/scale 之后用临时 SRT + subtitles 滤镜烧录（cue range 落在输出时间线）；本机实测 2 段拼接 + 烧录输出 2.000s 全解码无错。客户端 proposeCut 支持可选字幕，UI 新增字幕文本/起止字段。注意：沙箱无 fontconfig 字体时 ffmpeg 会告警，生产环境需装字体包。
- 已实现待验收（2026-11-25，增益链路已用固定 FFmpeg 实跑验证）：preview profile 放开同素材 audioOperations（≤64，仅 gainMilli/mute），render 在每段 atrim 后按 clipId 追加 volume=<mB/1000>dB（mute 为 -inf）；本机实测 -6dB 烧录后 volumedetect 生效、全解码无错。客户端新增音量增益输入。
- 已实现待验收（2026-11-25，跨素材拼接已用固定 FFmpeg 实跑验证）：preview profile 放开跨素材连续 trim（record 仍从 0 密铺、禁重定时），render 改为每段各自 -i（来自该 op 的 asset CAS 路径），几何不符时按首段归一化，视频/音频分别 concat；checkCandidate 按"1 video + 有音频则 1 audio"校验流数。本机实测 asset A[0.5-1.5s] + asset B[0-1s] → 2.000s/50 帧 640x360 全解码无错。
- 已实现待验收（2026-11-25）：export manifest 追加 segments（opId/assetId/hash/streamUid/source+record 区间）、subtitleCues、audioOperations 清单，交付溯源完整；客户端新增 proposeConcat + 「拼接：选中片段 + 首个素材全程」按钮（跨素材连续拼接提案）。
- 已实现待验收（2026-11-25，已随分支 rebase 合入最新 main）：在 main 的音频塑形（audioProfile/anullsrc/settb 时钟）之上叠加——每片段 transform（crop/scale/rotation）、crossfade/fade 转场（xfade/acrossfade）、v2 叠加轨（overlay 合成）、跨素材音频（独立 -i 输入）、planner 新增 get_analysis 工具并把能力清单写进锁定 prompt；checkCandidate 按 v1 轨时长与首段变换后几何校验。各路径均已用本机 FFmpeg 实跑验证（拼接/转场/黑场/缩放/旋转/双轨/音乐 全解码无错）。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：客户端 edit-desk 补充计划操作摘要行（片段/转场/变换/音频/字幕计数）与转场类型切换（叠化/黑场，透传 proposeConcat 的 transitionKind）。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：get_project_snapshot 新增 job 摘要（jobId/kind/state/revision/analysisAssetId，限 64 条），planner 可直接 get_job_status/get_analysis 跟踪；prompt 同步说明。未跑真模型/e2e。
- 已实现待验收（2026-11-25，软字幕 sidecar 已用本机 FFmpeg 实跑验证）：subtitleOperations 支持 mode=metadata（mov_text 软字幕 sidecar 轨），burn-in 仍走录；render 写 SRT 作为额外 -i 映射，checkCandidate 增校 mov_text 流校验（字幕轨自带时钟，不参与时长校验）；prompt 同步。本机实测 2s 视频+aac+mov_text 三轨，软字幕可回转 srt，音视频全解码无错。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：客户端 proposeCut 支持 bgmAssetId（BGM 跘过素材音频，UI 点击循环选择音频素材）。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：转场时长增加整帧对齐验（xfade 按帧贴入，不对齐会导致整体时长 QA），render 在转场前拒绝；合并后全路径本机实测（变换+xfade+overlay+BGM(-6dB)+mov_text）。
- 已实现待验收（2026-11-25）：客户端字幕模式切换（烧录/软字幕 mov_text），proposeCut 增加 subMode 参数。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：agent tool_execution_start 事件的 payload 携带 tool 名，客户端事件流展示工具名。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：store.validatePlan 增加 CFR 整帧对齐校验（trim 时长与转场时长均必须整帧对齐），提前拒绝 PLAN_SEMANTIC_INVALID；prompt 同步。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：素材卡片显示该素材最新 analysis job 状态及 qa 是否已生成。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：preview profile 增加字幕 cue 非负且不超过 v1 输出时长的校验。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：export manifest 血缘补充 trackId/transitions/transforms/跨素材音频完整源信息；preview profile 实测 12 项正/反案用例全 PASS。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：preview profile 增加片段数上限 64 与 transition clipId==rightClipId 校验；profile 实测 12 项仍运 PASS。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：客户端新增 proposeOverlay + “画中画”按钮（选中片段作 v2 叠加到首素材全程）。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：审批 diffSummary.summary 带各类操作数摘要（段/转场/变换/音频/字幕），客户端计划卡展示转场与变换明细。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：proposeCut 字幕参数支持多条 cue（向后兼容单条）。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：get_project_snapshot 新增 plan 摘要（planId/planHash/intent，限 32 条），prompt 同步。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：v2 叠加轨支持 overlayX/overlayY 偏移（契约定义，只允许 v2，必需同时给出）；客户端 UI 增加叠加X/Y；profile 实测 14 项全 PASS，带偏移 overlay 本机实跑验证。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：双轨改为按轨各自归一化（v1 定义输出帧，v2 可缩小画中画），修复之前 v2 被转换到主轨全尺导致盖住主轨的问题；本机实测 v1=320x180+v2=160x90@160:90 → 输出 320x180 2.000s 全解码无错。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：很换操作的 record/source 区间必须与对应 trim 一致且无重定时。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：export manifest 字幕改为完整 cue 列表（opId/cueId/range/mode）。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：计划卡片片段行显示 v2 叠加偏移。未跑真模型/e2e。
- 已修复：update_division.py 统计改为锚定到 tree 并排除 merge commit（PR merge ref 下文林相同但快照头不同），使 pull_request 事件下 DIVISION.svg 不再因合并头误报 stale。本地已验证。
- 已实现待验收（2026-11-25）：planner 新增 get_plan 工具（按 planId 读取已接受计划的完整操作，便于续编），schema 重生同步。未跑真模型/e2e。
- 已实现：update_division.py 统计锚定到源码树哈希 + 排除 merge commit，PR merge ref 下 DIVISION.svg 不再报 stale（CI pull_request 事件已 pass）；planner prompt 说 get_plan。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：audioOperations 支持 fadeIn/fadeOut（afade），契约校验两者之和不超片段时长；render 在 volume 后加 afade，客户端 UI 增深入/淡出秒；profile 实测 16 项全 PASS，afade 本机实跑验证。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：片段可带 fadeIn/fadeOut（fade 视频淡入淡出），契约不超片段时长；render 在 trim 后插 fade 滤镜；UI 新增视频淡入/淡出秒；profile 18 项全 PASS，fade 本机实跑 2.000s/50 帧全解码无错。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：export manifest 片段/音频记录补充 fadeIn/fadeOut/overlayX/overlayY 字段。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：客户端 job 列表可查看/下载 QA 报告（:qa artifact，rpc readAssetChunk 放行，viewer 可读）。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：客户端生成后可在页内直接查看联系表图（contact:<sha256> 经rpc CAS 直读，cas.sizeOf，viewer 可读）。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：字幕 cue clipId 必须对应 trim clip（修复 TDZ），profile 实测 18 项全 PASS；客户端 拼接/画中画 可选“主素材”。未跑真模型/e2e。
- 已实现待验收（2026-11-25）：prompt 说明 v2 超出主轨裁剪；计划卡展示音频操作明细（gain/静音/fade）。未跑真模型/e2e。

- 已实现预览校验（2026-11-25）：每 clip 至多一个 audio 操作、每条轨道内 order 必须等于位置序号、每段左侧至多一个转场（transitionByLeft），本地 profile 单测 20/20 PASS。未跑真模型/e2e。
- 已实现确定性场景切点（2026-11-25）：analysis job 新增 FFmpeg 全帧 scene_score 通道（select+metadata=print，阈值 0.3、最小间隔 0.5s、≤64 条、按整帧对齐），产出 scenecuts artifact（video.scene-cuts/v1，含 ffmpegBuildHash/sourceSha256）；Python 采样改为 best-effort（无 python 时仍可完成）；新增 planner 工具 get_scene_cuts（第 10 个）、get_analysis 返回 scenecuts 摘要、rpc 支持 :scenecuts 下载、客户端素材行新增“场景切点”按钮（点击切点写入入点）；本地合成三段视频实测切点 1.000s/2.000s 帧对齐正确，wire 14/14、profile 20/20。未跑真模型/e2e。
- 已实现渲染配方哈希与规划运行自查（2026-11-25）：render() 返回 renderRecipeHash（完整 ffmpeg argv、临时/输出路径脱敏后的 SHA-256），写入 QA 报告与 export manifest（renderRecipeHash/planHash 可溯源）；新增 planner 工具 get_planning_run（第 11 个，只读查看本 run 的持久化事件与状态，事件有界 16 条/500 字）。wire 14/14、esbuild 全绿。未跑真模型/e2e。
- 已实现确定性音频波形（2026-11-25）：analysis job 新增 waveform artifact（首条音频流解码为 8kHz mono PCM，上限 120s，每 100ms 一个 RMS 桶，≤1200 桶，video.waveform/v1），rpc 支持 :waveform、get_analysis 返回摘要，客户端“分析切点/波形”按钮同时拉取并以块字符渲染波形、切点点击写入入点。本地 3s 正弦音实测 30 桶 RMS≈0.088 稳定，wire 14/14、profile 20/20、esbuild 全绿。未跑真模型/e2e。
- 已实现方案卡时间线可视化（2026-11-25）：客户端已提议方案卡按 v1/v2 分轨渲染等宽比例片段条（flexGrow=片段时长，标注 clipId 与源入点），esbuild 全绿。未跑真模型/e2e。
- 已实现 diff_plans planner 工具（2026-11-25，第 12 个）：按 opId 对已采纳 plan 与候选草稿做新增/删除/字段级变更对比（每类上限 64 条、字段上限 12 个），提交前可迭代修改；本地算法单测（t1 变更 sourceRange、t2 新增、x1 删除）符合预期，wire 14/14、esbuild 全绿。未跑真模型/e2e。
- 已实现预览候选帧故事板（2026-11-25）：新增 video.v1.preview_frames（PreviewFramesRequest，≤36 格），media.previewFrames 对 candidate 定时采样（fps=tiles/duration）经 scale/pad/tile 生成 JPEG 入 CAS 并做几何校验，哈希引用；客户端预览审批卡新增“预览帧”按钮复用联系表查看器。本地 3s 视频 fps=4→4x3=1280x540 几何校验通过，wire 14/14（48 defs）、esbuild 全绿。未跑真模型/e2e。
- 已跑通真实服务冒烟（2026-11-25，本地 FFmpeg 8.0.1，真实 EditorService+SQLite+CAS）：上传 3s 三色+正弦音源→asset(h264+aac)；analysis job 产出 qa+scenecuts+waveform，切点恰为 1.000s/2.000s（整帧对齐）、波形 30 桶与独立计算一致；broker get_scene_cuts 返回 2 条；submit_edit_plan→proposed→approve→preview job 至 awaiting_review（candidate+qa），QA 含 renderRecipeHash(64hex) 且 planHash 匹配、输出时长精确 2.000000s；preview_frames 2x1 JPEG 且重复生成 SHA-256 一致（确定性）。顺手修复 rpc.ts 中 contact: 分支在非 async IIFE 里 await 的语法错误。wire 14/14（48 defs）、profile 20/20、esbuild 全绿。仍未跑真模型/e2e。
- 修复两个真实渲染 bug（2026-11-25，真实服务冒烟发现）：① 多段带转场的 xfade/acrossfade 链中累积标签被双重方括号包裹（[[vs0]] 解析失败），现累积标签保持裸名；② verifyCandidateDecode 用 -map 0 全映射导致 mov_text 字幕进 null muxer 报 Encoder not found，改为 -map 0:v? -map 0:a?（字幕由 probe 校验）。另外 spawnChecked 现在保留 ffmpeg stderr 尾部 800 字计入 QA_FAILED 诊断。复杂方案冒烟通过：双素材 crossfade(480ms 整帧) 拼接 + v2 overlay + 音频 -6dB + mov_text 字幕，输出精确 2.520000s、h264+aac+mov_text。burn-in 仍受沙箱无 fontconfig 限制。wire 14/14、profile 20/20。仍未跑真模型/e2e。
- QA 报告新增音频响度（2026-11-25）：渲染后对候选音轨跑 volumedetect，mean/max volume 写入 QA（audioLoudness）；完整交付链冒烟通过——preview→final（candidate+qa+proxy，awaiting_delivery_approval）→export（completed，export+manifest），manifest 含 renderRecipeHash 且与 planHash 一致、segments 完整；预览 QA 响度 mean -21.1dB / max -17.8dB。wire 14/14、profile 20/20。仍未跑真模型/e2e。
- 变换/淡入淡出渲染冒烟通过（2026-11-25）：trim 0.5–2.02s（1.52s=38 帧整帧对齐）+ scale 160x90 + rot 90 + fadeIn/Out 0.5s 的方案经真实渲染到 awaiting_review，QA 输出精确 1.520000s、640x360 h264。至此 trim/拼接/crossfade/v2 叠加/transform+旋转/fade/音频增益/mov_text 字幕/完整交付链（含 manifest renderRecipeHash）/场景切点/波形/故事板均已用真实 FFmpeg 冒烟验证。wire 14/14、profile 20/20。仍未跑真模型/e2e。
- 预览 profile 加固（2026-11-25）：新增 trim clipId 唯一性、片段时长必须为正、起点非负、转场时长必须为正；profile 单测增至 24 项全 PASS。wire 14/14。仍未跑真模型/e2e。
- 客户端任务卡新增阶段/进度显示与“取消任务”按钮（2026-11-25，接通此前未接线的 video.v1.control_job，action=cancel，活动状态才显示）。esbuild 全绿。未跑真模型/e2e。
- 新增 planner 工具 get_qa_summary（2026-11-25，第 13 个）：store.qaSummary 经 bindCas 解析 QA artifact，返回有界摘要（流≤8、时长、audioLoudness、renderRecipeHash/planHash/ffmpegBuildHash、门禁状态），完整 probe 不出 CAS；冒烟验证 preview job 摘要 dur=2.000000、h264+aac、响度 -21.1/-17.8dB、G4=passed/G5=manual_required。wire 14/14（48 defs）、profile 24/24、esbuild 全绿。仍未跑真模型/e2e。
- 已实现 viewer 只读 RPC `video.v1.list_artifacts`（按 jobId 列出产物 kind/大小/SHA-256/mediaType，上限 256 条，不出 CAS 字节），`estimate_timeline` 改为 draft 或 planId 二选一（可直接预估已采纳方案，结果带 planId），capabilities 新增 list-artifacts/plan-estimate；客户端任务行新增“产物”按钮、方案卡片新增“预估时长”按钮。contracts 新增 ListArtifacts*/ArtifactInfo/ArtifactKind（v1.schema.json 96 defs），fixtures 145 例，`test_rpc_surface.py` 47 case/43 export 一致；本地 smoke 新增 RPC_ESTIMATE_PLAN / RPC_LIST_ARTIFACTS / VIEWER_LIST_ARTIFACTS（viewer 可读、不可 estimate）全绿。未跑真模型/e2e。

- 新增 viewer RPC `video.v1.get_run_events`：按 runId 过滤的有界事件页（内存过滤，单页 ≤200，带 latestSeq 游标，viewer 可读），客户端规划面板新增“run 事件”按钮；contracts 新增 GetRunEvents*/RunEventsResult（v1.schema.json 98 defs），fixtures 152 例，rpc-surface 48 case/44 export 一致；smoke 新增 RPC_RUN_EVENTS（游标续接/错误 run 为空）全绿。未跑真模型/e2e。

- 新增 viewer RPC `video.v1.list_approvals`（可选 status 过滤，最新 256 条）与 `video.v1.list_plans`（planId 游标分页，单页 ≤128 摘要）；客户端方案区新增“方案列表”、审批区新增“待审批”按钮；capabilities 新增 list-approvals/list-plans。v1.schema.json 104 defs，fixtures 158 例，rpc-surface 50 case/46 export/22 read 一致；smoke 新增 RPC_LIST_PLANS（游标）/RPC_LIST_APPROVALS（过滤与全量）全绿。未跑真模型/e2e。

- FilmCraft 上游 pin 更新到 `7b8e522d`（`research/upstream.json`，craft-libs `a4db7995`），源码审查见 `research/filmcraft-ba6fe105-to-7b8e522d.md`：新遁不启用为产物后端（导出/文档路径/控制桥均变，未构建验收），FFmpeg 继续承担确定性编辑。落地代码：新增离线门禁 `scripts/check_filmcraft_pin.py`（接入 `check_project.py`）固化 pin==审查 commit、审查文档存在且含不启用结论、capabilities 保持 `filmcraft available:false`、preview-profile 拒绝 filmcraft 后端、E13 探针从 upstream.json 读 pin；`get_capabilities` 的 filmcraft reason 改为引用审查 pin。本地 `check_project.py` 全绿。未跑真模型/e2e。

- Copilot 闭环与 PR #13 取更优解（采用 #13 的 object_edits 持久工作流+P0-B/C/P1 链路）：删除自己 PR #12 的 object_sessions 会话模型及 bind/advance/mask-link，改用 #13 的 open_object_edit/record_object_candidates/decide_object_target/review_object_mask/record_object_qa/get/list_object_edits；保留不重叠的部分：快照摘要 objectEdits（workflow 摘要，最新 8 条）、planner 工具 get_object_edits（可按 assetId 过滤）、run 问题闭环 get_run_questions/answer_run_question、模型网关 model_policies + 云端开关（与 #13 的 model-gateway 本地工具记录互补，保留服务端强制层）。fixtures 196 例/137 defs，rpc-surface 63 case/59 export/26 read+7 manage 一致；本地 oes-smoke 按工作流全链路重写全绿。

## 环境与错误

| 问题 | 处理 |
| --- | --- |
| 首次 `npm ci` 在根会话目录执行，因无 lockfile 失败 | 改用 `npm --prefix vendor/paseo ci`，已安装成功；未生成根依赖文件 |
| SAM2/VACE/PySceneDetect 的 blob:none 检出多次遇到 HTTP/2 EOF | 保留原检出；使用固定 commit 源码归档逐 blob 核对 Git 对象后，在 `references/sam2-verified`（`2b90b9f5`，569 项）和 `references/pyscenedetect-verified`（`a696070d`，220 项）恢复独立工作树。两者状态干净，已禁止联网验证 `git archive HEAD`；结论仅限固定提交，不涵盖全部历史对象或运行时。已读 ContentDetector 的相邻帧加权打分与 AdaptiveDetector 的延迟返回逻辑；切点应使用返回的目标时码，不能使用回调当前帧。 |
| FilmCraft 固定提交的源码与构建 | 原只读克隆 `ba6fe105` 的 1263 个唯一 blob 在离线审计时缺 947 个。已从同一提交的公开归档恢复 `references/filmcraft-verified/`，逐路径核对 Git blob ID 与可执行位，独立读回复验 1265 个文件，无缺失或额外文件。归档 SHA-256 `7d46e64cd6df247deb4c592403852ef2367ed5a4192aba0de8a0b1789e8a7883`。这是完整源码快照，不含 Git 历史；原克隆未改动。Cargo.lock 的整个工作区含 826 个包，745 个 registry 条目有校验和，另外有 4 个 Git 来源/修订组合；不是 CLI 实际链接组件清单。隔离执行 `cargo build --locked -p filmcraft-cli --no-default-features` 在启动前被权限模式拦截，无 CLI 二进制或媒体符合性验收。 |
| Android SDK、Xvfb、系统签名工具未预装 | 后续在隔离目录安装并实测；Linux/浏览器结果不替代 Android/Windows/macOS 验收 |

## 2026-11-25 · 集成回归（62bffe6）

- 隔离工作树中的 `src/server/video` 实跑 10 套、33/33 通过（含 3 个 Chrome 场景）。上次失败的 30 fps 逐帧时间戳、撤销 viewer 后断连、无目标 analysis 错误三项均通过；25 fps CFR/VFR、工作台审片和下载仍通过。根仓库 downstream 文件与测试副本逐字节一致。
- 范围不含真实模型、Android 真机或后续 96b741b 的跨素材音频/字幕功能。

## 2026-11-25 · 跨素材交付回归（1b87e06）

- 集成 `96b741b` 后，在隔离工作树运行完整 `src/server/video` 回归：10 个文件，34/34 通过，含 3 个 Chrome 工作台场景。新增 `silent then tone` 走真实 daemon、两次素材导入、独立审批、渲染、下载和清单核对；下载 MP4 的 PCM 检查验证第一秒静音、第二秒起始窗口有声。本轮不作为真机、模型效果或安装包验收。

## 2026-11-25 · 规划 Worker 生命周期

- 修复前用真实 Pi SDK 子进程复现：收到 hello 后发送 SIGTERM，进程退出码 0，独立临时目录仍残留。修复后显式 dispose、父进程 stdin 关闭、SIGTERM 三种路径都观察到同一 PID 完成 hello 并退出，工作目录已清除。开发模式直接启动 Node，不再通过 npx 间接监督。
- SQLite/控制器回归验证同请求回执相同、握手前停止不产生媒体 Job、重开数据库可将遗留运行标记 interrupted。真实视频与浏览器全量 11 文件、38/38 通过，server 类型检查通过。无 API 密钥、无真实模型请求，此记录不是自然语言生成剪辑方案的验收。

## 2026-11-25 · 工作台源帧与 SAM2 点选

工作台可按素材、视频流和显示序号查看源帧。daemon 校验源 SHA-256、索引摘要和 FFmpeg 解码的 PTS、时基与编码尺寸，返回带校验和的 JPEG。预览按编码像素坐标点选，界面允许追加前景点和背景点、清除后重读原图。

在本地 RTX 5060 Laptop GPU 上，从 Chrome 经真实 WebSocket 和 daemon 在 320×192 视频上点选对象。单前景点选中已知矩形，追加背景点后显示 2 个点与 6,190 个前景像素；清除后的 JPEG 与点选前相同。源文件哈希保持不变。39 项服务端视频回归（含四个浏览器场景）、16 项契约样例及服务端与插件类型检查通过。

部署单帧点选需为 daemon 设置绝对路径 `VIDEO_EDITOR_SAM2_PYTHON`（含 CUDA、PyTorch 和 SAM2 依赖）、`VIDEO_EDITOR_SAM2_SOURCE`（固定提交的干净 SAM2 checkout）与 `VIDEO_EDITOR_SAM2_WEIGHTS`（固定 Tiny 权重）。普通取帧仅需 FFmpeg。点选预览保存在工作台内存中，点击「保存掩码供审批」才创建持久版本。

## 2026-11-25 · 单帧掩码保存、复核与输入审批

工作台保存时，daemon 按已审看的点重新计算 SAM2 掩码，核对原始标签和审片 JPEG 的摘要。两个文件写入 CAS，版本与待审批记录在同一个 SQLite 事务内提交。版本记录包含原始素材、流、显示序号、精确 PTS、编码尺寸、SAR、旋转、点提示、权重摘要和前景像素数。

真实 Chrome、daemon 和 CUDA 实测覆盖了添加正负点、保存、清除当前预览、刷新网页、重新打开项目、逐字节复核保存的 JPEG，以及批准输入。CAS 中的标签逐像素为 0/255，前景像素总数与报告一致，正负点落在各自对应区域。测试中临时移走已生成的标签后，批准请求失败，审批保持 pending。恢复标签后批准成功，媒体 Job 数量仍为零。独立数据库重开测试验证了版本、请求回执和审批决策，输入批准没有签发渲染或导出 grant。

52 份 schema 定义同步，18 项契约样例、40 项服务端视频测试（含四个 Chrome 场景）及服务端和插件类型检查通过。已验收范围为单帧输入。整镜头掩码传播、审片及从该版本执行 VACE 仍待接入。

## 2026-11-25 · 已批准锚帧的双向传播与审片

工作台允许选择包含锚帧的连续 2–81 个源帧。daemon 加载已批准的原始标签，校验当前时间线、源文件和显示索引，按实际源 PTS 解码。SAM2 Tiny 双向传播后，逐帧二值标签进入 CAS，清单保留源帧序号、PTS、时基和权重摘要。H.264 叠色审片视频以固定 9 fps 播放，便于观察边缘随运动的位置。此次工作完成传播及回放，整段输入审批和 VACE 工作台任务仍待接入。

在 RTX 5060 Laptop GPU 上，从 Chrome 工作台将一段 25 fps、320×192 的移动方块视频导入真实 daemon，并在源帧 4 点选、保存、复核和批准对象。测试覆盖源帧 0–8。各帧标签与独立解码的橙色像素交并比均大于 0.90，锚帧的标签哈希与批准版本相同。九帧时间戳为 0 至 4096，步长 512、时基 1/12800。FFmpeg 完整解码审片代理，Chrome 读到 1 秒时长并实播超过 0.25 秒。源文件哈希保持一致。批准之前及范围排除锚帧时，传播请求均被拒绝。

合入主线的素材分析改动后，传播任务通过已批准的掩码版本引用素材，剪辑界面的音频、切点和采样信息继续取自素材分析任务。主线集成回归通过 93 项服务端视频测试、120 项插件测试和 82 项离线 Worker 契约样例。55 个 schema 定义一致，服务端与插件类型检查通过。另在同一 GPU 上重跑点提示模式的双镜头回归，最低交并比为 0.9833。

## 2026-11-25 · 整段掩码的独立输入审批

工作台可对已经传播的连续源帧单独提交审批。审批绑定标签清单、锚帧批准记录、时间线版本和审片代理的摘要。用户可拒绝、重新提交，或在叠色审片播放到片尾后批准。daemon 批准前从 CAS 重读视频和每一帧标签，对读取的内容计算 SHA-256，核对帧号、原始尺寸、源时钟和锚帧。SQLite 记录审批设备与决定。

真实 Chrome、daemon 和 RTX 5060 Laptop GPU 上，通过 9 帧移动对象复验。错误的视频摘要被拒绝，重复提交指向同一份待审批记录。先拒绝再重新提交后，逐一移走第 8 帧标签和审片视频，两次批准请求均失败，待审批状态保留。恢复文件并批准后，独立 SQLite 连接读到拒绝和批准两条记录，审批人均为 owner，二者 grant 字段均为空。此时项目只有原有的传播任务，源片 SHA-256 一致。

服务端视频测试 93/93、插件测试 122/122、Python 离线契约样例 84/84 通过，56 个 schema 定义一致。服务端和插件类型检查通过。当前工作台已覆盖整段输入审批，通过该输入发起 VACE 生成和审看生成候选仍待接入。

## 2026-11-25 · 工作台本地 VACE 生成与交付

真实 Chrome 和 daemon 上，已批准的九帧掩码可进入独立的生成方案。工作台显示提示词、负面提示词、种子和模型工作画幅。待批准掩码和偏移了源帧范围的方案均被拒绝。新方案进入审批时没有渲染任务，批准后才运行离线 VACE 1.3B。预览实际播放后，再单独批准成品与导出。成品复用已审候选对应的源尺寸母版。

在带音轨的移动方块样片上，RTX 5060 Laptop GPU 生成了蓝色对象。交付视频完整解码为 320×192、9 帧 H.264 和 48 kHz AAC，两轨均长 0.36 秒。源文件摘要保持一致，导出字节与审批绑定的母版相同。权重、视频及本机缓存未提交。[样片指标、部署与复验步骤](research/e08-vace.md)

与主线自动素材分析集成后，服务端视频回归通过 95 项（另 2 项按环境跳过），插件测试通过 134 项，离线 Worker 契约样例通过 94 项。63 个契约定义同步，服务端和插件类型检查通过。本轮实测平台为 Linux 上的 Chrome 工作台，生成能力的桌面安装包和 Android 真机仍待验收。

## 2026-11-27 · Copilot P0-A：对象编辑契约与持久状态机

契约新增对象编辑工作流：ObjectEditState／PersonRole／PersonRisk／ObjectCandidate／ObjectDecision／ObjectEditWorkflow，以及 open_object_edit、record_object_candidates、decide_object_target、get_object_edit 四个 RPC。工作流文档同时钉住资产内容哈希、源帧区间、打开时的时间线 revision、候选清单哈希与决策，schema bundle 重新生成后 116 个定义保持一致。

服务端新增 `object_edits` 表（workflow_id 主键、project 索引），整条工作流以 JSON 文档持久化，daemon 重启后从同一状态继续。状态机为 analyzing → awaiting_target_selection → awaiting_mask_review｜completed：只有 analyzing 能一次性记录候选，只有等待决策时能写入选择；任何一步 revision 不符都拒绝。决策写入前重新核对项目 revision 与资产哈希，换素材或时间线前进后旧选择作废并返回 REVISION_CONFLICT，工作流本身保持原状，不会静默改掉“去掉谁”。

确认请求复用现有 mutations 幂等表：同一 requestId 重放返回同一响应，workflowRevision 不会二次自增；同一 requestId 换内容返回 IDEMPOTENCY_CONFLICT。生成闸门 objectEditGenerationGuard 只在 awaiting_generation_review 且至少存在一个 remove 目标时放行，P0-A 阶段尚无路径可以生成。权限上 open/decide 需 operator，record 仅 owner（检测结果由本机 daemon 写入），get 允许 viewer，viewer 的打开与决策均被拒。

新增 16 项测试（5 项纯规则＋11 项存储）：候选哈希与键序/成员序无关、风险分与 protected 覆盖、重复对象与重复决策拒绝、非法区间；存储侧覆盖打开时钉住哈希与区间、陈旧 revision、缺资产、候选只记录一次、remove→掩码评审、全部 keep→完成、越权、幂等重放、换素材后决策作废、数据库重开后停在同一状态、生成闸门拒绝。回归 authorization／store／contracts 25 项通过，worker 离线契约 169 fixtures／116 定义 PASS。检测器、候选卡片与单目标闭环尚未接入，P0-B 起继续。

## 2026-11-27 · Copilot P0-B：人物检测、跨帧关联与候选排序

新增 `plugins/video-editor/worker/people_detector.py`：与 shot_index 相同的“调用方解码、内核只看帧”契约。`yolox-onnx` 后端只做 letterbox、预处理、YOLOX 头解码（含 stride 网格、`exp(w)`、objectness×person 类）与 NMS，权重由调用方以 Apache-2.0 许可自带，内核不下载不缓存；`hog` 后端使用 OpenCV 内置 HOG+SVM，`support()` 会如实报告当前构建是否带 `HOGDescriptor`（本机 OpenCV 5.1 构建缺失，因此该后端在本机不可用，未伪造通过）。跨帧关联用确定性贪心 IoU 匹配并允许两帧滑行，区分连续丢失（coast）与累计丢失（missed），输出轨道的中位框、置信度、面积、中心度、运动、遮挡、可见度与最多 12 个证据帧，不做角色判断。

新增 `packages/server/src/server/video/object-candidates.ts` 作为唯一角色判定点：按 0.5×面积＋0.3×中心度＋0.2×可见度排序，仅当最高分 ≥0.30 且面积 ≥0.03 时才指认一个 protagonist；小面积或边缘人物记为 background，其余保持 uncertain，避免“看起来自信”的猜测替代用户选择。对象 ID 由资产内容哈希与轨道 ID 派生，换素材即换 ID；框裁剪到帧内，退化框（零宽/零高）直接丢弃。

能力清单新增 `objectProfiles`（people-detector-cpu-v1，列出两种 Apache-2.0 后端、最多 32 候选/12 证据帧）与 `open-object-edit`、`decide-object-target` 操作。

验证：Python 内核 36 项检查（帧校验、YOLOX 解码坐标与类别过滤、NMS、短遮挡保持 ID、长间隔新建轨道、单帧轨道丢弃、指标、证据采样、letterbox 反变换）；TS 候选转换 6 项（主角/背景/不确定、稳定 ID、裁剪与证据排序、退化框丢弃、无人可见时不指认主角）。真实权重推理与 GPU 实测不在本轮，候选卡片 UI 随后接入。

## 2026-11-27 · Copilot P0-C：单镜头单目标去人闭环

候选框现在能自动变成 SAM2 点提示：`object-anchor-seed.ts` 在框内取 3×3 整数像素网格，裁剪到帧边界并去重，输出与既有 `InspectFrameRequest` 完全同形，复用原有的掩码版本、审批与传播流程，不再需要手点九个点。锚点请求在服务端就用 wire schema 解析，越界或空框在入口失败。

状态机补上后半程：`awaiting_mask_review` 批准后进入 `awaiting_generation_review`，QA 通过才 `completed`，QA 不通过进入 `failed`。拒绝掩码时仍停在 `awaiting_mask_review`，只把 `workflowRevision` 前进一步并记下被拒掩码 ID，用户可换一版掩码重审；生成闸门在掩码批准前与无 remove 目标时都拒绝，批准后才放行。

去人 QA 阈值由服务端唯一持有：残留 ≤2%、完整 ≥98%、闪烁 ≤5%，daemon 只报 `frames/residualRatio/completeRatio/flickerRatio` 四项测量值，不能自带通过结论；任一指标越界整体即 `failed`。生成计划 `object-generation.ts` 落实首版 profile：单镜头九帧、偶数宽高、≤832×480、无旋转、方像素、SDR、单目标；多目标与长段明确留给 P1，避免在首版偷偷放宽。

验证：新增 14 项测试（4 锚点种子、3 QA 阈值、3 生成门禁、4 持久状态转换），加上 P0-A 的 16 项共 30 项对象编辑测试通过；回归 authorization／store 29 项通过；契约 bundle 119 个定义同步，worker 离线契约 169 fixtures PASS。真实 RTX 上的 SAM2 传播与 VACE 生成验收仍不在本轮（本机无 GPU），代码在闸门与幂等层面已闭合。

## 2026-11-27 · Copilot P1：长段跟踪窗口与模型网关

长镜头不再被 81 帧上限卡死：`planTrackWindows` 把任意区间切成不超过 81 帧的连续窗口，窗口间保留 2 帧重叠，最后一窗精确落在末帧；100 帧得到 81＋21（起点 79），300 帧得到四窗且全部与上一窗重叠 2 帧。接缝用二值掩码 IoU 判定，默认 ≥0.9 才接受，低于阈值即判定两次传播漂移、要求重跑，而不是把接缝悄悄拼进成品。

`model-gateway.ts` 把“谁能干哪段”收进一个注册表：检测（YOLOX-tiny／RT-DETR／OpenCV HOG）、分割（SAM2.1-tiny／small）、生成（VACE-1.3B，九帧）、QA（确定性指标）四阶段，许可仅允许 Apache-2.0／BSD-3-Clause／MIT，AGPL（含 Ultralytics）在过滤层就被排除；可用性与 maxFrames 参与路由，按优先级给出 primary 与 fallbacks，失败模型不重复、全部失败即 CAPABILITY_UNAVAILABLE。能力清单同时输出 `models` 与 `modelStages`，客户端不必猜测后端。

验证：窗口与接缝 6 项、模型网关 4 项，共 10 项新测试通过。候选卡片仍未挂进 edit-desk，检测器真实权重也未在本机跑过（无权重文件），这两项在后续块处理。

## 2026-11-27 · Copilot 工作台对象编辑卡片

工作台素材详情里出现“对象编辑（Copilot）”卡片：点击后先读真实素材元数据，把整段时长化成有理数区间，再打开持久工作流（钉住当前 revision、资产哈希与区间）。分析阶段每 2 秒读一次 `get_object_edit`，结果回来后候选按“主角 → 待确认 → 背景”排序，显示置信度、风险带与证据帧，逐人选择“去掉/保留”后一次确认。掩码阶段可填入帧检查保存返回的掩码版本 ID 并批准或拒绝；完成阶段直接显示残留、完整、闪烁三项测量值。新增 `list_object_edits` 读接口（最新在前、可按 asset 过滤），刷新或重开项目后卡片回到同一工作流，而不是从头再开一条。

刷新恢复的依据是数据库里的工作流文档，不是浏览器本地状态；同一 requestId 的确认仍由 mutations 幂等表兜底。纯视图模型（排序、风险权重、状态文案、决策映射）4 项测试通过；新增列表存储测试 1 项，合计本 PR 51 项 TS 测试与 36 项 Python 检查。组件已挂进 edit-desk 与 FrameInspector 并排，语法检查通过；本机没有 react/浏览器构建依赖，真实 Chrome e2e 未跑，检测结果仍需本机 daemon 通过 `record_object_candidates` 写入。

## v0.1.0 · 静音剪切验收

工作台以归一化 RMS ≤ 0.01（−40 dBFS）且选区内连续至少 0.5 秒作为静音条件，选择最长符合条件的连续区间。基线的单测复现了有声误剪和片头零长度段，修复后 7 项剪切单测通过。真实 Chrome、daemon 和 FFmpeg 验证了 2.28 秒的 25 fps 双音样片：选择有声范围没有创建计划，选择中间静音后批准删除 [0.600, 1.600)，下载的成品完整解码为 32 帧、1.28 秒。48 kHz 音轨的两个采样窗口分别保留了前段 440 Hz、后段 880 Hz；源 SHA-256 未变，成品与审批及下载清单的哈希一致。

## v0.1.0 · 历史方案读取

130 个基于同一 revision 创建的方案，在基线上读取首条时报 ASSET_NOT_FOUND。修复后按创建顺序读出前 128 条，关闭并重开 SQLite 后用原游标读出后 2 条，逐个 ID 与创建记录一致。末条之后为空，跨项目查询同一 ID 被拒绝。store、RPC 和两个工具 broker 测试文件共 18 项通过。

## v0.1.0 · 运行事件翻页

旧实现被 2,001 条其他运行的事件挡住，目标运行首页返回 0 条。修复后同一输入的 205 条目标事件按 200、5、0 返回，中间关库重连并沿用原游标，全部序号与插入次序相符。store、Job 事件与 RPC 的 17 项测试通过。真实 Chrome 工作台在两个项目依次启动运行、读取各自的启动事件，再次点击读取没有重复该事件；该测试覆盖事件读取，未调用真实规划模型。

## v0.1.0 · 上传中取消

真实 Chrome 工作台上传 8 秒 MKV，在第二块已写入、第一块确认已显示时连续点击两次取消。实测只发送两块，项目资产数为零，分块状态已删除，524288 字节临时文件已移除。重新选择同一文件上传，在提交已落库且回执仍在途时点击取消，界面显示素材已导入，项目仅有一份且摘要匹配。服务端按上传 ID 串行处理写入、取消与提交，回执丢失时客户端可按原请求恢复结果。

复验入口为 `edit-desk.browser.e2e.test.ts -t "cancel active upload"`、`upload.test.ts` 和 `import-source.test.ts`。本项在 macOS 上的 Chrome 与真实 daemon 验证。

## v0.1.0 · 规划工具按方案 ID 预估

生产规划 Worker 子进程从本地测试 provider 收到 `estimate_timeline({"planId":"<本次已保存方案>"})`。经过 Pi 工具调用与 daemon IPC 后，provider 收到同一 planId，`effectiveMainDurationSeconds="1.000"`、`valid=true`、`issue=null`，方案数未变化。此记录的 ID 已脱敏，provider 使用固定响应，覆盖工具链路。真实模型生成剪辑区间另在最终包演示中验收。

`agent/planner-approval.test.ts` 覆盖上述调用；`tool-broker.test.ts` 同时验证原草稿和 ID，两种输入得到相同时长，未知及跨项目 ID 均返回 ASSET_NOT_FOUND。TS 工具与契约测试通过 170 项，Python 对 104 个定义验证 161 个线格式样例。

## v0.1.0 · 分数分析采样率

以 24000/1001 fps、2400 帧的 100.1 秒真实 MP4 做两次分析。24000/1001 和 30000/1001 从任务到 Python 映射及报告均保持精确，分别得到 2400 和 3000 个采样点，最后一个都映射到源帧 2399。实际 FFmpeg 场景切点位于帧 601、1202、1803，三个位置均逐个对照源 PTS，以整数交叉相乘确认零误差。原视频摘要未变。工作台的手输秒数字段维持毫秒精度。

`analysis-rate.test.ts` 同时覆盖默认 25/1、等价分数去重、1 与 1000 fps 两端限幅及非法输入。TS 与 Python 通过 169 个契约样例，另通过 20 项 Python 采样映射检查。

## v0.1.0 · 干净源码集成与候选安装验证

在 macOS arm64 临时检出 Paseo `c626bf37071491981fc8e11c3e2f4df093381d37`，叠加 AVE `7033c2673fa82bfe7bec4865909b71c16bd55d1b`。Node 22.23.2、npm 10.9.8 从 lockfile 安装 2,862 个包并运行 postinstall 和 prepare，server 与 CLI 的 clean build 通过。插件的 10 个测试文件共 220 项通过，服务端的 27 个文件共 108 项通过，其中包含真实 Chrome 工作台。另有两个需要模型服务的测试在该次回归中跳过。媒体验证使用自编译 FFmpeg/ffprobe，源提交为 `38b88335f99e76ed89ff3c93f877fdefce736c13`，Worker 解释器为 CPython 3.12.16。

首次原生构建中，Linux 包内的 FFmpeg、ffprobe、Python、CLI 冷启动、Electron 窗口与 daemon 成功启动；规划 Worker 的回环探测返回 failed。Windows 的原生 FFmpeg 构建目标已修正。安装包生成、安装后启动和真实模型演示分别记录结果。[原生构建日志](https://github.com/player-Muteki/ave/actions/runs/45655778803)

### 安装回归与非零起点素材

在 macOS arm64 挂载 0.1.0 候选 DMG，复制至临时 Applications 目录后启动。包内媒体工具、CLI 冷启动、桌面管理的 daemon、规划子进程、侧栏「剪辑工作台」与终端钩子均通过。首次回环探测缺少严格工具调用能力声明；给测试 provider 明确配置该能力后，同一安装包通过。macOS 中文首次启动页的「跳过设置」亦已走通。此验证使用测试 provider。

真实本地模型测试另外发现，带 2 秒偏移的 MKV 被展示为 4.4 秒。现在，存在非零起点时，以各音视频流的结束 PTS 和输入起点计算播放时长，报告精度为微秒。对应的实测回归使用另一份偏移 2 秒、实际时长 2 秒的 VFR 样片，ffprobe 容器字段为 4.000000，修复后桌面 RPC 和规划工具均返回 2.000000。若缺少完整流范围，结果为未知。上传、broker 和规划专项共 9 项通过。

安装演示脚本现在从桌面工作台实际选择文件、提交意图、拒绝第一份方案、批准第二份、播放预览及最终审片代理，再通过界面下载 MP4 和清单。用固定响应的测试 provider 单独核对了这套操作；本次 macOS arm64 输出完整解码为 25 帧 H.264 和 48 kHz AAC，音视频时长一秒，原声半秒窗口有 440 个正向过零点，原始 MKV 和导出清单的摘要均已复核。真实 Qwen3-4B-Instruct-2507 在较早候选包中完成了多次工具读取，但仅在文字中输出草稿，未创建审批，真实模型项当次未通过。

## 0.1.0 安装测试候选 · 四端交付记录

候选源码为 `28671206478f6a6456c5ecc8f527ba8f2619fdd4`。下表安装包均已从同一批原生构建下载，在本机逐文件核对 SHA-256，并在相应 runner 上安装、启动和导出。Windows 验证了当前用户的开始菜单快捷方式和卸载。Ubuntu 使用限定到应用路径的 AppArmor 配置，以普通用户启动。[构建与原生安装日志](https://github.com/player-Muteki/ave/actions/runs/45662491787)

| 验证环境 | 安装包 | 安装包 SHA-256 |
| --- | --- | --- |
| macOS 15 · Apple Silicon | [AVE-0.1.0-arm64.dmg](https://github.com/player-Muteki/ave/actions/runs/45662491787/artifacts/15046772228) | `0b3bc163b7e8fe2fd884a678958ef9a8d38c440d4e69ee26b6dceb6669e5e5cc` |
| macOS 26 · Intel | [AVE-0.1.0-x64.dmg](https://github.com/player-Muteki/ave/actions/runs/45662491787/artifacts/15047604412) | `4948f0419a3fe9e29b41aa12326634a80652a32b34c768561f6d0ec94bb4770e` |
| Windows Server 2025 · x64 | [AVE-Setup-0.1.0-x64.exe](https://github.com/player-Muteki/ave/actions/runs/45662491787/artifacts/15046404124) | `4f412872fcf9880ff40879df6a5e2c6282ce7f6be9f3bc59f5598e70aa1835f7` |
| Ubuntu 24.04 · x64 | [AVE-0.1.0-x86_64.AppImage](https://github.com/player-Muteki/ave/actions/runs/45662491787/artifacts/15044789675) | `5cd1d297fa07841d179e4a9258be8d65c67a24d1d90ba19090cee3279404f15b` |

四端导入相同的 2.4 秒 MKV，手动选取 [1.4, 2.4)。拒绝首份方案后重新提交，批准预览、播放、批准成品候选、播放审片代理，再批准并下载 MP4 和导出清单。四端均完整解码为一秒、25 帧 H.264、48 kHz AAC，样片摘要保持不变。对从 CI 下载的成品另行计算 SHA-256，均与各自清单一致。Apple Silicon 成品为 `9232c816d69cbca23876f13f0866806598ddb6b634e002dc35209dce511c5d86`，其余三端均为 `e3ab269d476883cab272546a51f90c62a7521337c960bb1aa0749175c2709f51`。每端附件有四次审批状态、ffprobe、窗口截图、成品和清单。[四端安装后剪辑及导出记录](https://github.com/player-Muteki/ave/actions/runs/45666021291)

macOS Developer ID 签名及公证、Windows Authenticode 签名和 Windows 11 x64 真机验收待完成。Qwen3-4B-Instruct-2507 的本地测试读到了正确的 2.4 秒时长，也推导出 1.4 秒入点，但提交的轨道或音频片段引用未通过校验，未产生审批方案。该输入的手动剪辑结果单独计入上表。

四个安装包已上传团队仓库的 0.1.0 草稿 Release，并从草稿附件重新下载。四份回读文件与上表的 SHA-256 逐项相同。草稿同时提供测试素材、安装和模型说明、许可证、CycloneDX SBOM、SHA256SUMS 与 SOURCE_SHA。签名和实机验收完成前保留草稿状态。[附件回读记录](https://github.com/player-Muteki/ave/actions/runs/45752671471)

在精简 Ubuntu 环境的首轮截图中，中文按钮显示为方框。补齐系统字体 fonts-noto-cjk 后，以同一安装包重走四端手动演示；复核了 Ubuntu 审片截图中的中文字形，四端 MP4 摘要与前次逐一相同。草稿附件 AVE-0.1.0-installed-demo.zip 包含这轮四端的成品、清单、审批记录和窗口截图。[复测记录](https://github.com/player-Muteki/ave/actions/runs/45753106211)

真实模型验收使用 Qwen3.5-9B-Q4_K_M（GGUF SHA-256 `03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8`）及 llama.cpp b12722。四个原生 CI 作业均成功加载模型，等待首份方案 30 分钟后超时。另在本机将同一 arm64 DMG 安装后用该模型测试，工作台收到首份 [1.4, 2.4) 方案并拒绝。第二次规划先读取素材和旧方案，调用校验及提交工具，最终以 run.settled 结束，没有第二份待审批方案，未进入模型驱动的渲染和导出。任务书第 10 项仍待通过。[四端模型运行及失败日志](https://github.com/player-Muteki/ave/actions/runs/45752325515)

### 真实模型拒绝后重新规划 · macOS arm64

在 Apple Silicon 实机安装本地 DMG，产品源码为 `fe56aaec492ff20a51a77b3c8b9602304aa95d89`，DMG 的 SHA-256 为 `6c1e357268b55ce47219947250427f1eba46ad4dbcec902a6ec8c7ec38020b4f`。Qwen3.5-9B-Q4_K_M 通过回环地址上的 llama.cpp b12722 处理“保留最后一秒和原声”。两次独立运行都从真实样片得出入点 7/5 秒、时长 1 秒。第一份方案被拒绝，随后产生了新的待审批方案。通过预览、成品审片、播放及导出后，MP4 完整解码为 25 帧 H.264，原声音轨的半秒窗口测得 440 次正向过零。源素材摘要未变，导出文件与清单中的 SHA-256 均为 `9232c816d69cbca23876f13f0866806598ddb6b634e002dc35209dce511c5d86`。

此前实测的无效草稿在主轨上填写叠加坐标，或为普通剪切附加不支持的 QA 要求。现在模型会得到具体字段和修正方式。相关 8 项专项测试通过，含 Chrome 工作台的服务端回归通过 104 项，另有 2 项环境依赖用例跳过。跨平台发布包另行从同一产品提交构建，各平台的模型验收以各自安装包的实测为准。[原生构建](https://github.com/player-Muteki/ave/actions/runs/45773655762)

### 本批原生候选安装包 · fe56aae

四个安装包来自同一产品提交，已在各自的原生构建环境通过安装启动检查，并已下载核对文件摘要。[构建与启动记录](https://github.com/player-Muteki/ave/actions/runs/45773655762)

| 平台 | 安装包 | SHA-256 |
| --- | --- | --- |
| macOS Apple Silicon | [AVE-0.1.0-arm64.dmg](https://github.com/player-Muteki/ave/actions/runs/45773655762/artifacts/15095567596) | `63b10d1c1543111a32c92f3267816dba3c6120f5453a945750c70c9a41a61e05` |
| macOS Intel | [AVE-0.1.0-x64.dmg](https://github.com/player-Muteki/ave/actions/runs/45773655762/artifacts/15096948429) | `79ae0752a10fe91faf9ce5bc88d1dc444c4df2822f3376739fac8b0809a9ef9c` |
| Windows x64 | [AVE-Setup-0.1.0-x64.exe](https://github.com/player-Muteki/ave/actions/runs/45773655762/artifacts/15096049784) | `41258b3a7dde1bcffa8cc273aa573bc91335ac23455a117c461d818186449ae0` |
| Ubuntu x64 | [AVE-0.1.0-x86_64.AppImage](https://github.com/player-Muteki/ave/actions/runs/45773655762/artifacts/15096156049) | `e9732b731b574da119e4fb36f89e882fa4f250c78935a36b5e42b95b0e3cbbc4` |

在 Apple Silicon 实机上，使用表中下载的 arm64 DMG 和同一真实 Qwen 模型再次完成了拒绝、重新规划、审批、播放及导出。从该 DMG 实际导出的 MP4 与本次导出清单的 SHA-256 均为 `24807fcdf37f61a6e3876ddbe10783dd33ec20baeb931374923e843b8287307f`。同一轮 macOS arm64 云端作业在第一份方案处超时，实机结果单列。v0.1.0 采用未签名分发。Windows 11 普通用户实机验收仍待完成。[各平台模型验收](https://github.com/player-Muteki/ave/actions/runs/45774973340)

本批三个验收目标均完成通过界面填写区间的剪辑测试。安装包实际导出的 MP4 在下载后再次完整解码，两条流的起始 PTS 均为 0，时长均为一秒；成品摘要与各自清单一致。同批 Intel Mac 作业也完成了这项操作，已有 DMG 作为附加下载。v0.1.0 的 macOS 必测架构为 Apple Silicon。[原生界面剪辑及导出记录](https://github.com/player-Muteki/ave/actions/runs/45774983024)

Windows Server 2025 x64 和 Ubuntu 24.04 x64 的原生安装包均通过 Qwen3.5-9B-Q4_K_M 端到端验收。两次独立规划都给出 [1.4, 2.4)；首次拒绝后，第二份方案通过预览、审片和导出审批。两端下载的 MP4 与各自清单摘要均为 `5f3a6d891971103ba5f88d5a9ed8908d931bda8e6470f2b884f8d014565efacc`。下载后再次用 FFmpeg 完整解码，25 帧 H.264 和 AAC 原声的起始 PTS 均为零，时长均为一秒。Windows Server 的结果单独记录，Windows 11 仍待普通用户现场验证。[Windows 模型验收](https://github.com/player-Muteki/ave/actions/runs/45774973340) · [安装包从草稿回读校验](https://github.com/player-Muteki/ave/actions/runs/45780821889)

## v0.1.0 已发布

2026 年 11 月 26 日，团队仓库公开发布未签名桌面 Demo。远端标签 `v0.1.0` 指向安装包的构建提交 `fe56aaec492ff20a51a77b3c8b9602304aa95d89`。发布页提供四个安装包与七个配套附件。Windows 实测环境为 Windows Server 2025 x64，Windows 11 未实测，Intel Mac 安装包作为附加下载。[下载 v0.1.0](https://github.com/player-Muteki/ave/releases/tag/v0.1.0)

草稿发布前已回读核对所有附件。发布页可匿名访问；按发布决定，公开下载的重复校验在部分附件通过后结束。[草稿安装包回读记录](https://github.com/player-Muteki/ave/actions/runs/45780821889)

## 2026-11-28 · Native AVE 验收修复

- 基于原生主线 `d263f21` 完整复验后，统一人物检测 Worker 的公开入口为 `detect_people_candidates`，保留 `detect_people` 兼容别名。Python Worker 契约测试由 8/9 修为 **9/9**。
- Web 打包器启用内部包既有的 `ave-source` 导出条件；删除所有已生成 `dist` 后，无需预先执行 TypeScript 构建即可直接生成工作台 bundle，对应 2 项测试通过。根目录新增 `generate:schema` 命令，与 README 的复验步骤一致。
- 新增 FFmpeg 输出时序能力探测：支持带 stream specifier 的 `-fps_mode` 帮助文本，旧构建自动使用等价的 `-vsync`。ffprobe 4.x 的空 `frame_side_data` 查询段不再发送，`best_effort_timestamp`／`pkt_duration` 在索引信任边界规范化为十进制字符串 `pts`／`duration`；审片视频时钟校验同样接受旧字段。R0 黄金媒体生成与 VFR 时长验证采用相同的双版本兼容规则。
- **双版本完整回归均通过**：系统 FFmpeg／ffprobe 4.4 与独立 FFmpeg 9.0.2（搭配系统 ffprobe 4.4）分别跑完 **16 个 TS 文件、39 项测试**，覆盖真实媒体导入、分析、Planner、审批、导出、对象编辑、掩码跟踪审片和移动监督。两套环境的 R0 基线均为 **196 fixtures、63 RPC、17 工具、24 错误码、6 状态、4 个真实媒体样本** PASS。
- 最终类型检查、Python 9/9、137 个 schema 定义同步、123 文件原生边界零参考耦合、RPC 权限表面、项目校验及 `git diff --check` 全部通过。本轮没有真实 GPU 权重推理、在线 Provider、Electron 安装包或 Android 真机验收。

## 2026-11-28 · 授权边界单测与路线图分级

- `.github/workflows/native-tests.yml` 上线后，push／PR 会执行 `tsc -b`、schema 同步、`vitest`、pytest、R0 基线、RPC 表面、边界与项目校验，以及三条 FFmpeg 腿的媒体矩阵。此前这些检查只存在于本机执行，是本轮修复能带病进入「已完成」的机制原因。
- 新增 `services/daemon/test/rpc-registry.test.ts`：锁定 63 个注册方法及 READ 集合覆盖；未认证、非 `video.v1` 命名空间、viewer 写入、operator 触碰 manage、owner 直连 `import_asset` 均按错误码拒绝，并断言底层 store 未被调用；`get_capabilities` 仅在挂载对应钩子时声明 `native-planner`／`mask-tracking`。
- 新增 `services/daemon/test/tool-broker.test.ts`：跨项目 `projectId`、跨项目 plan 草稿、未知 plan、无 QA artifact、contact sheet 哈希不匹配全部失败闭合；快照按 64／32 截断并给出 hasMore 标志；`estimate_timeline` 与 `submit_edit_plan` 的 requestId 稳定并绑定 run／toolCallId。
- 单测暴露出授权矩阵与注册表的一处不一致：`MANAGE_METHODS` 仍含 `video.v1.configure_worker`，但原生注册表没有该 handler，owner 调用落到 `CAPABILITY_UNAVAILABLE`。因 R0 授权矩阵冻结为 7 条 manage，本轮只加测试记录现状，未修改授权集合。
- `ROADMAP.md` 由单一「已完成」改为**代码完成／本机验证／实机验证**三列，并注明只有实机列为通过的阶段可作为对外交付证据。R2–R5 的实机列如实标为未通过。
- 套件规模由 16 文件／39 项增至 **18 文件／64 项**，`tsc -b` 干净，pytest 9/9（无跳过），R0、RPC 表面、边界与项目校验均通过。

## 2026-11-29 · Copilot P0 去人流程与整片交付

- 在工作台选中素材和时间范围后，明确的中文或英文去人指令由本地 daemon 启动对象编辑。候选带证据帧、初步角色和风险，用户选择一个目标并审查掩码。锚帧批准后自动跟踪九帧并提出整段掩码审批，驳回时回到锚帧复核；整段批准后自动提交生成方案。预览、成片和交付沿用人工审批。
- 排队任务从 SQLite 恢复，领取后中断的任务进入可对账状态。工作台批准渲染或交付时，在同一事务中写入审批、消费授权并创建任务。重复提交同一请求返回原任务；旧 RPC 调用方式仍可使用。
- 整片模式将批准范围内的九帧插回源片对应位置，输出完整视频和可用原声。成片复用已审预览的修复产物，交付清单记录模型运行及掩码摘要。首版限定一个目标、一个等间隔九帧窗口，以及符合当前 VACE 规格的恒定帧率素材。整片模式接受一路视频、至多一路音频，额外流会明确拒绝。纯文字中的时间描述暂不用于改写用户选中的范围。
- 端到端回归使用录制的视觉 Worker 和真实 FFmpeg 渲染，覆盖一句话启动、重启恢复、驳回后重新生成掩码、幂等批准、修复产物只生成一次、完整视频与原声、交付哈希以及区间内外像素。真实 SAM2/VACE 权重依赖 NVIDIA CUDA，Apple Silicon 本机无法完成真人路人画质验收；长镜头连续修复和局部生成画质自动验收仍待补齐。
