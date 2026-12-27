# Pixelweave 0.2.0 离线指南

本机 Linux 运行包未签名。先核对可信渠道提供的 SHA-256。校验和可以发现文件损坏，无法证明发行者身份。使用单独的安装目录和新的私有工作目录，保留上一个可用版本。

## 安装与检查

以下命令在 Linux x86-64 的 Bash 中执行。程序依赖宿主机 C++ 运行库、libpng、zlib、libxml2、librsvg、Cairo、libdeflate 和 OpenSSL 的 libcrypto。运行包使用系统提供的动态库。自检、示例和校样使用 Python 3 标准库。没有编译器也可以运行已构建的兼容包。

```sh
pkg=pixelweave-0.2.0-Linux-x86_64
sha256sum -c "$pkg.tar.gz.sha256"
mkdir -p "$HOME/.local/opt"
test ! -e "$HOME/.local/opt/$pkg" && tar -xzf "$pkg.tar.gz" -C "$HOME/.local/opt"
prefix="$HOME/.local/opt/$pkg"
share="$prefix/share/pixelweave"
export PATH="$prefix/bin:$PATH"
source "$prefix/share/bash-completion/completions/pixelweave"
pixelweave --version
python3 "$share/selfcheck.py"
```

若已安装到自选位置，将 `prefix` 改成包含 `bin` 和 `share` 的目录。安装目录的 `share/pixelweave/LICENSE` 与 `README.md` 一并复制，许可见 [MIT](../LICENSE)。从源码编译见 [README](../README.md)。在源码目录运行 `cpack --config build/CPackConfig.cmake -B out` 可从 Release 构建生成本机运行包与校验和。源码包从经审查的提交用 `git archive` 单独生成，避免带入本地工作区。

成功时 JSON 含 `status=passed`、版本、二进制摘要、依赖、四套协议能力和合成测试结果。自检同时核对 0.2.0 契约清单（`manifest-direct-edit-0.2.json` 与三份 Schema 摘要）、随包安装的 `skill/SKILL.md`、`skill/mcp.json`，并通过 `phase=draft` + 内联 `vector` 走通草稿预览、`vector_seam` 诊断与 `committed → published` 单覆盖交付。脚本固定执行同一安装前缀的程序，`executable` 给出实际路径。若 `pathMatches` 为假，查看 `pathExecutable`，修正 PATH 后重试。自检也会对照本地清单、Schema 摘要、工具文件与工作器响应。构建依赖版本见 `build-info.json`。若缺少动态库或摘要不符，在新目录恢复完整安装。

## 跑通一次离线修补

在有写权限的私有目录内执行，以下文件名均为新名字。默认自检会清理临时工程，加 `--example` 才保留。

```sh
python3 "$share/selfcheck.py" --example example
python3 "$share/proof.py" review.html --report 练习 example/choices --request example/repair.json
python3 "$share/proof.py" summary.html --public --report 练习 example
pixelweave audit --request example/delivery.json --input example/public --output recheck
```

- `example/source.png` 是自检生成的 96×96 测试图，含中心遮挡物与两种材质。`repair.json` 的分界线限制跨材质取样。自检只对自己创建的合成样例自动采纳，要求重放与来源核验通过、修改 400 个像素、许可范围外和 Alpha 改动均为零。
- `review.html` 含候选与取样信息，保存在私有目录。打开后可查看标线、诊断和来源。试改标线时，先用 `project show` 读取当前版本，再在工程副本中以当前版本生成新请求。自检结束时示例已采纳，原请求仍指向父版本。
- `example/public` 只含 PNG、SVG、SVGZ 和 `manifest.json`。成套重验须另取可信请求和对应的私有工程。`summary.html` 从 `example/report.json` 提取状态和公开摘要，额外使用你填写的标签。标签不得包含私密信息，摘要页单独存放，不能加入成品目录。摘要页不执行审计。
- `example/private.pwproject` 含原始文件和历史，未加密。自检会解包到 `restored`，核对撤销、原件字节、重做和工作器返回的当前版本。

## 查看直接编辑示例

自检同时生成格点工程 `example/direct_a` 和原生曲线工程 `example/direct_b`。下列命令在运行自检的目录执行。

```sh
pixelweave direct classify example/vector.svg
pixelweave direct history --project example/direct_b
pixelweave direct audit example/vector_clean.svg --project example/direct_b --format svg --precision vector --privacy clean
```

比较 `vector.svg` 与 `vector_clean.svg` 可看到曲线改色。请求文件分别是 `vector_prep.json` 和 `vector_commit.json`。两个请求的基准版本均已提交。新编辑应使用当前版本、最新 epoch 和新的请求 ID。只交付已回读的成品，保留工程及审批信息供私下恢复。

## 选择工作流

已有批准画面时，按[独立导出](delivery.md)指定新文件，使用独立存放的可信参考执行 audit。要保留来源、复核或多轮撤销时，按[私有工程](projects.md)逐步导入、修补、核验和采纳。真实请求必须先复核候选及告警，不能沿用示例的采纳理由。敏感移除使用专门的 `redacted` 过程，证据不完整时停止交付。

Agent 应显式指定 `serve --stdio --root DIR --protocol direct-edit` 或 `--protocol mcp`。直接编辑操作见[协议说明](protocol.md)。不指定协议的旧客户端仍使用 v0.1。诊断草案选择 `--experimental-schema 0.2-draft.1`，工程工作器选择 `--protocol 0.2-draft.2`。安装目录的 `selfcheck.py` 包含 Python 标准库 JSON-RPC 客户端，四套清单和 Schema 与脚本同级。

## 处理失败和回滚

遇到 `STALE_REVISION` 时先查看工程历史并重新确认父版本。遇到 `NO_VALID_DONOR` 时复查分界线、禁采框和供体许可。遇到 `BUDGET_EXCEEDED` 时保留候选供复查，调整允许的诊断预算后重新核验。`OUTPUT_LIMIT` 表示文件超出上限，保留母版，另行明确选择可接受的格式或预算。配对写入中断时按[编辑文档](editing.md)恢复，避免手工拼接旁路文件。

1. 升级前停止写入，用旧版本打包完整工程，记录 `archiveSeal`。另存私有目录快照、原件、审批记录和已发布包。备份存放在安装目录外。
2. 用新版本在空目录解包副本。核对归档摘要、当前版本、分支和原件字节。用原交付请求和相应构建重验公开包。先在副本完成撤销和重做，保持旧安装与快照可用。
3. 如遇不兼容，冻结新写入，单独保存新版本下已确认的画面。切回旧程序，用旧快照恢复到新目录。再核对原件摘要、当前版本与交付包。旧程序拒绝新格式时保留原包，勿删改清单或降级隐私策略。
4. 卸载时移除已配置的 PATH 和补全引用。确认工程、备份和输出均在外部后，只移除本版本专用的安装目录。共享安装前缀需按当次安装清单逐项处理。
