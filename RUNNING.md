# 在本机运行 AVE

架构以 [README.md](README.md) 和 [ARCHITECTURE.svg](ARCHITECTURE.svg) 为准。以下命令在仓库根目录运行，以 Linux 为例。

## 第一次启动

使用 Node.js 22.19 或更高版本、npm、Git、Python 3.12、curl 和本机编译工具。Linux 需要支持 Landlock 的内核。FFmpeg 要用到 NASM、pkg-config、x264、x265、VPX、MP3 LAME、dav1d、Opus、zlib、bzip2 和 LZMA 开发包。Ubuntu 软件包名见 [CI](.github/workflows/native-tests.yml)。

Linux 原生 FilmCraft 会在启动窗口时加载 X11 输入库和图形驱动。从源码运行时，请一并安装 `libx11-xcb1`、`libxcursor1`、`libxi6`、`libxkbcommon-x11-0`、`libvulkan1` 和 `libegl1`，并确保 Vulkan 或 EGL 有可用的驱动。无独立显卡的 Ubuntu 测试机可使用 `mesa-vulkan-drivers` 和 `libgl1-mesa-dri`。用包管理器安装生成的 `.deb` 时会解析这些运行依赖。

```sh
npm ci --no-audit --no-fund
npm run references
npm run engines -- --jobs 2
python3 scripts/prepare_engines.py --verify
npm start
```

- [参考锁文件](research/upstream.json) 记录仓库、标签和完整提交。`npm run references` 只克隆缺失的副本并验证已有目录。SAM 2 和 SAM 3 没有稳定标签，分别使用明确标注的提交快照。`python3 scripts/bootstrap_references.py --latest` 联网核对版本，不修改锁文件。
- Pi SDK 的 8 个运行时包已纳入 [`third_party/pi`](third_party/pi/UPSTREAM.md)，不需要单独克隆。`npm run build:pi` 先构建 SDK 和当前平台原生模块，`npm run test:pi` 跑 SDK 测试，`npm run pack:pi` 生成 tarball 并在临时工程验证安装。修改 SDK 版本时使用 `npm run pi:version -- 1.10.0-ave.2`，不要直接编辑 lockfile。
- 引擎位于 `.tools/`。可用 `AVE_ENGINE_DIR` 指向同样布局的独立目录。首次构建需要联网，后续启动无需重编引擎。准备引擎时会安装锁定的 Electron 运行时。也可单独运行 `npm run engines -- --only electron`，或用 `AVE_ELECTRON_ARCHIVE` 指定当前平台的官方压缩包，按已锁定的 Electron 校验表核对 SHA-256 后安装。
- 工作站资料默认在 `~/.ave`。用 `AVE_HOME` 切换资料目录。备份时先退出工作站，整体复制该目录。系统凭据单独保存，切换目录后可能需要重新登录。
- 桌面会启动 Daemon。若要无头运行，使用 `npm run daemon -- serve`。同一资料目录只能由一个 Daemon 持有。运行登录、密钥管理命令前先退出该目录的桌面工作站。

## 从原片到成片

1. 新建项目并选择画幅和帧率，点「导入」或拖入素材。Daemon 将素材复制到本地内容库，预留素材、渲染和模型临时文件所需磁盘空间。单张 HEIC、HEIF、AVIF 以及带相机方向等 EXIF 信息的照片保留原件，以全分辨率 16 位 PNG 供精剪、代理生成和模型回看。分块照片会先拼合再按显示方向旋转。多帧相册动画请先转为视频。导入视频后可直接拖入 UTF-8 格式的 `.srt` 或 `.vtt`。每个文件通过 FilmCraft 导入为一条字幕轨，可以整轨撤销。
2. 在「工作站设置」里进入「模型与登录」。浏览器登录 ChatGPT，或使用设备码。本机回调端口 1455 已占用时，改用设备码。关闭设置页后可以重新打开并取消登录。无头环境在本机交互终端运行 `npm run daemon -- login`，加 `--browser` 可走浏览器流程。用 `npm run daemon -- logout` 退出。不要把登录回调、验证码或密钥粘进聊天。
3. 在「只出方案」里让模型先看片，例如「找出说话人换气和镜头晃动的位置，列出帧号，先给我两个方案」。要动手剪时选择能看图的模型，切到「直接动手」，要求「按第二个方案剪，回看各切点两侧，并检查字幕遮挡和声音衔接」。新的编辑要求可以在运行中补充。
4. 展开对话中的工具轨迹和自审拼图。帧号从零计数，`[start, end)` 包含起点并排除终点。点击当前版本的自审帧号可定位到成片。局部预览只覆盖标出的帧区间，桌面和有操作权的手机端都能点「渲染全片」检查整个序列。预览或代理文件缺失时点击重试，工作站会校验缓存并重新生成缺失的文件。AI 尚未看完的改动在重启和分支后仍需回看，打回的镜头需要实际精修和原位置复查。人工可以直接接手。
5. 使用「对比」拖动分界线对照原片。新建分支可保留另一种剪法。用 `Ctrl/Cmd+2` 进精剪，`Ctrl/Cmd+S` 保存，`Ctrl/Cmd+1` 返回。`Ctrl/Cmd+Enter` 在精剪时开关对话。切换视图会暂停并同步播放头、选区与工程。大素材可选择原生 FilmCraft 窗口，Windows 当前使用嵌入式精剪。
6. 采纳与批准导出是两个动作。在导出对话框选格式和可选的响度目标。默认导出整片，也可展开「帧范围」输入起始帧与结束帧，界面包含首尾两帧。H.264 和 HEVC 可设置编码质量。核对版本和范围后审批。选择「单帧 · PNG」时默认取桌面播放头所在帧，支持 8 位或 16 位原尺寸输出，保留可见字幕。视频预览与导出默认嵌入可见字幕。有字幕的工程可在导出时改选无字幕版，审批摘要会标明选择。还可选择另存首条字幕轨为 SRT 或 VTT，时间码以导出起点为零。若所选区间内没有字幕或时间码复查失败，整个任务会停止交付。在后台任务查看 FFmpeg 全流解码报告，分别点「保存成片」和「保存字幕」。手机操作员也能将字幕单独保存到文件夹。有声音的文件会单独测量首条音轨的综合响度（LUFS）和真峰值（dBTP），可对照目标检查编码结果。过短或静音的音轨可能没有有效的综合响度。H.264 等有损编码可能改变像素。保护区一致性检查发生在有损编码之前。

有未结束的任务、待批请求或手机连接时，可以选择「最小化并继续」。工作站主机应保持唤醒。桌面页面意外重载时，只要 Daemon 仍在运行，就能重新连接精剪会话。内嵌精剪会恢复到上次保存的位置，未保存操作可能丢失。服务异常退出后，本地渲染可重新排队，已经提交到外部的任务需要先核对服务商处理结果，避免重复计费。

### 交换时间线、单独交付字幕和调色表

在「导出」的格式菜单中选择时间线交换、标记 CSV 或独立字幕。每次导出单独审批，审批记录绑定分支、版本和参数。打开「后台任务」查看文件检查结果，并展开「转换提示」核对接收端可能丢失的效果、轨道或标记。

- EDL、Final Cut Pro 7 XML、FCPXML、OTIO、AAF 和 OMF 只交付时间线及媒体引用。将交换文件放进 `edits/` 文件夹，相邻的 `media/` 文件夹用于接收端的源素材。也可在接收端手动重连。重名文件会有重命名提示。相机照片等经过格式转换的素材需要重连到等效的编辑文件。
- 字幕轨从 1 开始编号。独立字幕支持 SRT、VTT、TTML、DFXP、STL、SCC 和 MCC。SRT、VTT 会再经 FFmpeg 解码并核对时间码。广播字幕格式受帧率和字符集约束，交付前应在接收端检查。
- 可在「直接动手」中要求 Pi 导出指定素材箱条目的 ALE 或 FilmCraft 工程副本、图形模板 FCGT、查找表或已调色片段的 CUBE。Pi 只接收命令参数，不接受本机路径。文档按格式检查结构，单份上限为 32 MiB。手机操作员能下载获批文件，工程副本只能在工作站保存。
- Pi 的脚本和文案位于每个分支独立的虚拟 `/work`，剪辑技能通过 `/skills` 只读加载。使用云端模型时，提示词、素材名称、对话和模型主动查看的画面、文字等内容会发往选中的模型提供商。处理敏感素材前先核对模型配置。

## 其他模型入口

- API 密钥仅由本机 CLI 从标准输入读取，例如 `密钥管理器的输出命令 | npm run daemon -- key openai`。提供商标识可用 `openai`、`anthropic`、`google`。移除某项用 `npm run daemon -- key-forget openai`。请先解锁系统安全凭据库。长凭据会加密分段存入同一凭据库，备份工作站目录不包含这些凭据。
- 本地对话模型需要兼容 OpenAI Chat Completions。设置 `AVE_LOCAL_MODEL` 和 `AVE_LOCAL_URL` 后启动，默认地址为 `http://127.0.0.1:11434/v1`。仅支持本机回环地址。确认模型接受图片后再设 `AVE_LOCAL_VISION=1`。云端对话模型会接收任务需要的文本、工具结果和观察帧。
- 「工作站默认模型」也用于手机发起的请求。桌面对话栏可单次覆盖。若只允许本地处理，请将工作站默认和桌面选择都设为本机模型，避免使用自动选模或批准云端 Worker。指定模型不可用时会停止该请求。
- Pi 的文件和脚本工具使用分支隔离的工作区。可写脚本计算动画参数、准备字幕或组织批量命令。原片和工程不挂载到脚本环境。可按需加载[镜头回看](services/daemon/skills/shot-review/SKILL.md)和[叙事剪辑](services/daemon/skills/story-cut/SKILL.md)。

## 按需开启本地 Worker

普通导入、精剪、渲染和编码不需要 Python 模型。先从 CPU 转写开始，使用独立环境。

```sh
python3 -m venv .tools/worker
.tools/worker/bin/python -m pip install 'services/media-worker[asr]'
python3 scripts/prepare_models.py whisper
export AVE_WORKER_PYTHON="$PWD/.tools/worker/bin/python"
export AVE_ASR_MODEL="$PWD/.tools/models/whisper"
npm start
```

选择需要的组合安装相应 extra。运行 `python3 scripts/prepare_models.py sam2 demucs vace` 可准备其余三组文件。加 `--verify` 只检查已有文件，加 `--modelscope` 可从锁定的 ModelScope 镜像取 VACE。下载和推理请分开运行。

| 功能 | Python extra | 启动前设置的环境变量 |
| --- | --- | --- |
| Whisper 词级转写及手机语音 | `asr` | `AVE_ASR_MODEL=$PWD/.tools/models/whisper`，默认 CPU |
| Whisper 可选 CUDA 转写 | `asr-cuda` | 同一模型目录，另设 `AVE_ASR_DEVICE=cuda`，需要兼容的 CUDA、cuBLAS 和 cuDNN |
| HDemucs 人声和伴奏分离 | `audio` | `AVE_DEMUCS_MODEL=$PWD/.tools/models/demucs/hdemucs_high_trained.pt` |
| SAM 2.1 分割跟踪 | `gpu` | `AVE_SAM2_WEIGHTS=$PWD/.tools/models/sam2/sam2.1_hiera_tiny.pt` |
| Wan VACE 局部编辑及重光 | `gpu` | `AVE_VACE_MODEL=$PWD/.tools/models/vace` |

GPU 处理需要兼容的 CUDA、PyTorch 和显存余量。SAM 还要有锁定的 `references/sam2-upstream`。使用安装包时可用 `AVE_SAM2_SOURCE` 指向该目录的绝对路径。权重、Python 环境和参考仓库不随安装包分发。Pixelweave 仍在开发。`pixelweave` 工具仅支持 `operation=capabilities`，目前会报告不可用。

- 已完成的视觉任务可以用 `vision_gen` 的 `inspect` 按原片帧号查看跟踪掩码、逐帧边界和像素数，或比较修改前后的同一组画面。此检查不重新运行推理，也不改动工程。遮挡时要结合相邻帧确认空掩码是否合理。
- 单独一份 VACE 权重约 18 GiB。处理实拍素材时还要保留逐帧解码、掩码、候选和合成所需的临时空间。先在短区间完成实测。无需一次处理整个原片。
- Daemon 根据系统可用内存、Linux cgroup v2 的各级限额和内存压力决定是否启动或中止本地推理与媒体渲染。渲染启动前会根据所选区间内各视频轨的原始尺寸和输出画幅估算内存。代理和局部预览仍需解码原片。CUDA 转写、分割和生成共用串行执行槽，并在运行时监测剩余显存。生成模型按可用显存选取窗口，长镜头可跨窗口。资源不足时先关闭其他重型任务。操作系统和其他程序也能随时申请内存。
- 运行表中模型要设置相应的环境变量。工作站显示已配置仅表示有执行入口，实际任务及产物校验成功后才能确认可用。

### 自托管云端 Worker

设置 `AVE_CLOUD_WORKERS` 为仓库外一个 JSON 文件的绝对路径。以下是格式示例，地址需要换成你控制的 HTTPS 端点。

```json
[
  {
    "id": "studio-asr",
    "label": "远端语音转写",
    "revision": "asr-1",
    "tasks": ["transcribe"],
    "endpoint": "https://worker.example.org/transcribe",
    "cost": "按音频时长计费"
  }
]
```

本机 CLI 从标准输入执行 `npm run daemon -- worker-key studio-asr` 写入密钥。用 `npm run daemon -- worker-forget studio-asr` 删除。密钥与资料目录、Worker 标识和端点绑定，切换配置前可先删除旧密钥。发送前必须审批，确认服务商、费用和素材范围。接口为 HTTPS multipart POST，含 `manifest` 及必要的 WAV、RGB 或掩码文件。输入清单和响应格式见[适配器](services/daemon/src/cloud-workers.ts)，上传和响应验证示例见[契约测试](services/daemon/test/cloud-worker.test.ts)。

## 手机审片与中继

1. 桌面「手机与设备」里允许局域网连接，默认 TCP 4318。可通过 `AVE_PORT` 指定端口，`AVE_HOST_NAME` 区分多台工作站。请只对可信网络开放局域网监听。
2. 在安卓手机上安装由 [Expo 项目](apps/mobile/app.config.ts) 构建的客户端。开发时在 `apps/mobile` 运行 `npx expo run:android`。在根目录运行 `npm run mobile` 可单独启动 Metro。
3. 选择 `viewer` 只读审片或 `operator` 指挥与审批，扫码或粘贴一次性配对码。操作员可通过 AI 读取项目绑定目录中的素材、写入新文件、插话和审批导出。仅向可信设备授予此角色。有效期两分钟，生成新码后旧码失效。可在桌面吊销设备。无头主机可在交互终端运行 `npm run daemon -- serve --lan --pair operator`。不要把配对码放入日志。
4. 选择项目后按需加载代理与自审拼图。「原片代理」保留可变帧率视频的时间戳。照片使用静态 JPEG，切回成片时保留当前播放头。纯音频时间线可切换到对应音频片段。手机语音转写使用本机工作站的转写能力。断线重连时补齐事件。重新下载时会检查本地已有分片并续传，保存成片前校验整个文件的哈希。
5. 拍摄或从相册补传时请留在该项目页。网络中断或工作站重启后，当前上传会自动重连，从工作站确认的偏移量继续，并重新计算已发送部分的哈希。最后的回执丢失时，工作站按设备、上传编号和文件哈希确认同一次提交。未完成上传从最后一块起保留 24 小时，回执从提交起保留 24 小时。离开项目页或点取消会停止等待，吊销设备后工作站会清理它的未完成上传与回执。
6. 锁屏提醒需在构建前配置 `AVE_EAS_PROJECT_ID` 及 Android 推送服务，可用 `AVE_ANDROID_GOOGLE_SERVICES` 指向外部配置文件。在手机开启提醒，并在桌面按项目控制通知。推送载荷由设备解密，锁屏可以显示项目名和等待事项。

跨网可部署 [Rust 中继](services/relay/Cargo.toml)。用 `cargo run --locked --release --manifest-path services/relay/Cargo.toml` 启动，默认监听 `127.0.0.1:4319`，可用 `AVE_RELAY_LISTEN` 修改。反向代理提供有效 TLS 并转发 WebSocket Upgrade，保留 `/host/`、`/join/` 路径，避免记录连接地址。桌面或无头工作站启动前设置 `AVE_RELAY=wss://relay.example.org`，地址中不要带路径、查询或凭据。工作站主动建立出站连接，通信双方通过 Noise 加密，中继转发密文。

## 验收与打包

Android 本地试用包可在 macOS 或 Linux 上从仓库根目录构建。准备 JDK 17、Android SDK（预生成后的 Gradle 配置指定 SDK、构建工具和 NDK 版本），设置 `JAVA_HOME` 与 `ANDROID_HOME`，安装锁定的 npm 依赖后运行 `npm run package:android`。生成的 `dist/release/AVE-<版本>-android-preview.apk` 内含应用资源，可直接安装到手机或模拟器，无需启动 Metro。该包使用 Expo 模板的测试签名，供本地安装和联调。

```sh
npm run check
npm run test:pi
npm run pack:pi
python3 -m unittest discover -s scripts -p 'test_*.py'
cargo test --locked --manifest-path services/relay/Cargo.toml
npm run test:desktop
npm run export -w @ave/mobile -- --max-workers 2
npm run package
```

Linux 可在独立的 Xvfb 显示下分别验收原生 FilmCraft 和内嵌精剪。第二条命令还使用 JWM 测试窗口最小化和恢复。

```sh
AVE_TEST_NATIVE=1 xvfb-run -a -s "-screen 0 1600x1000x24 -nolisten tcp" node_modules/.bin/vitest run services/daemon/test/native.test.ts
AVE_SMOKE_CRASH=1 bash scripts/helpers/desktop-x11.sh
```

用 `python3 -I -B scripts/check_keyring.py` 可在隔离的 Secret Service 下测试凭据生命周期。默认单元测试不会自动下载模型。真实设备、GPU、在线账号、推送及发行签名需单独验收。桌面包产物在 `dist/release/`，各平台构建和校验见[安装包流程](.github/workflows/native-installers.yml)。
