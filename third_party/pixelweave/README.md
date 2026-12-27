# Pixelweave 0.4.1

**Pixelweave 0.4.1 是面向 Agent 的单管线严格无损像素 SVG 编辑与验证引擎**（C++20 实现）：原生接收 **PNG / JPG（JPEG）** 以及由本工具转换生成的像素级无损 **SVG / SVGZ**，经统一洁净室安全校验（`svg_safety`）导入 64×64 `SpanIndex` + 16-bit 线性光工作区；所有交付成品均经独立回渲审计（`max_error = 0`、零 `<image>`、零历史、单覆盖无叠绘）。

> **适用范围边界**：本项目仅面向 PNG / JPG 光栅源图及其通过本工具转换得到的像素级无损 SVG/SVGZ（不含任意外部第三方矢量编辑器的复杂 SVG 往返）。

## 核心特性（0.4.1）

- **冻结契约 `pixelweave/direct-edit/0.4`**：
  - 清单与 JSON Schema 见 [manifest-direct-edit-0.4.json](schema/manifest-direct-edit-0.4.json)（同时保留 [0.2.0 兼容清单](schema/manifest-direct-edit-0.2.json)）。
  - `phase: draft | prepare | commit` 三阶段状态机：`draft` 零账本修改、内置生成 400% 左右对照 **`compare-roi.png`**（可选 `preview.includeContext: true` 生成 1× 语境图 `context-1x.png`）；`prepare` 输出候选与 **10 项诊断门禁**（`copy`、`structure`、`light`、`detail`、`contact`、`occlusion`、`material`、`intent`、`vector_seam`、`warp_distortion`）；宿主 `authorize` 后 `commit` 原子发布四件套（`original.png`、`original.svg[z]`、`edited.svg[z]`、`edited.png`），支持幂等重试与防篡改校验。
  - 默认 `output.precision: "srgb8-derived"`（可选 `srgb8-exact` / `native`），正式支持 `output.order: "color" | "bands"` 与 `commit` 阶段 `deliverDir` / `compress` 参数。
- **6 工具 MCP 与 JSON-RPC 2.0 界面**：
  - 唯一项目账本视觉写工具：`edit`（`readOnlyHint: false`）
  - 文件输出格式助手：`convert`、`render`（`readOnlyHint: false`，默认 `force: false` 拒绝静默覆盖已有文件）
  - 严格只读观察与验证：`observe`、`verify`、`audit`（`readOnlyHint: true`；`audit` 同时支持工程审计与独立 `{file, reference}` 审计）
- **原生 PNG / JPG（JPEG）输入与无损纯矢量编码**：
  - 支持原生 `.png`、`.jpg` / `.jpeg`（含 EXIF Orientation 1–8 自动旋正、CMYK/YCCK/RGB/Gray 色彩转换与尺寸/像素安全上限校验）。
  - `Layout::hybrid` 基于逐色/逐组真实字节成本选择最优编码（2D 填充块 + 1px 笔画 + 行/列游程 + Morton 排序），`--order bands` 严格按 128px 水平条带截断不跨带；支持 `--compress` 输出 `.svgz`。
- **线性光高精度造型原语**：
  - 全部创意与几何原语（`mesh_warp` 含 `grid`/`ribbon`/`handles`、`diffusion_curves` 共享多级 Poisson-AMG 求解器、`sculpt`、`texture_transfer`、`pixel_patch`、`vector`、`adjust`、`repair`）统一在线性光空间与 `WorkWindow` 局部 ROI 窗口内求值，严格裁剪在授权写域 $W = \text{bounds} \cap \text{mask} \setminus \text{protect}$ 内。
- **面向 Agent 的反事实物理精修规程**：
  - 随包安装 `share/pixelweave/skill/SKILL.md`（见 [docs/skill/SKILL.md](docs/skill/SKILL.md)）与 [docs/skill/mcp.json](docs/skill/mcp.json)。

## 快速命令总览

### 扁平顶层 CLI

```sh
# 1. PNG / JPG 转无损纯矢量 SVG / SVGZ
build/pixelweave convert input.jpg --mode exact --order bands -o out.svg
build/pixelweave convert input.png --mode spans -o out.svgz

# 2. 创建私有工程、登记蒙版并观察 ROI
build/pixelweave import input.jpg --project proj --name proj
build/pixelweave mask roi_mask.png --project proj --name m1
build/pixelweave observe --project proj --view view.json

# 3. Draft 迭代 -> Prepare 诊断 -> 宿主 Authorize -> Commit 原子交付四件套
build/pixelweave edit draft.json --root . --preview-dir prev
build/pixelweave edit prepare.json --root .
build/pixelweave authorize --project proj --prepared prep-1 --candidate candidate-a \
  --decision-ref dec-1 --reason "visual check passed"
build/pixelweave edit commit.json --root . --deliver-dir bundle [--compress]

# 4. 独立交付包、安全渲染与零误差审计
build/pixelweave deliver-bundle --project proj --output bundle_gz --compress --order bands
build/pixelweave render bundle/edited.svg bundle/check.png
build/pixelweave audit bundle/edited.svg --reference bundle/edited.png

# 5. 常驻 MCP / JSON-RPC 2.0 服务
build/pixelweave serve --stdio --root . --protocol mcp
build/pixelweave serve --stdio --root . --protocol direct-edit
```

其他工程管理命令：`migrate`、`guide`、`show`、`history`、`undo`、`redo`、`branch`、`checkout`、`restore`、`pack`、`unpack`、`gc`（同时兼容 `pixelweave direct <subcommand>` 前缀）。

### 转换模式参考

| 需求 | 参数 | 输出特点 |
|---|---|---|
| 逐像素无损复现（推荐编辑与归档） | `--mode exact` / `--mode spans` | 预乘 RGBA `max_error = 0`；`exact` 自动在 `hybrid`/游程/矩形中选最小字节数，`--order bands` 启用 128px 渐进分带 |
| 允许少量色差以压缩体积 | `--mode gradient --tolerance 8` | 自适应渐变加局部修复，单通道最大误差不超过阈值 |
| 简化为平面色块与曲线轮廓 | `--mode trace --colors 32 --simplify 1` | 矢量色块描摹（后续导入仍经统一无损管线像素化） |

## 构建、安装与自检

需要支持 C++20 的编译器、CMake ≥ 3.20、Ninja、pkg-config、libpng、zlib、libxml2、librsvg ≥ 2.46、Cairo、nlohmann/json；推荐安装 `libjpeg-dev`（Linux 未装头文件时自动通过 `libturbojpeg.so.0` 动态加载）、可选 `libdeflate-dev` 与 OpenSSL Crypto。测试与离线自检需要 Python 3。

在 Debian / Ubuntu 上安装依赖：

```sh
sudo apt-get install g++ cmake ninja-build pkg-config libpng-dev libjpeg-dev libxml2-dev \
  zlib1g-dev libcairo2-dev librsvg2-dev libdeflate-dev nlohmann-json3-dev python3
```

在仓库根目录配置、构建并测试（建议 `--parallel 2` / `-j2` 控制峰值内存）：

```sh
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build --parallel 2
ctest --test-dir build --output-on-failure -j2
```

安装并运行离线端到端自检（验证 0.4 / 0.2 契约清单、6 工具 MCP、PNG/JPG 转换、草稿/提交四件套、渲染、审计与撤销恢复）：

```sh
cmake --install build --prefix "$HOME/.local"
python3 "$HOME/.local/share/pixelweave/selfcheck.py"
```

## 安全与精度边界

- 最大单边 32,767 px，总像素上限 16,777,216 px（约 16 MP）；SVG/SVGZ 强制经过洁净室 `svg_safety` 校验（拦截外部 URL/实体/脚本/内嵌位图/历史元信息/深度 > 96）。
- `exact` / `spans` 无损保证针对原尺寸 8-bit 预乘 RGBA（librsvg + Cairo 独立回渲验证）；16-bit PNG 源图在内部 16-bit 线性工作区保留高精度，`srgb8-exact` / `srgb8-derived` 交付前做显式量化与独立核验。
- `privacy: "redacted"` 启用 3 路反事实字节一致移除证明，并禁止通过 `deliver-bundle` 或 `commit --deliver-dir` 导出包含未脱敏原图的交付包。

## 许可证

Pixelweave 的源码、文档、`schema/` 契约及 `examples/` 自产样例图片均以 [MIT](LICENSE) 许可发布，版权归 player-Muteki 所有。运行期动态链接第三方库各自遵循原始许可：librsvg（LGPL-2.1+）、Cairo（LGPL-2.1 / MPL-1.1）、libpng（libpng-2.0）、libjpeg / libjpeg-turbo（IJG / BSD-3-Clause）、zlib、libxml2（MIT）、nlohmann/json（MIT，构建期头文件）、可选 libdeflate（MIT）与 OpenSSL（Apache-2.0）。
