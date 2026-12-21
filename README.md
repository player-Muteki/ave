# AVE · Agentic Video Editor

AVE 是本地优先的视频编辑工作台。Pi 在隔离候选中提出修改，Daemon 是唯一写者，`.ave` 描述作品，AVE Engine 负责求值、合成和渲染计划。**每一次修改都应当看得见、可撤销；导出必须另行批准并通过独立解码复查。**

[本机运行](RUNNING.md) · [架构图](ARCHITECTURE.svg) · [实施与验收基线](research/implementation-plan.md) · [脱离收口记录](research/closeout-plan.md) · [协作规范](AGENTS.md) · [项目分工](DIVISION.svg)

> **当前产品只使用原生 `.ave` 和协议 v4。** FilmCraft CLI、`.fcproj` 解析/迁移/恢复、v2/v3 注册表与旧客户端回落均已移除。旧格式输入按文件名和内容标记显式拒绝，拒绝不会修改原文件；没有双写或静默兼容路径。

## 当前实现与边界

| 领域 | 已落地且有本机证据 | 不声明的能力 |
| --- | --- | --- |
| 工程与交付 | [v4 注册表](packages/contracts/src/native-rpc.ts) 暴露 46 个方法、[权限矩阵](conformance/v4/access.json) 与 [109 个 Schema 定义](packages/contracts/src/v4.schema.json) 一致。原生链路覆盖创建、编辑、候选、撤销、重启、预览、获批导出和独立解码，见[发布测试](services/daemon/test/native-release.test.ts)。导出开放 H.264、HEVC、ProRes、PNG、无损参考、WAV、FLAC；交换文档开放 OTIO、EDL、CSV、SRT、VTT | LUT 没有原生调色语义，不开放。v4 不提供便携工程副本 RPC；内部 [portable 模块](services/daemon/src/native/portable.ts) 只保留有界流格式能力，不冒充客户端已交付 |
| 旧格式拒绝 | [输入拒绝层](services/daemon/src/native/input.ts) 检查旧扩展名和内容标记；[回归测试](services/daemon/test/native-media-upload.test.ts) 覆盖改名伪装、直接登记和建工程，并核对原文件字节及 SHA-256 不变 | 不打开、编辑、迁移、恢复或备份旧工程，不启动旧进程，不删除用户原件 |
| 创作与版本 | [Pi 会话](services/daemon/src/pi/assistant.ts) 只服务原生候选。[原生工具](services/daemon/src/pi/native-tools.ts) 提供 `read`、`bash`、`edit`、`write`、`native_inspect`、`native_edit`、`native_pixelweave`；plan 模式只读，编辑只写分配的候选，检查点可跨重启恢复。Pixelweave 的 observe/prepare/convert/render 经 Daemon 中介，Pi 不能 commit、采纳或审批 | 真实在线模型推理尚未验证。当前 Pi 工具不直接提供媒体探测、预览渲染、导出或审批，Skills 明确要求报告证据缺口 |
| Desktop / Web | [原生工作台](apps/web/src/native-app.jsx) 从媒体创建工程、按 revision 预览、申请导出；[精修面板](apps/web/src/native-pixelweave.jsx) 显式完成 observe、owner prepare/commit、convert/render 和候选 PNG 图层放置；[侧栏会话](apps/web/src/cut/daemon-session.js) 提交同一套类型化操作，字幕手调使用 Daemon 确认版本。桌面预览按 ≤256 KiB 分块流式读取并校验 revision 与哈希 | 开发版与最终 deb 均已覆盖完整精修工具链与重启，标准原生工作流也已在最终 deb 重跑；其他平台、签名安装包和干净机器安装尚未验证，不能把数据层测试写成跨平台实机验收 |
| 手机与中继 | [手机原生审片视图](apps/mobile/src/native.ts) 展示项目、候选、过期冲突和导出状态，支持导出申请与校验后受控下载。[真实 Rust relay 测试](services/daemon/test/relay.test.ts) 验证配对、原生读取和密文转发 | Android 真机、推送、网络切换和签名安装包尚未验证 |
| 画面与声音 | [原生执行器](services/daemon/src/native/execute.ts) 和[独立交付检查](services/daemon/src/native/deliver.ts) 覆盖合成、混音、全流解码与响度证据。[私有 Pixelweave 0.4.1-ave.1](third_party/pixelweave/UPSTREAM.md) 经受控适配器提供 observe、prepare/commit、verify、spans convert、render 与独立 audit；PNG 首帧、vector（`svg`、`opacity`、`featherPx`、`matchCamera`）、1024 边长上限，授权区外及保护区零改动，结果只进候选，见 [P5 增量证据](research/acceptance/p5.md) | 不开放视频抽帧、多帧跟踪、生成、mesh/高位深。SVG 只作 render 中间资产，只有审计后的 PNG 可显式放置图层；非 Linux 隔离和真实 GPU 未验证 |
| 构建与门禁 | [引擎准备](scripts/prepare_engines.py) 处理 Electron、FFmpeg/ffprobe、`ave-guard` 和[私有 Pixelweave](third_party/pixelweave/UPSTREAM.md)，校验源树哈希、22 项 CTest、安装自检及打包前后的运行时。[native-only 门禁](scripts/check_native_only.py) 扫描生产源码、Skills、构建输入、锁文件和可选安装 payload | 尚未验证的跨平台签名安装包、干净机器和长片峰值内存仍列入[收口记录](research/closeout-plan.md) |

## 架构职责

![AVE 原生架构。桌面与手机经 v4 协议连接 Daemon，Pi 只修改隔离候选，AVE Engine 对不可变 .ave 快照求值。](ARCHITECTURE.svg)

| 组件 | 持有的能力 | 硬边界 |
| --- | --- | --- |
| Pi Agent | 读取工程上下文、编写隔离脚本、提交候选操作、比较修订 | 不能直接改工作版本、原片、凭据、采纳状态或审批状态 |
| AVE Daemon | 项目锁、授权、版本、候选、检查点、CAS、任务、审批和事件 | 唯一写者；子进程只获得任务所需输入和临时目录 |
| AVE Project Model | 稳定对象 ID、精确时间映射、内容引用、参数和强制约束 | 快照可独立解释，不包含宿主路径、会话或可执行入口 |
| AVE Engine | 检查操作、求新快照与差异、编排图层及混音、生成渲染计划 | 只处理不可变输入，无数据库、会话或审批权限 |
| FFmpeg / ffprobe | 探测、解码、编码和独立全流复查 | 由 Daemon 用结构化参数调用，不接受任意滤镜脚本或网络输入 |
| Pixelweave 0.4.1-ave.1 | 私有源码运行时的区域观察、矢量精修、转换、渲染与审计 | 只执行 Daemon 自有二进制；作业进隔离暂存目录，不直接改主线，硬诊断失败禁止审批 |

## 编辑、候选与交付语义

- **同一套操作。** Desktop/Web 与 Pi 都提交类型化操作和明确 ID；区间统一为左闭右开 `[start,end)`，帧率与采样换算使用整数/有理数。未知操作默认拒绝，任何一项失败整批无效。
- **原子提交。** Daemon 串行检查身份、角色、基线、版本、幂等键、锁和资源引用。先发布不可变内容，再在一个 SQLite 事务中登记修订、分支头和事件。
- **候选隔离。** Pi 只修改分配的候选。采纳以当前工作版本为父节点产生新修订；主线移动后旧候选报告冲突，不静默合并。采纳、自审结论和导出批准是三个不同决定。
- **原片只读。** 媒体按内容哈希进入 CAS，原文件不被改写。Pi 的 `/work` 是无宿主挂载的隔离工作区，工程文件和凭据不进入脚本环境。
- **预览不等于交付。** 临时预览使用独立 ID、过期时间和 revision 绑定，不复用导出审批。最终导出绑定项目、修订、范围、参数和计划摘要，批准后仍重新鉴权。
- **独立验证。** 交付后另起全流解码，核对帧数、时长、音轨、尺寸、字幕、响度和文件哈希。单帧或拼图不能证明连续运动、声画同步或整片可交付。

## 协议与客户端信任边界

协议只有 v4。SDK 默认使用 v4，Daemon 在握手阶段拒绝未声明版本、v2、v3 和未知方法，错误为 `SCHEMA_UNSUPPORTED`，没有旧 dispatcher 回落。`viewer` 只读，`operator` 只能执行授权的媒体/导出申请与本人产物下载，`owner` 才能修改工作版本、采纳候选、管理设备和批准导出。服务端逐请求鉴权，隐藏按钮不是安全边界。

桌面采用 Electron 与 React，前端只保留交互中的临时状态，通过[客户端 SDK](packages/client-sdk) 接收事件并补齐序号。手机只做原生审片、候选比较、导出申请和受控下载。局域网直连或 Noise 加密中继都在 Daemon 端鉴权，中继不可见明文。凭据只留在系统安全存储与本地 Daemon，不进入渲染页、日志或手机。

## 验证与尚未验证

常用入口见[运行指南](RUNNING.md)。当前本机证据包括类型检查、v4 Schema/RPC/边界门禁、77 个文件共 789 项通过的串行 Vitest（唯一字体 skip 已单独补跑通过）、58 项 Python 测试、原生 RPC 与真实 socket、真实 FFmpeg 渲染/独立解码、真实 Rust relay、Pi loopback SDK，以及最终 deb 的标准与精修 Electron smoke 和同次 strace/netlog（私有运行时、guarded 作业和仅 loopback 连接）。完整记录见[收口记录](research/closeout-plan.md)。真实在线模型、真实 GPU 生成、物理 Android、macOS/Windows、签名安装包、干净机器离线安装和长片峰值内存必须分别验证，不能用本地回放或单帧测试代替；上游 Pi 全量 suite 的 6 个环境失败也按原文保留，不标为全绿。

旧格式升级路径也明确终止：请在最后一个兼容版本自行导出和备份。新版不提供原地迁移，也不会假装已经完成旧工程备份。
