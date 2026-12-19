# FilmCraft 完全脱离收口记录

[核心架构](../README.md) · [运行指南](../RUNNING.md) · [实施与验收基线](implementation-plan.md) · [详细清单](filmcraft-removal-inventory.md)

**当前状态：FilmCraft 的代码、配置、协议和 Linux 未签名安装包依赖已移除，本机最终验证已完成。** 这里不把用户空间解包冒写成干净机器安装，也不把其他平台、真实在线服务或物理设备写成已验收。

## 1. 硬边界

- 新版不打开、编辑、迁移、恢复或备份 `.fcproj`，不启动 FilmCraft，不双写，不静默回落。
- 旧输入按文件名和内容标记显式拒绝；开发机与最终 deb 的 smoke 均核对拒绝前后原文件字节与 SHA-256 一致，没有删除用户原件。
- 协议只保留 v4。未声明版本、v2、v3、旧方法和旧迁移方法均拒绝，没有旧 dispatcher。
- Daemon 仍是唯一写者，原片只读，编辑原子可撤销，导出另行批准并独立解码。
- 升级前的数据导出/备份属于最后一个兼容版本，不在新版中假装提供。

## 2. 要求与证据矩阵

| 要求 | 最终证据 | 状态 |
| --- | --- | --- |
| 移除旧运行时与旧存储入口 | [Studio](../services/daemon/src/studio.ts) 只组合原生服务；[Store](../services/daemon/src/store.ts) 只建立原生表；[runtime](../services/daemon/src/runtime.ts) 只暴露 guard/FFmpeg/ffprobe 与通用执行；`final-gates-1.log` 的边界门禁通过 | 已落地并验证 |
| 移除旧格式解析、迁移和恢复 | 旧 `legacy-*`、文档解析、备份、迁移 RPC 和 payload 已删除；[input](../services/daemon/src/native/input.ts) 只保留显式拒绝；全量 Vitest 与最终 deb smoke 覆盖改名、内容、直接登记和建工程及原哈希不变 | 已落地并验证 |
| 协议与 SDK 只保留 v4 | [注册表](../packages/contracts/src/native-rpc.ts)、[wire schema](../packages/contracts/src/general.ts)、[SDK](../packages/client-sdk/src/connection.ts) 和 [v4 bundle](../packages/contracts/src/v4.schema.json) 一致：95 定义、39 方法；重新生成后文件哈希不变 | 已落地并验证 |
| 权限与设备边界 | [v4 矩阵](../conformance/v4/access.json)、RPC surface、真实 socket/relay 测试和全量 Vitest 通过 | 本机已验证；公网与真机未验证 |
| Desktop/Web 原生工作流 | [原生工作台](../apps/web/src/native-app.jsx)、[桌面文件传输](../apps/desktop/src/files.ts)、[预览流](../apps/desktop/src/protocol.ts) 及 [侧栏会话](../apps/web/src/cut/daemon-session.js)；开发 Electron 与提取后的 final-3 deb 均完成创建、预览、获批导出/保存、字幕编辑/撤销和重启读回 | Linux 已验证；其他桌面平台未验证 |
| Android 原生审片与下载 | [手机视图](../apps/mobile/src/native.ts)、[会话](../apps/mobile/src/fleet.ts)、[受控下载](../apps/mobile/src/media.ts) 的测试包含在全量 Vitest 中；`final-android-export-2.log` 成功导出 3157 modules，Hermes bundle 通过 native-only 扫描 | 本机测试与 export 已验证；模拟器、真机、推送、网络切换和签名包未验证 |
| Pi 只写原生候选 | [assistant](../services/daemon/src/pi/assistant.ts)、[native tools](../services/daemon/src/pi/native-tools.ts)、[checkpoints](../services/daemon/src/pi/checkpoints.ts) 的 loopback/回放测试通过；final-3 离线构建通过 8 个 Pi package consumer 检查 | 原生集成已验证；真实在线模型未验证；上游全量 Pi suite 的环境失败见下文 |
| 构建与 CI 不准备旧引擎 | [prepare_engines](../scripts/prepare_engines.py)、[package_desktop](../scripts/package_desktop.py)、[engines lock](engines.json)、[upstream lock](upstream.json) 和 native CI 只保留 Electron、FFmpeg/ffprobe、`ave-guard`；`final-package-3.log` 离线构建成功 | 已落地并验证 |
| 静态与安装 payload 门禁 | [check_native_only](../scripts/check_native_only.py) 及 13 个单测通过；`final-package-native-only-5.log` 同时扫描新 staging、提取后的 deb 和 Android bundle | 已落地并验证 |
| 文档与团队证据 | [README](../README.md)、[RUNNING](../RUNNING.md)、[implementation plan](implementation-plan.md)、[team](team.json) 与本记录同步；以最新 `check_project.py` 结果为准 | 本机文档门禁验证，跨平台发布验收仍未完成 |

## 3. 最终验证记录

| 检查 | 实际结果 | 证据 |
| --- | --- | --- |
| TypeScript / Web / Pi build | final-3 离线 package 返回 0；包含 `tsc -b`、263174 字节 native Web bundle 检查、Pi build/pack 和 8 个 consumer 检查 | `.artifacts/final-package-3.log` |
| Schema 与仓库门禁 | 95 definitions / 39 methods，Schema 重生成前后 SHA-256 不变；native-only、RPC surface、boundaries、check_project 全部返回 0 | `.artifacts/final-gates-1.log` |
| 全量串行 Vitest | **76 files / 769 passed / 1 skipped**，返回 0 | `.artifacts/final-vitest-2.log` |
| 全量 Python unittest | **50/50**，返回 0；包含 native-only 13 项和 package 7 项 | `.artifacts/final-python-unittest-3.log` |
| 开发 Electron smoke 与网络审计 | 创建、拒绝旧输入、预览、获批导出/保存、字幕撤销、重启通过；6 个 Internet-family connect 全部 loopback，0 个非 loopback，0 个 IPv6 reachability/NQE 事件 | `.artifacts/dev-smoke-after-proxy-9.log`、`.artifacts/network-audit-dev-9.log` |
| final-3 payload | 新 staging、用户空间提取的 deb、Android Hermes bundle 全部通过 native-only 扫描 | `.artifacts/final-package-native-only-5.log` |
| final-3 deb smoke | 提取后的包内程序完成完整工作流与旧格式拒绝，返回 0 | `.artifacts/final-desktop-smoke-deb-3.log` |
| 最终子进程与网络 | 观察到包内 FFmpeg 12 次、ffprobe 5 次、ave-guard 6 次；无旧进程 exec；6 个 Internet-family connect 全部 loopback，0 个非 loopback，0 个 resolver probe/NQE 事件 | `.artifacts/final-deb-smoke-strace-3.log`、`.artifacts/final-network-audit-deb-3.log` |
| ELF 动态依赖 | 对包内 `ave`、`ave-guard`、`libexec/ffmpeg`、`libexec/ffprobe` 执行 `readelf`/`ldd`；分别解析 95/1/25/25 项，0 个 missing，无旧引擎库 | `.artifacts/final-deb-dynamic-3.log` |
| Android export | 3157 modules，5.6 MB Hermes bundle，返回 0；不是模拟器或真机运行 | `.artifacts/final-android-export-2.log` |
| Rust relay | 1 个 opaque binary forward 测试通过，返回 0；不是公网 relay 验收 | `.artifacts/final-relay-cargo-2.log` |

final-3 的保留树为 `.artifacts/ave-installed-final-3/opt/ave`，本次用户空间解包树为 `.artifacts/ave-deb-extracted-final-3/opt/ave`，包为 `dist/release/ave_2.0.0_amd64.deb`。这些是未签名 Linux 包证据，不是签名安装或干净机器安装证据。

### Chromium 后台探测的处置

根因是 [main.ts](../apps/desktop/src/main.ts) 曾使用 `MAP * ~NOTFOUND`。该 Chromium 版本只把 `^NOTFOUND` 当失败 sentinel；`~NOTFOUND` 会成为真实主机名，进而触发外部 IPv6 reachability UDP `connect()`。改为 `MAP * ^NOTFOUND, EXCLUDE localhost` 后，开发机和 final-3 deb 的 fresh strace/netlog 均没有非 loopback connect 或 reachability/NQE 事件。不能把先前的“UI smoke 通过”当成网络干净的证据。

### Pi 全量测试的诚实例外

`.artifacts/final-pi-test-1.log` 返回 1，不能标为全绿。六个失败已定位为运行环境问题：2 个 OAuth 固定端口与本机 `com.sakuracat` 53692 冲突（隔离用户/网络命名空间后 7/7 通过，见 `diagnose-pi-oauth-isolated-net-1.log`）；3 个 Bun 1.3.14 worker exit-record 差异（目标为 Bun 1.4，见 `third_party/pi/UPSTREAM.md`）；1 个 Windows locale 断言（`LC_ALL=C` 下 24/24 通过，见 `diagnose-pi-windows-1.log`）。没有修改或跳过这些断言。final-3 另有 Pi build、pack、policy smoke 和 8 个 consumer 检查通过；真实在线推理仍未验证。

## 4. 便携工程副本的处置

v4 **不提供工程副本客户端工作流**。`native.project.copy`、`native.portable.export`、`native.portable.import` 均不在注册表或 Schema 中。[portable.ts](../services/daemon/src/native/portable.ts) 只作为内部 `.ave` 格式库保留：清单与资源 descriptor 分离，资源通过 ≤256 KiB 的异步分块流式进出 CAS，导入按实际字节计数和哈希校验，不使用包内路径。

这不标记客户端便携包已交付，也不重新引入整文件 Base64、整文件缓冲或无审批下载。

## 5. 放行清单与未验证范围

- [x] 最新 TypeScript、Schema、Python、Vitest、Web build、Pi build/pack 及 package consumer 检查已执行；上游 Pi 全量 suite 的六个环境失败如上明确保留，不改写成通过。
- [x] 开发 Electron 和最终 deb 均完成创建、预览、审批、保存、字幕撤销和重启读回。
- [x] Android export 成功；模拟器与真机分别明确标为未运行。
- [x] 全新离线包已构建，提取后的 deb 已实际运行完整工作流；**干净机器离线安装未验证**。
- [x] 新 staging/提取树已扫描，实际子进程、动态加载和网络记录已审计。
- [x] Linux 未签名包已记录；**macOS、Windows 和签名安装包均未验证**。
- [x] **真实在线 Pi、真实 GPU、公网 relay、推送和长片峰值内存均未验证**，没有以 loopback 或短媒体结果代替。
- [x] 旧格式拒绝在最终 deb 中重跑，原文件哈希不变，且没有旧进程启动。

## 6. 证据记录规则

每项记录平台、输入摘要、依赖版本、实际命令、成功项、失败/跳过项和已知限制。只提交生成器、断言和必要摘要，不提交素材、缓存、凭据或安装包。`dist/` 中可能留有已删除模块的 stale 输出；发布证据只来自 final-3 新暂存树和当次提取树，不能直接扫描旧 `dist/` 后宣称干净。
