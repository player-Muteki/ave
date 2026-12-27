# Pixelweave 0.1.9 本机 Linux 发布说明

本次正式版仅面向本机 Linux x86_64，离线使用。运行包依赖本机动态库，未签名。SHA-256 用于核对文件一致性。请保留上一版安装和旧工程快照。

## 范围

- 直接编辑协议沿用 `pixelweave/direct-edit/0.1-draft.1`。Agent 通过 `edit` 准备与提交，宿主单独核准候选。MCP 工具列表只注册这一个视觉写操作。
- A 类为单覆盖格点。B 类支持可判型的原生矢量子集。抗锯齿边缘的预览按 8 位反预乘后存入母版，保留曲线本身。B 类不签发 `redacted` 证明。
- C 类应按判型结果迁移或停止。迁移时保留原件。需要派生画面时须显式授权。旧 CLI 兼容接口仍可供旧脚本使用。
- 成品只交付指定输出。历史、原件、标注和撤销所需信息留在私有工程。请复核实际保存的文件，尤其关注遮挡关系、接触边界、光照和纹理连贯性。
- 本次未做独立盲评、多人交接、签名及跨平台真机验收。没有对全部外部语料或全部负载完成原方案的重复对照试验。Windows、macOS 和移动平台另验。原[整改方案](plans/v0.1.9/README.md)保留完整目标，证据模板仅供后续验收使用。

## 复验

在发布目录运行 `sha256sum -c SHA256SUMS`，核对源码包、运行包、物料清单与实测记录。运行包检查见[离线指南](offline.md)。在解压后的源码目录运行以下命令，构建依赖见 [README](../README.md)。

```sh
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build --parallel 4
ctest --test-dir build --output-on-failure
python3 tools/bench_v19.py build/pixelweave
```

可另建目录，用 Clang 加 `-DPW_SANITIZE=ON -DPW_PORTABLE_PUBLISH=ON` 验证内存、未定义行为与目录发布回退。连续编辑测试对 1254×1254 合成图的 64×64 局部运行，分别报告准备、提交、合计的时间以及工程增长量。该项计时不含外部交付或人工审阅。

发布目录中的 `verification.json` 记录本次实际执行的项目、构建标识、文件摘要和限制。用户原图、候选图、工程、个人路径和调试日志不进入发行包。
