# AVE R0 行为基线与对照套件

本目录冻结 AVE 去宿主化迁移（R0–R5）的行为基线，供原生实现（`packages/`、`services/`、`storage/`、`apps/`）在各阶段做一致性验收，**不进入原生产品发布物**。

## 文件清单

- `fixtures.json`：从旧实现冻结的 196 条契约正/反例 fixture。
- `baseline-spec.json`：机器可读的基线规范，包含：
  - `sourceHashes`：`v1.ts`、`v1.schema.json`、`fixtures.json` SHA-256。
  - `rpcSurface`：63 个 `video.v1.*` 主路由方法、禁用桩、设备通道方法及 `viewer / operator / owner` 授权矩阵。
  - `plannerTools`：17 个受控规划工具、`submit_edit_plan` 终止型工具及禁用能力面。
  - `errorCodes` & `jobStates`：全量错误码与 15 态 Job 状态。
  - `objectEditFsm`：对象编辑六态状态机、转换前置条件、生成闸门与换素材失效规则。
  - `failureRecoveryMatrix`：13 条幂等、并发冲突、断线对账、CAS 校验、崩溃恢复与双库隔离规则。
  - `goldenMediaSpecs`：4 个确定性合成黄金媒体样本规格（25fps CFR、30fps CFR、混合帧率 VFR、双音轨+字幕 MKV）。
- `generate_golden_media.py`：使用 `ffmpeg` 参数数组（`shell=False`）现场生成并校验 4 个黄金媒体样本（输出默认写入 `/tmp/ave-r0-golden`，不入库）。生成器用进程间文件锁（POSIX `fcntl.flock`，Windows 退回 `msvcrt.locking`；`$TMPDIR/ave-r0-golden-media.lock`）串行化——并行测试会各自起一套 libx264，线程耗尽时编码器直接失败；四条命令都带 `-flags +bitexact -fflags +bitexact`，因此同一工具链下重跑字节一致（Matroska 的随机 Segment UID 被去掉），`--verify` 报告里的 `sha256` 可跨运行比对。跨机器或跨 `libx264` 版本不承诺字节相同，`verify_r0_baseline.py` 校验的是流数、帧率、VFR 与全片解码，不 pin 哈希。全套 e2e 会调用这个生成器约 40 次，所以样片只编码一次进 `$TMPDIR/ave-r0-golden-cache`，其余调用直接复制；`manifest.json` 记每个文件的 `sha256`，复用前逐个核对，缓存被截断或改动就重建，`--refresh` 强制重编。首次约 0.9 s（含 `--verify`），之后每次约 0.03 s。
- `verify_r0_baseline.py`：校验 `baseline-spec.json` / `fixtures.json` 与当前 `downstream/paseo/` 一致性，运行 `test_rpc_surface.py`，并在临时目录生成并全解码验证 4 个黄金样本。

## 运行校验

```bash
python3 conformance/r0-baseline/verify_r0_baseline.py
```
