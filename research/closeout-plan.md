# AVE native-only 与私有 Pixelweave 收口记录

[核心架构](../README.md) · [运行指南](../RUNNING.md) · [实施与验收基线](implementation-plan.md) · [P5 当前证据](acceptance/p5.md) · [旧引擎移除清单](filmcraft-removal-inventory.md)

**当前状态：FilmCraft 代码、配置、协议和安装包依赖已移除；Pixelweave 0.4.1 已按 `third_party/pi` 的方式以私有源码 `0.4.1-ave.1` 接入。本机原生工作流、六个 Pixelweave MCP 工具的受控链路及最终未签名 Linux deb 已实际验证。** 这里不把用户空间解包冒写成干净机器安装，不把其他平台、真实在线服务、物理设备或上游 Pi 的环境失败写成已通过。

## 1. 硬边界

- 新版不打开、编辑、迁移、恢复或备份 `.fcproj`，不启动 FilmCraft，不双写，不静默回落。
- 旧输入按文件名和内容标记显式拒绝；开发机与最终 deb 的 smoke 均核对拒绝前后原文件字节与 SHA-256 一致。
- 协议只保留 v4。未声明版本、v2、v3、旧方法和旧迁移方法均拒绝，没有旧 dispatcher。
- Daemon 仍是唯一写者，原片只读，编辑原子可撤销，导出另行批准并独立解码。
- Pixelweave 不以原始 MCP、调用方路径或兄弟 checkout 暴露给客户端。六个上游工具经 Daemon 受控适配；Pi 不能 commit、采纳或审批，owner 提交前必须核准相同语义摘要。
- 升级前的数据导出/备份属于最后一个兼容版本，不在新版中假装提供。

## 2. 要求与证据矩阵

| 要求 | 当前证据 | 状态 |
| --- | --- | --- |
| 移除旧运行时与旧存储入口 | [Studio](../services/daemon/src/studio.ts) 只组合原生服务；[Store](../services/daemon/src/store.ts) 只建立原生表；[runtime](../services/daemon/src/runtime.ts) 只暴露 guard、FFmpeg/ffprobe、私有 Pixelweave 与通用执行；`pixelweave-final-gates-3.log` 通过 | 已落地并验证 |
| 移除旧格式解析、迁移和恢复 | 旧 `legacy-*`、文档解析、备份、迁移 RPC 和 payload 已删除；[input](../services/daemon/src/native/input.ts) 只保留显式拒绝；全量 Vitest 与最终 deb smoke 覆盖改名、内容、直接登记和建工程及原哈希不变 | 已落地并验证 |
| 协议与 SDK 只保留 v4 | [注册表](../packages/contracts/src/native-rpc.ts)、[wire schema](../packages/contracts/src/general.ts)、[SDK](../packages/client-sdk/src/connection.ts) 和 [v4 bundle](../packages/contracts/src/v4.schema.json) 一致：**109 definitions / 46 methods**；重新生成后通过 RPC surface 门禁 | 已落地并验证 |
| 权限与设备边界 | [v4 矩阵](../conformance/v4/access.json)、RPC surface、真实 socket/relay 测试、全量 Vitest 及 Pixelweave 发布前吊销测试通过 | 本机已验证；公网与真机未验证 |
| Desktop/Web 原生工作流 | [原生工作台](../apps/web/src/native-app.jsx)、[桌面文件传输](../apps/desktop/src/files.ts)、[预览流](../apps/desktop/src/protocol.ts) 及[侧栏会话](../apps/web/src/cut/daemon-session.js)；最终 deb 完成创建、预览、获批导出/保存、字幕编辑/撤销和重启读回 | Linux 已验证；其他桌面平台未验证 |
| 私有 Pixelweave 与六个 MCP 工具 | [私有源码](../third_party/pixelweave/UPSTREAM.md)、[Daemon 适配](../services/daemon/src/native/pixelweave.ts)、[Pi 工具](../services/daemon/src/pi/native-tools.ts) 和[精修面板](../apps/web/src/native-pixelweave.jsx)；observe、edit、verify、convert、render、audit 均有真实调用及负向证据，见 [P5](acceptance/p5.md) | Linux 未签名包已验证；多帧跟踪、其他图元、其他平台和在线模型未验证 |
| Android 原生审片与下载 | [手机视图](../apps/mobile/src/native.ts)、[会话](../apps/mobile/src/fleet.ts)、[受控下载](../apps/mobile/src/media.ts) 的测试包含在全量 Vitest 中；`pixelweave-final-android-3.log` 成功导出 3157 modules，Hermes bundle 通过 native-only 扫描 | 本机测试与 export 已验证；模拟器、真机、推送、网络切换和签名包未验证 |
| Pi 只写原生候选 | [assistant](../services/daemon/src/pi/assistant.ts)、[native tools](../services/daemon/src/pi/native-tools.ts)、[checkpoints](../services/daemon/src/pi/checkpoints.ts) 的 loopback/回放测试通过；最终离线构建通过 8 个 Pi package consumer 检查 | 原生集成已验证；真实在线模型未验证；上游全量 suite 的 6 个环境失败见下文 |
| 构建与 CI 不准备旧引擎 | [prepare_engines](../scripts/prepare_engines.py)、[package_desktop](../scripts/package_desktop.py)、[engines lock](engines.json)、[upstream lock](upstream.json) 和 native CI 只保留 Electron、FFmpeg/ffprobe、`ave-guard` 和私有 Pixelweave；`pixelweave-desktop-package-2.log` 离线构建成功 | 已落地并验证 |
| 静态与安装 payload 门禁 | [check_native_only](../scripts/check_native_only.py) 及全量 Python 单测通过；`pixelweave-package-audit-2.log` 扫描新 staging 和 Android bundle，最终 deb 提取树与 staging 逐项相同 | 已落地并验证 |
| 文档与团队证据 | [README](../README.md)、[RUNNING](../RUNNING.md)、[implementation plan](implementation-plan.md)、[team](team.json)、[P5](acceptance/p5.md) 与本记录同步；以最新 `check_project.py` 结果为准 | 本机文档门禁验证，跨平台发布验收仍未完成 |

## 3. 最终验证记录

| 检查 | 实际结果 | 证据 |
| --- | --- | --- |
| 私有 Pixelweave 全新构建 | 22/22 CTest、安装及离线 selfcheck 通过；当前 `.tools` 替换后再次验证通过 | `.artifacts/pixelweave-final-prepare-2.log`、`.artifacts/pixelweave-final-runtime-verify-2.log` |
| TypeScript / Web / Pi build | 最终离线 package 返回 0；包含 `tsc -b`、280284 字节 native Web bundle 检查、Pi build/pack、policy smoke 和 8 个 consumer 检查 | `.artifacts/pixelweave-desktop-package-2.log` |
| Schema 与仓库门禁 | 109 definitions / 46 methods；native-only、RPC surface、boundaries、check_project 全部返回 0 | `.artifacts/pixelweave-schema-3.log`、`.artifacts/pixelweave-final-gates-3.log` |
| Pixelweave 定向套件 | 4 files / 66 passed，含真实运行时、v4 dispatcher、Pi、Web 和负向边界 | `.artifacts/pixelweave-targeted-suite-3.log` |
| 全量串行 Vitest | **77 files / 789 passed / 1 skipped**；唯一 skip 是未配置字体的 CJK 正向用例，随后配置 `uming.ttc` 单独 **1 passed** | `.artifacts/pixelweave-final-vitest-3.log`、`.artifacts/pixelweave-final-cjk-3.log` |
| 全量 Python unittest | **58/58**，返回 0 | `.artifacts/pixelweave-final-python-3.log` |
| 最终 deb 标准 smoke | 提取后的包内程序完成旧格式拒绝、创建、预览、获批导出/保存、字幕撤销和重启，返回 0 | `.artifacts/pixelweave-final-standard-smoke-2.log` |
| 最终 deb Pixelweave smoke | 真实上传、observe、羽化/相机匹配的 owner prepare/commit、convert、render+audit、两个候选图层和重启通过；主线及原 PNG 不变 | `.artifacts/pixelweave-final-pixelweave-smoke-2.log` |
| final-2 payload | 新 staging、提取后的 deb 和 Android Hermes bundle 通过 native-only 扫描；19657 个提取文件与保留 staging 内容一致 | `.artifacts/pixelweave-package-audit-2.log`、`.artifacts/pixelweave-deb-native-only-2.log`、`.artifacts/pixelweave-deb-payload-summary-2.log` |
| 最终子进程与网络 | 包启动后无仓库、兄弟 checkout 或 FilmCraft exec；精修记录 34 次直接版本/帮助探测、24 次 guarded 作业和 24 次子调用；两类运行各 6 个 Internet-family connect，全部 loopback；无 DNS 查询或 reachability 事件 | `.artifacts/pixelweave-final-process-audit-2.json`、`.artifacts/pixelweave-final-process-audit-2.log` |
| ELF 动态依赖 | 35 个本机 ELF 的 `ldd` 均返回 0 且无 missing；所需 AVE、guard、FFmpeg、ffprobe、Pixelweave、x64 Pi 和 glibc keyring 全部通过。ARM64 Pi 与 musl keyring 两个外来 ABI 模块明确跳过，不声称已验证 | `.artifacts/pixelweave-package-dynamic-2.log`、`.artifacts/pixelweave-package-dynamic-2.json` |
| 包内 Pixelweave selfcheck | `status=passed`、版本 `0.4.1-ave.1`、六个 MCP tools 齐全；来源、可执行文件哈希、notice 和合成正反向检查通过 | `.artifacts/pixelweave-package-audit-2.log`、`.artifacts/pixelweave-package-licenses-2.log` |
| Android export | 3157 modules，5.6 MB Hermes bundle，返回 0；不是模拟器或真机运行 | `.artifacts/pixelweave-final-android-3.log`、`.artifacts/pixelweave-final-android-native-only-3.log` |
| Rust relay | 1 个 opaque binary forward 测试通过，返回 0；不是公网 relay 验收 | `.artifacts/pixelweave-final-relay-3.log` |

最终保留树为 `.artifacts/pixelweave-desktop-staging-2/opt/ave`，用户空间提取树为 `.artifacts/pixelweave-deb-extracted-2/opt/ave`，包为 `dist/release/ave_2.0.0_amd64.deb`，SHA-256 为 **`48a4ad52e3a789db0ca170693adcf46c1581738e693983404dc8bf5c82c5d72b`**。这是未签名 Linux 包证据，不是签名安装或干净机器安装证据。deb metadata 当前声明 `libc6 >= 2.43` 及 Electron/Pixelweave 动态依赖，旧发行版不能假定可安装。

### Chromium 后台探测与测试脚本边界

根因曾是 [main.ts](../apps/desktop/src/main.ts) 使用 `MAP * ~NOTFOUND`；该 Chromium 只把 `^NOTFOUND` 当失败 sentinel。当前仍使用 `MAP * ^NOTFOUND, EXCLUDE localhost`。final-2 的 fresh strace/netlog 没有非 loopback connect、DNS 查询或 reachability 事件；netlog 只有 `https://127.0.0.1:9/en-us-10-2.bdic` 的失败请求和一条默认初始 `NETWORK_QUALITY_CHANGED` 记录，后者不是实测网络质量。

标准烟测在包启动前使用仓库 `.tools/ffmpeg` 生成测试素材，审计 JSON 将它列为 `prePackagedRepoToolExecs`。包进程启动后只允许最终提取树内的可执行文件及 `/proc/self/exe`；不能把这次测试脚本准备动作误报为包内回落，也不能笼统声称整条命令没有仓库路径。

### Pi 全量测试的诚实例外

`.artifacts/pixelweave-final-pi-test-3.log` 返回 1，不能标为全绿。8 个包中 5 个测试命令通过，3 个包合计 6 个失败：

1. 2 个 Anthropic OAuth 固定端口与本机 `127.0.0.1:53692` 占用冲突；此前隔离用户/网络命名空间后 7/7 通过，见 `diagnose-pi-oauth-isolated-net-1.log`。
2. 3 个 Bun 1.3.14 worker exit-record 差异，目标为 Bun 1.4，见 [third_party/pi/UPSTREAM.md](../third_party/pi/UPSTREAM.md)。
3. 1 个 Windows locale 断言把中文“未找到命令”与英文固定字符串比较；此前 `LC_ALL=C` 下 24/24 通过，见 `diagnose-pi-windows-1.log`。

没有修改或跳过这些断言。最终 package 另有 Pi build、pack、policy smoke 和 8 个 consumer 检查通过，见 `.artifacts/pixelweave-final-pi-pack-3.log` 和 `.artifacts/pixelweave-desktop-package-2.log`。真实在线推理仍未验证。

## 4. Pixelweave 的交付边界

当前私有化和六个工具的受控接入已完成，但**不等于上游所有图像算法或原 P5 的多帧愿景全部完成**。AVE 只开放有正反向集成证据的 PNG 首帧 vector（`svg`、`opacity`、`featherPx`、`matchCamera`）、PNG → spans SVG、SVG → PNG，以及强制 verify/audit。JPEG/SVGZ、其他图元、生成、视频抽帧、多帧跟踪和高位深不广告为可用。详细参数、日志和拒绝证据见 [P5](acceptance/p5.md)。

## 5. 便携工程副本的处置

v4 **不提供工程副本客户端工作流**。`native.project.copy`、`native.portable.export`、`native.portable.import` 均不在注册表或 Schema 中。[portable.ts](../services/daemon/src/native/portable.ts) 只作为内部 `.ave` 格式库保留：清单与资源 descriptor 分离，资源通过 ≤256 KiB 的异步分块流式进出 CAS，导入按实际字节计数和哈希校验，不使用包内路径。

这不标记客户端便携包已交付，也不重新引入整文件 Base64、整文件缓冲或无审批下载。

## 6. 放行清单与未验证范围

- [x] 最新 TypeScript、Schema、Python、Vitest、Web build、Pi build/pack 及 package consumer 检查已执行；上游 Pi 全量 suite 的 6 个环境失败如上明确保留。
- [x] 最终 deb 均完成标准原生工作流和完整受控精修工作流，均含重启读回。
- [x] 私有 Pixelweave 源码闭包、22 项 CTest、安装 selfcheck、六个 MCP tools、包内 selfcheck 和实际进程路径均已核对。
- [x] Android export 成功；模拟器与真机分别明确标为未运行。
- [x] 全新离线包已构建，提取后的 deb 已实际运行；**干净机器和系统级离线安装未验证**。
- [x] 新 staging/提取树已扫描，实际子进程、动态加载和网络记录已审计；外来 ABI 模块未冒充本机验证。
- [x] Linux 未签名包已记录；**macOS、Windows 和签名安装包均未验证**。
- [x] **真实在线 Pi、真实 GPU、公网 relay、推送、多帧跟踪和长片峰值内存均未验证**，没有以 loopback 或短媒体结果代替。
- [x] 旧格式拒绝在最终 deb 中重跑，原文件哈希不变，且没有旧进程启动。

## 7. 证据记录规则

每项记录平台、输入摘要、依赖版本、实际命令、成功项、失败/跳过项和已知限制。只提交生成器、断言和必要摘要，不提交素材、缓存、凭据或安装包。`dist/` 中可能留有旧输出；发布证据只来自 final-2 新暂存树和当次提取树，不能直接扫描旧 `dist/` 后宣称干净。
