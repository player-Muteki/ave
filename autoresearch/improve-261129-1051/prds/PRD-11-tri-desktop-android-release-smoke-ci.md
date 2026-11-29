# PRD-11 · 三桌面（Win/macOS/Linux）与 Android APK 自动化打包、签名校验与 Smoke 验收流水线

> 候选 ID：CAN-11 · 对应 ICP 痛点：C10 · ICE：75 (I=5, C=5, E=3) · 优先级：P1

## 问题

`ROADMAP.md:14-22` 显示 R2–R5 的「实机验证」列目前**全部为未通过**，核心原因在于虽然原生代码与单机测试已绿灯，但面向创作者最终分发的三桌面安装包与 Android APK 自动化验收流水线仍残缺：

1. `.github/workflows/native-installers.yml:72-87` 虽已支持在 `macos-15/arm64`、`windows-2025/x64`、`ubuntu-24.04/x64` 构建 `.dmg`/`.exe`/`.AppImage`，但打包后**仅对 macOS 执行了 `release/desktop/native/check-mac.mjs`**，对 Windows NSIS `.exe` 与 Linux `.AppImage` **零安装/启动/真实导出 smoke 验证**，也未产出 `SHA256SUMS`、SBOM/NOTICE 证据包或签名验证报告（尽管仓库中已有历史脚本 `release/desktop/check-nsis.ps1`、`release/desktop/check-dmg.sh`、`release/desktop/make-sbom.py` 未接入原生流水线）。
2. `demo/08-delivery.md:75-98` 明确要求：Windows 验证 `Get-AuthenticodeSignature` + 安装/启动/导出/卸载；macOS 验证 `codesign --verify --deep --strict`、`spctl -a -vv`、`xcrun stapler validate` + 挂载最终 DMG 启动；Linux 在 Ubuntu 24.04 普通用户下执行 `--appimage-extract-and-run`（禁止 desktop entry 添加 `--no-sandbox`）；Android 固定 Gradle/EAS 版本执行 `assembleRelease`、`apksigner verify --print-certs` 与独立 Android lint。
3. 目前 `.github/workflows/` 中完全缺失原生 `apps/mobile` Android `.apk` 构建与验证流水线，导致 R5 实机列缺乏任何自动化构建与签名验收证据。

## 目标用户/角色

- **桌面项目所有者（Windows / macOS / Linux）**：下载的安装包经过干净目标系统实机安装、真实 FFmpeg 导入→裁剪→导出解码 smoke 与签名/校验和核验，避免启动闪退或安全警告阻断。
- **Android 远程监督用户（`operator`/`viewer`）**：获得经签名指纹核验、独立 lint 通过且收紧公网 cleartext 策略的规范 `.apk` 交付物。
- **发布工程师 / CI 维护者**：每次受控发布候选自动产出 `demo/08-delivery.md:135-138` 规定的完整证据清单。

## 目标 / 非目标

### 目标
1. 补齐 `.github/workflows/native-installers.yml` 三桌面实包验收步骤（零专用 smoke 后门分支，走真实生产启动路径）：
   - **Windows x64（NSIS `.exe`）**：静默安装至干净目录 → 启动打包后的 `AVE.exe` → 验证内嵌原生 daemon、FFmpeg 与 `apps/web/dist/browser` 正常拉起并完成一次真实黄金样本导入→裁剪→审批→导出与全片解码 → 校验源 hash 不变 → 卸载清理；配置证书时强制验证 `Get-AuthenticodeSignature` 为 `Valid`，未配置证书时显式标注为 `unsigned-preview`（不得伪装为已签名发布包）。
   - **Linux x64（`.AppImage`）**：在 `ubuntu-24.04` 普通用户 + `xvfb-run` 下执行 `--appimage-extract-and-run`，断言 `.desktop` 与启动参数不含 `--no-sandbox`，完成真实导入→裁剪→导出解码闭环。
   - **macOS arm64（`.dmg`）**：在现有 `check-mac.mjs` 基础上增加真实导出解码校验；当签名/公证 secrets 就绪时执行 `codesign --verify --deep --strict`、`spctl -a -vv`、`xcrun stapler validate`。
2. 统一在原生构建流水线产出每平台证据包：调用适配原生目录的 `make-sbom.py` 生成依赖/FFmpeg `buildconf`/NOTICE 清单、`SHA256SUMS.txt`、smoke JUnit/JSON 证据摘要，并固定所有 GitHub Actions 完整 commit SHA（延续 `native-installers.yml:21-80` 做法）。
3. 新增独立 `.github/workflows/native-android.yml`（`workflow_dispatch` 与 `apps/mobile/**` 路径 PR 触发）：固定 Node 22 / Java 21 / Expo & Gradle 版本（严禁 `latest`），执行类型检查、单测、Android lint、`assembleRelease`（或测试签名 APK），验证 `apksigner verify --print-certs` 与 `versionCode` 单调性，并上传证据归档（绝不自动发布或推送至应用商店）。

### 非目标
- **不自动**推送 tag、发布公开 GitHub Release 或上架应用商店（须人工审批与受保护环境，遵守 `demo/08-delivery.md:73` 与安全不变量）。
- **不在**无 GPU CI runner 上冒充验证 SAM2/VACE 真实模型权重（L5 真实生成须隔离自托管 GPU，见 `demo/08-delivery.md:72`）。
- **不以**单平台通过替代其他未运行平台证据（遵守 `demo/08-delivery.md:139`）。

## 方案

严格遵守 `AGENTS.md` 单向依赖边界：

1. **原生打包验证脚本（`release/desktop/native/`）**：
   - 保留 `check-mac.mjs` 既有入口，新增跨平台共享验收内核 `smoke-runner.mjs`：启动最终安装/解包后的原生可执行文件，通过真实 WebSocket/health 端点验证打包内嵌的 `services/daemon` + `ffmpeg/ffprobe` + `apps/web` 完成 R0 样本导入→裁剪→审批→导出→`verify_export` 全片解码与源 SHA-256 不变检查（不向生产二进制添加专用 `--smoke-mock` 分支，遵守 `demo/08-delivery.md:22`）。
   - 新增 `check-win.ps1`（安装、调用 `smoke-runner.mjs`、签名状态核验、卸载）与 `check-linux.sh`（检查 AppImage desktop entry 无 `--no-sandbox`、`xvfb-run` 下 `--appimage-extract-and-run` 跑通 `smoke-runner.mjs`）。
   - 升级 `release/desktop/make-sbom.py` 适配原生工作区（移除任何已归档 Paseo/Pi 路径假设，扫描根 `package-lock.json`、Python lock 与打包 FFmpeg `buildconf`），生成 `SBOM.json`、`THIRD_PARTY_NOTICES.txt` 与 `SHA256SUMS.txt`。
2. **三桌面 CI 流水线（`.github/workflows/native-installers.yml`）**：
   - 在 `windows-2025`、`ubuntu-24.04`、`macos-15` 各自构建 `.exe`/`.AppImage`/`.dmg` 后分别运行对应 `check-*` 实包 smoke 与 SBOM/SHA256 生成，产物与证据摘要一并上传 artifact。
   - 若签名环境变量缺失，在产物元数据中显式写入 `"signed": false, "releaseEligible": false`，阻止无签包误进入正式发布。
3. **Android CI 流水线（`.github/workflows/native-android.yml`）**：
   - 锁定 Java 21、Android SDK 与 Expo/Gradle 版本；在 `apps/mobile` 补齐原生 Android prebuild 配置与网络安全配置（禁止公网明文 HTTP，仅允许受信局域网或显式开发构建）；运行 Gradle lint + APK 构建 + `apksigner verify --print-certs` + 证书指纹归档。
4. **应用架构边界不变**：所有脚本仅消费打包产物与既有 `@ave/client-sdk` / `@ave/contracts`，零 Paseo/Pi/FilmCraft 依赖。

## 契约变更

- **RPC 数量**：**0 个新增 RPC**（维持 63 个冻结 RPC 表面不变）。
- **Schema 变更**：**0 个协议变更**（仅新增 CI 工作流与 `release/desktop/native/` 打包验证脚本）。

## 验收标准

1. **正常路径（三桌面实包 smoke）**：手动触发 `native-installers.yml`，`macos-15`（`.dmg`）、`windows-2025`（`.exe`）、`ubuntu-24.04`（`.AppImage`）均产出安装包并自动通过真实导入→裁剪→审批→导出→解码 smoke，同时归档 `SHA256SUMS.txt`、`SBOM.json` 与 `smoke-report.json`。
2. **正常路径（Android APK 流水线）**：触发 `native-android.yml` 后完成单测、Android lint、APK 构建与 `apksigner verify --print-certs` 指纹输出。
3. **失败路径（缺内嵌二进制 / 源被修改 / 签名校验失败）**：若包内缺少 `ffmpeg`、启动超时、导出解码失败、Linux desktop entry 含 `--no-sandbox` 或正式 release 模式缺少签名证书，对应 CI job 必须非零失败并保留脱敏日志以便定位。
4. **取消/超时路径**：每个平台 smoke 设置严格上限（如 10 分钟），超时强制回收残留 Electron/daemon 子进程并失败退出，不拖死 180 分钟 job 预算。
5. **证据回填与恢复路径**：只有真实跑通对应平台 workflow 并留存 artifact URL/SHA 后，才允许在 `ROADMAP.md` 与 `research/team.json` 将该平台实机列从「未通过」更新为「通过」。

## 验证命令

- `python3 scripts/check_native_boundaries.py && python3 scripts/check_native_rpc_surface.py && python3 scripts/check_project.py`
- `npx vitest run apps/desktop/test/desktop-security.test.ts apps/mobile/test/mobile-supervisor.test.ts`
- `python3 -m py_compile release/desktop/native/pack.py release/desktop/make-sbom.py`
- （在 GitHub Actions 受控环境手动触发）`gh workflow run native-installers.yml` 与 `gh workflow run native-android.yml`

## 风险

- **FFmpeg + x264 从源码编译耗时过长**：`native-installers.yml:61-67` 每次从头编译易接近超时。缓解：按 `FFmpeg ref + x264 ref + OS/arch` 精确哈希缓存编译产物，且缓存只存构建输入/明确锁版本输出（不复用 `node_modules/dist`）。
- **无代码签名证书时的状态混淆**：缓解：在 artifact 名称与 `smoke-report.json` 中显式标记 `unsigned-preview`，严禁写入 `signed: true`。

## 未验证项

以下项在本 PRD 阶段**未验证**，后续交付前须实机验收：
- Windows x64 NSIS `.exe` 在干净 Windows 实机/runner 上的安装、代码签名与升级卸载；
- macOS arm64/x64 `.dmg` 的 Developer ID 签名、Apple Notarization 与 Gatekeeper 实机启动；
- Linux x64 `.AppImage` 在 AppArmor 限制下的普通用户实机启动；
- Android `.apk` 构建与 API 29/35 真机联调；
- 真实 GPU 权重（SAM2/VACE）在安装后环境中的推理行为。

## 工作量估计

- **L（约 4–5 人日）**：跨平台 `smoke-runner.mjs` + `check-win.ps1` + `check-linux.sh` 2d + `make-sbom.py` 原生化与 `native-installers.yml` 集成 1d + `native-android.yml` 与 Gradle/Expo 配置 1.5–2d。

## 优先级

**P1**（是将 `ROADMAP.md` 中 R2/R5 实机列从「未通过」推进至可审计实机证据的必经工程基础设施）。
