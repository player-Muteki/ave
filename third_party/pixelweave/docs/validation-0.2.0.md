# Pixelweave 0.2.0 本机 Linux 发布说明

本次正式版面向本机 Linux x86_64，离线使用。运行包依赖本机动态库，未签名。SHA-256 用于核对文件一致性。请保留 0.1.9 安装目录与旧工程快照，回滚只需改回 `PATH` 或符号链接。

## 范围

- 直接编辑协议升级为 `pixelweave/direct-edit/0.2`：`draft` 仅返回预览且不写账本、不写 `objects/`、不推进 `epoch`；`prepare` 出候选与 `bindingDigest`；`commit` 只接受宿主签发的 `decisionRef`。旧的 `0.1-draft.1` 与 `0.2-draft.2` 接口保持可用，0.2.0 请求与它们互不串用。
- 新增四个内联原语：`vector`（`libxml2` DOM 复杂度校验、预乘线性羽化无黑边、4 种混合模式、`matchCamera` 尊重 `lockAlpha`）、`mesh_warp`（`ribbon`/`grid` 控制网格、Chamfer 向内羽化、外环局部光照、预乘双三次、`original`/`current` 取样）、`adjust`（线性光空间曝光/色温/饱和）、泛化 `synthesize`（`rootDarkening`/`capMode`/`textureSourceMask` 支持不交供体且零 `blocked_read` 读取）。0.1.9 默认行为逐字节不变。
- 每次请求可带 `changes[].mask` 子掩码，包括 `repair` 在内的所有原语均严格收窄到 `W_k = W ∩ mask_k`；全请求内联 guide 累计上限 2 MiB。
- `observe` 返回 `metrics`（颜色统计、光照、相机）与 `image`（校验 `zoom` 1..16、支持 `maxImageBytes` 与 `grid`）；MCP `tools/call` 将 base64 PNG 移至 `image` 内容块单份回传（消除 3 倍冗余），累计内联预算 6 MiB、整帧严格低于 8 MiB。
- 诊断器从 8 项扩展到 10 项：`vector_seam` 仅审计实际像素变化边界的 99 分位阶跃；`warp_distortion` 直接基于 `mesh_warp` 单元 2×2 雅可比奇异值（折叠硬失败，`> 4×` 或 `< 0.25×` 报警）。
- 发行包内置 `share/pixelweave/skill/SKILL.md`（0644）与 `mcp.json`，以及 0.2.0 全部 JSON Schema。`share/pixelweave/selfcheck.py` 覆盖 0.2.0 契约、`draft`、`mesh_warp`、`vector`、`adjust`、`vector_seam`、`warp_distortion` 与 MCP `image` 内容块。

## 本次实测

在复核修复后的构建上：

- **Release `ctest` 36/36 全部通过**（含 0.1.9 逐字节视觉回归、0.2.0 契约与对抗回归、安装包自检）。
- **GCC 15.2.0 ASan + UBSan `ctest` 36/36 全部通过**（`UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1 ASAN_OPTIONS=detect_leaks=0`，35/36 并行通过 + `direct_edit` 单跑 20.06 s 通过，零内存越界或未定义行为）。
- `tools/bench_v20.py`：`observe` 4× ROI P95 59.99 ms；矢量 draft 79.19 ms；`mesh_warp` 75.66 ms；三步混合 77.37 ms。0.1.9 基线为 191.1 ms，见 `plans/v0.2.0/evidence/baseline-v19.json`。
- 真实 1752×2336 手掌照片（`repair` + 3×`mesh_warp` + `vector` + `adjust`，6 步）：draft 8.1 s、prepare 24.1 s、commit 2.7 s、峰值 RSS 1293 MiB，`audit` 通过并交付 27.9 MB 单覆盖 SVG，见 `plans/v0.2.0/evidence/flagship-hand-peace.json`。
- 安装后运行 `share/pixelweave/selfcheck.py` 覆盖 `mesh_warp` / `vector` / `adjust` / MCP `image` 全项 `passed 0.2.0`；保留的 `0.1.9` 安装目录自检 `passed 0.1.9`。

## 未完成项

- 手比耶成品的 400% 视觉复核**不通过**：流水线、计时、内存三项达标，但画面质量仍需结合视觉草稿反馈重新构思矢量与形变。
- 柴犬与狮身人面像两件 0.1.9 回归的原始素材不在本机，未重跑；对应行为由 `visual_v19` 逐字节回归与 0.1.9 安装包自检间接覆盖。
- 浏览器渐进加载“零旧帧”负对照本次未执行（Class A `redacted` 3 次反事实隐私证明已由 `direct_acceptance`、`privacy` 与 `direct_v2_contract` 0.2.0 组合用例验证）。
- 所有计时都是单次本机观测，不含人工审阅时间，也不构成对其他硬件的承诺。

逐门证据见 [`plans/v0.2.0/evidence/gates.json`](plans/v0.2.0/evidence/gates.json)：10 门中 8 门为 `verified`、1 门 `partial`（V2-G06）、1 门 `failed`（V2-G08），限制逐条列在同名文件的 `limitations` 里。

## 复验

在归档发布目录运行 `sha256sum -c SHA256SUMS`，核对源码包、Linux 运行包、`materials.json` 与 `verification.json`。在解压后的源码目录：

```sh
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --parallel 2
ctest --test-dir build -j2 --output-on-failure
python3 tools/bench_v20.py build/pixelweave
```
