# 像素级 SVG 编辑

> **0.1.9 直接编辑入口（推荐，Agent 唯一写操作）：** 新建项目与 Agent 接入应使用结构化直接编辑命令 `pixelweave edit REQUEST.json [--root DIR] [--deliver FILE]`（协议 `pixelweave/direct-edit/0.1-draft.1`，见 [0.1.9 整改方案](plans/v0.1.9/03-agent.md) 与 [契约清单](../schema/manifest-direct-edit-0.1-draft.1.json)）。每次修改直接切除并重写原文档的真实几何（A 类格点或 B 类原生曲线），交付给用户的 SVG 零隐藏历史，撤销通过独立私有工程 `pixelweave direct undo/restore/pack` 完成。
>
> 下文的 `--overlay` / `--replace` / `--flatten` 语法属于已隔离的旧版兼容 CLI，不出现在 0.1.9 Agent 工具列表（`serve --protocol direct-edit|mcp`）中。

## 旧版兼容 CLI（已隔离）

`edit ... --overlay ...` 将一个图层叠加到当前画布，`undo` 撤销最近的一层。每次操作输出一个独立文件。适合兼容已有脚本，新项目请使用 `pixelweave direct import` 与 `pixelweave edit REQUEST.json`。

## 选一种编辑方式

**叠加**适合配件或阴影。素材的透明区域透出底图。白色蒙版区域允许编辑，黑色或透明区域保护底图，灰色产生部分覆盖。蒙版的宽高必须等于最终画布。

```sh
pixelweave edit base.svg --overlay accessory.svg --at 110 40 --rotate 3.5 \
  --scale 0.8 --opacity 0.95 --mask allowed.svg --name accessory out.svgz
```

**矩形替换**适合像素补丁。下面的补丁从坐标 (12, 18) 开始，恰好覆盖 32 × 24 的区域。程序先裁去底图对应区域，再叠加素材。透明像素会清空旧内容。素材小于选区或放在选区外时，未覆盖的选区部分也会变透明。

```sh
pixelweave edit base.svg --overlay patch.png --at 12 18 \
  --replace --region 12 18 32 24 patched.svg
pixelweave undo patched.svg restored.svg
```

PNG 按 exact 模式转成纯矢量路径。原尺寸、整数平移、不旋转、不调透明度且不用蒙版时，额外将独立图层的每个选区像素与解码 PNG 的预乘 RGBA 比较。替换模式再核对合成后的选区与图层完全相同。缩放、旋转和亚像素放置会引入采样差异。

| 选项 | 含义 |
|---|---|
| `--overlay FILE` | 必填。SVG、SVGZ 或扩展名为 .png 的补丁 |
| `--at X Y` | 素材原点在输出画布的位置，默认 (0, 0) |
| `--scale S`、`--rotate A` | 绕素材原点先等比缩放再旋转，角度单位为度，最后平移。数值输出保留至多五位小数 |
| `--opacity A` | 图层整体透明度系数，范围 0 到 1。普通叠加拒绝完全不可见的图层 |
| `--region X Y W H` | 最终画布内的整数矩形，左上包含，右下不包含。默认整张画布 |
| `--mask FILE` | 输出坐标下的 SVG 亮度蒙版，与矩形选区取交集 |
| `--pad-top N` | 在上方增加 N 行透明像素，底图向下整数平移 N 行 |
| `--replace` | 明确清空整个矩形后填入素材。须指定选区，不能同时使用蒙版或扩画布 |
| `--flatten` | 按目标尺寸合成再编码。默认仍在 desc 保留完整压缩原件。对外交付使用独立的 [export 与 audit](delivery.md) |
| `--history pixel-delta` | 配合 `--flatten`，在末尾 metadata 中保存发生变化的渲染样本差分及画布位移。撤销承诺原尺寸的渲染画面 |
| `--history xml-delta` | 配合 `--flatten`，用复制及插入指令恢复旧 XML 字节。差分过大时拒绝，显式加 `--allow-snapshot` 允许完整快照 |
| `--history-depth N` | 局部撤销最多保留 1 至 100 步，默认 100。像素模式可截断最早记录，文档模式需要足够空间复原上次全部历史 |
| `--undo-out FILE` | 需配合 `--flatten`。将可撤销底图独立写入 `.svg`/`.svgz` 旁路文件，渲染用 SVG 仅保留摘要头；撤销时用 `undo --undo-from FILE` |
| `--no-undo` | 需配合 `--flatten`。输出纯渲染展平 SVG，不写入撤销数据 |
| `--name ID` | 1 至 48 个英文字母、数字、下划线或短横线，写入带命名空间前缀的图层 ID |
| `--preserve-outside` | 默认始终执行。保留该开关方便在命令里显式表达意图 |
| `--output FILE`、`--force` | 可用输出位置参数代替前者。后者允许原子替换已有普通文件，禁止覆盖输入 |

## 旁路恢复

旧版 `--undo-out` 的主文件和旁路可以放在不同目录。程序先保存带校验的私有事务日志和旧旁路备份，再提交旁路和主文件。两次移动之间存在短暂可见窗口。若进程异常中断，在原位置使用同一对路径执行 `pixelweave recover edited.svg --undo-out original.svgz`。主文件已经提交时核对两份文件，否则恢复旧旁路。遇到其他程序修改过的文件会停止，保留日志。请保管日志，其中可能包含完整原件。需要整套原子发布时使用工程的目录导出。

## 随单个 SVG 携带私有历史

```sh
pixelweave edit base.svg --overlay patch.png --at 12 18 --flatten --history pixel-delta local.svg
pixelweave undo local.svg --require-level pixel recovered.svg
pixelweave export local.svg --output public.svg
```

每次只撤销最近的一步。要求逐字节恢复时请指定 `--require-level xml`。对像素历史提出该要求会得到 `UNDO_LEVEL_MISMATCH`。单文件历史可由任何接收者读取。多分支或跨机器原件恢复请使用[私有工程包](projects.md)。

## 两层拉布拉多示例

从项目根目录运行。背景由矢量渐变和散景圆点构成，最下方根据原图顶行颜色过渡。帽子是专为该照片绘制的插画，帽身、帽带、帽檐、宝石、星月和投影分组编辑。第一层只填入新增的 420 行。第二层把帽子限制在头顶范围内，避开眼睛。

```sh
mkdir -p out
build/pixelweave examples/dog.png out/base.svg
build/pixelweave edit out/base.svg --overlay examples/grove.svg \
  --pad-top 420 --region 0 0 1254 420 --name grove out/scene.svg
build/pixelweave edit out/scene.svg --overlay examples/wizard-hat.svg \
  --region 250 0 750 548 --name wizard out/portrait.svg
build/pixelweave undo out/portrait.svg out/without-hat.svg
build/pixelweave undo out/without-hat.svg out/original.svg
cmp out/base.svg out/original.svg
```

## 文件与验证契约

- [svg.cpp](../src/svg.cpp) 接受 Pixelweave 输出和受限的 UTF-8 SVG。需要默认 SVG 命名空间、整数 width 与 height，可带 px。支持几何图元、分组、渐变、蒙版、裁剪、标题和描述。限定本文件内的 url(#id) 引用。新增素材经 libxml2 解析，重命名 ID 和对应引用，避免名称冲突。
- 不接受 XML 声明、注释、DTD、处理指令、样式表、style、文本绘制、use、image、滤镜、脚本或外部链接。请先将第三方素材整理为支持的子集。仅处理可信素材，元素白名单不能限制任意复杂路径的渲染耗时。
- 单边最多 32767，像素总数最多 16,777,216。输入和展开的 SVG 各限 256 MiB，递归检查深度最多 96，叠加过多层会被拒绝。大图会同时占用 XML 树、字符串和多份回渲缓冲区。
- [edit.cpp](../src/edit.cpp) 将底图原文作为连续字节保存在嵌套 SVG 中。文件头 desc 存放字节数与 SHA-256。撤销校验摘要，恢复上一步 SVG 原文。SVGZ 保证解压后的 XML 一致，重新压缩后的字节可能不同。第三方软件重排或优化 XML 可能破坏撤销记录，请保留原输出。摘要用于检测意外改动，不提供身份认证。
- 参考 [SVG 坐标系统](https://www.w3.org/TR/SVG2/coords.html) 与 [CSS Masking](https://www.w3.org/TR/css-masking-1/)。分别以 [librsvg](https://gnome.pages.gitlab.gnome.org/librsvg/Rsvg-2.0/method.Handle.render_document.html) 和 Cairo 回渲底图、独立图层与合成图，有蒙版时额外渲染白色测试面。叠加的可修改像素必须在选区内，且独立图层和蒙版测试面的 alpha 都非零。替换模式允许整个选区变化。扩展区的比较基准为透明黑。任何越界变化都会阻止发布。
- 成功时输出 covered 允许变化的像素数、changed 实际变化像素数、outside_changed 和 bytes。存在变化时 bbox 给出最小包围矩形 x,y,w,h。度量基于最终画布原尺寸的 8 位预乘 RGBA，跨渲染器的抗锯齿与混合可能不同。

## 独立复验

CTest 的 edit 用例只需 Python 标准库。安装 Inkscape、NumPy 和 Pillow 后可运行以下检查，输出目录请用新路径。

```sh
python3 tests/graphics.py build/pixelweave
python3 tests/wizard.py build/pixelweave out/base.svg out/proof
```

前者覆盖全部 256 级透明度的矩形替换与一像素边框。后者生成透明顶部和背景延展两版，对照独立回渲的帽子与原始 RGB 照片，核查覆盖区外及眼睛以下的变化，再逐层撤销并比较原文件。本机 Inkscape 1.4.3 的两版照片区域各有 56,119 个变化像素，帽子与投影以外均为零。
