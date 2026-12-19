# 在本机运行 AVE

当前版本只运行原生 `.ave` 工程和协议 v4，不需要、也不会启动 FilmCraft。旧 `.fcproj` 不会被打开、转换、迁移或恢复；请在最后一个兼容版本自行导出和备份。架构与当前边界见 [README](README.md)，验收证据见[收口记录](research/closeout-plan.md)。以下命令在仓库根目录运行，以 Linux 为例。

## 第一次启动

需要 Node.js 22.19+、npm、Python 3.12 和本机编译工具。Linux 的媒体子进程使用 Landlock 隔离。FFmpeg 构建所需的 NASM、pkg-config、x264、x265、VPX、MP3 LAME、dav1d、Opus、zlib、bzip2、LZMA、FreeType 和 HarfBuzz 依赖见 [CI](.github/workflows/native-tests.yml)。

```sh
npm ci --no-audit --no-fund
npm run engines -- --jobs 2
python3 scripts/prepare_engines.py --verify
npm start
```

- [engines.json](research/engines.json) 只锁定 FFmpeg。[prepare_engines.py](scripts/prepare_engines.py) 只准备 Electron、FFmpeg/ffprobe 和 `ave-guard`。首次准备可能联网或编译，之后可使用已有 `.tools/`；可用 `AVE_ENGINE_DIR` 指向相同布局的独立目录。
- Pi SDK 的 8 个运行时包已纳入 [third_party/pi](third_party/pi/UPSTREAM.md)，版本事实源是 [source.json](third_party/pi/source.json)。`npm start` 会先执行 Pi 构建、TypeScript 检查、Web 构建和原生 bundle 门禁。
- 工作站资料默认位于 `~/.ave`，可用 `AVE_HOME` 切换。同一资料目录同时只能由一个 Daemon 持有写锁。系统凭据另存于系统安全存储，不包含在资料目录备份中。
- 桌面会启动 Daemon。无头运行使用 `npm run daemon -- serve`。支持的 CLI 命令只有 `serve`、`login`、`logout`、`key` 和 `key-forget`；没有旧 Worker 或旧工程命令。

## 从原片到原生工程

1. 在「新建原生 .ave 工程」中选择或拖入媒体，填写名称、画幅、帧率和音频采样率。桌面主进程以只读、有界分块上传；页面和快照不获得宿主路径。Daemon 校验整物 SHA-256、probe 媒体并写入 CAS，原文件不变。
2. 旧工程会按扩展名或内容标记以 `SCHEMA_UNSUPPORTED` 拒绝，改名不能绕过检查。新版没有迁移入口，也不会删除或改写原文件。
3. 在「原生 .ave 工程」中选择项目。字幕面板可拖动字幕，或聚焦后按方向键移动；松手/按键后提交一次 `caption.move`。界面只显示 Daemon 确认的 revision，编辑后旧预览失效，需要重新渲染。
4. 「渲染单帧」和「渲染短片」创建临时预览，不产生导出审批。预览 URL 绑定项目、preview ID 和 revision，桌面按 ≤256 KiB 分块读取并校验每块及整物哈希。
5. 创建候选后，在 Pi 面板选择「只分析」或「编辑候选」。「只分析」零写入；「编辑候选」也只能写指定候选，不能改主线、采纳自己或审批导出。主线移动后先检查冲突，不自动合并。
6. Pi 当前只有 `read`、`bash`、`edit`、`write`、`native_inspect`、`native_edit`。它没有直接的媒体探测、预览渲染、导出或审批工具，因此不得声称已看帧、已听审或已交付。[叙事剪辑](services/daemon/skills/story-cut/SKILL.md) 和[镜头回看](services/daemon/skills/shot-review/SKILL.md) 会明确报告证据缺口。

## 模型与凭据

- 在工作站模型设置中使用浏览器或设备码登录；无头终端可运行 `npm run daemon -- login`，加 `--browser` 使用浏览器流程。用 `npm run daemon -- logout` 退出。不要把验证码、回调或密钥粘进聊天。
- API 密钥只能由本机 CLI 从标准输入读取，例如 `秘密管理器命令 | npm run daemon -- key openai`。支持的提供商标识为 `openai`、`anthropic`、`google`；移除时使用 `key-forget`。
- 本地模型兼容 OpenAI Chat Completions。设置 `AVE_LOCAL_MODEL` 和可选的 `AVE_LOCAL_URL`（默认 `http://127.0.0.1:11434/v1`），仅允许回环地址；确认模型确实接受图片后才设置 `AVE_LOCAL_VISION=1`。
- 真实在线推理尚未完成本轮验收。loopback SDK 测试不代替在线模型证据。使用云模型时，提示词、工具结果和模型主动读取的内容会发往所选提供商。

## 导出、交换文档与下载

1. 在「原生导出」选择 H.264、HEVC、ProRes、PNG、无损参考、WAV 或 FLAC，登记导出请求。登记不会渲染或交付。PNG 必须选择恰好一帧；H.264/HEVC 可设置质量。
2. 桌面 owner 核对项目、revision、范围和参数后批准或拒绝。批准记录持久保存，重放不会再次发布；过期或已终结请求应显式使用新 `requestId`。
3. 只有独立全流解码和 QA 通过的结果才显示「保存到本机」。保存按块校验 revision、分块哈希和整物哈希，先写临时文件再原子发布，不覆盖同名文件。
4. 手机 operator 可申请导出并下载本人已获批的产物；viewer 不能下载。手机不批准导出，也不修改工程。下载同样先暂存、整物校验再发布，失败会清理临时文件。
5. `native.interchange` RPC 提供 OTIO、EDL、CSV、SRT 和 VTT 只读文档输出。它不携带媒体，也不代表旧 XML/AAF/OMF/LUT/工程副本格式已恢复；当前 Web/手机界面不会为未接入的格式显示可用按钮。
6. 便携 `.ave` 模块只保留内部有界流能力。v4 故意没有工程副本 RPC，不提供整文件 Base64 或整文件缓冲。

字幕渲染需要带 `drawtext` 的 FFmpeg 和明确中文字体，不会静默替换字体：

```sh
AVE_ENGINE_DIR=<含 ffmpeg-9.1/bin 与 ave-guard 的目录> \
AVE_TEST_CJK_FONT=/usr/share/fonts/truetype/arphic/uming.ttc \
  npx vitest run services/daemon/test/native-release.test.ts \
  services/daemon/test/native-audio-tail.test.ts \
  services/daemon/test/native-font-coverage.test.ts
```

未设置 `AVE_TEST_CJK_FONT` 时，真实 CJK 正向用例会明确显示为 skipped；缺字负向用例仍必须拒绝。

## 手机与加密中继

1. 桌面「手机与设备」可启用局域网，默认 TCP 4318；可用 `AVE_PORT` 和 `AVE_HOST_NAME` 配置。只在可信网络开放监听。
2. Android 开发客户端见 [Expo 项目](apps/mobile/app.config.ts)。根目录 `npm run mobile` 启动 Metro，或在 `apps/mobile` 使用 Expo 的本机构建流程。
3. 扫码或粘贴一次性配对码，选择 `viewer` 或 `operator`。可随时吊销设备；吊销会关闭连接并使后续下载重新鉴权失败。
4. 手机显示原生项目、修订、候选、冲突和导出状态，不断线补推事件。它不提供旧素材库、旧上传、旧审批或工程编辑入口。
5. 跨网使用 [Rust 中继](services/relay/Cargo.toml)。工作站设置 `AVE_RELAY=wss://relay.example.org` 后主动建立出站连接；Noise 加密由通信双方完成，中继只转发密文。真实 loopback relay 测试不代替公网和真机验收。

## 验证与打包

内存受限时保持串行、小媒体和有限 heap，不要并行跑构建与测试：

```sh
npm run typecheck
npm run generate:schema
python3 scripts/check_native_only.py
python3 scripts/check_native_rpc_surface.py
python3 scripts/check_native_boundaries.py
python3 scripts/check_project.py
NODE_OPTIONS=--max-old-space-size=1024 \
  npx vitest run --maxWorkers=1 --no-file-parallelism
python3 -m unittest discover -s scripts -p 'test_*.py'
cargo test --locked --jobs 2 --manifest-path services/relay/Cargo.toml
npm run build
npm run test:desktop
npm run export -w @ave/mobile -- --max-workers 1
npm run package -- --offline
# Linux：保留本次全新安装树并审计、用包内程序重跑 smoke（目标目录须尚不存在）
staging=".artifacts/ave-installed-$(date +%Y%m%d-%H%M%S)"
npm run package -- --offline --keep-staging "$staging"
python3 scripts/check_native_only.py --package "$staging/opt/ave"
AVE_SMOKE_EXECUTABLE="$PWD/$staging/opt/ave/ave" npm run test:desktop
```

桌面 Chromium 的 resolver 失败 sentinel 必须是 `^NOTFOUND`，不是会成为真实主机名并触发外部 IPv6 probe 的 `~NOTFOUND`。UI smoke 通过不等于网络审计通过；需要时用同一次运行的 fresh strace/netlog 检查全部 `execve`、非 loopback 的 `AF_INET`/`AF_INET6` connect 和 resolver 事件（包内运行另设 `AVE_SMOKE_EXECUTABLE`）：

```sh
timeout 240 strace -f -e trace=execve,connect -s 256 \
  -o .artifacts/desktop-smoke.strace \
  env DISPLAY=:0 AVE_SMOKE_NET_LOG="$PWD/.artifacts/desktop-netlog.json" \
  NODE_OPTIONS=--max-old-space-size=1024 npm run test:desktop
```

旧格式拒绝的专项回归：

```sh
NODE_OPTIONS=--max-old-space-size=1024 \
  npx vitest run services/daemon/test/native-media-upload.test.ts \
  --maxWorkers=1 --no-file-parallelism
```

`npm run test:desktop` 是真实 Electron smoke；`npm run package -- --offline` 会构建安装包并检查当前源码对应的编译产物。`--keep-staging` 保留本次新构建的安装树，目标已存在时拒绝覆盖，避免拿 stale `dist/` 冒充发布证据。开发构建、未签名包、签名包、模拟器和真机必须分别记录。真实 GPU、在线账号、物理 Android、macOS/Windows、签名安装包、干净机器离线安装和长片峰值内存没有证据时，不得写成已通过。
