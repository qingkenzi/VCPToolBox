# helper-v2 源码候选材料说明

本目录是 2026-10-31 源码整理（cleanup-001）从旧开发工作区收回的 **候选材料**，不是本次发布的新构建，也不是已经证明可重现的发布源码。

## 材料来源（原路径）

| 本目录文件 | 旧工作区原路径 | 大小 |
|---|---|---|
| `task-helper.c` | `/root/vcptoolkit-refactor/stage3/native/task-helper.c` | 62032 字节 |
| `build-helper.cjs` | `/root/vcptoolkit-refactor/stage3/native/build-helper.cjs` | 3601 字节 |
| `historical-build.json` | `/root/vcptoolkit-refactor/stage2/build-env/bin/v2/helper-build.json` | 908 字节 |

旧工作区中另有逐字节相同的副本：

- `/root/vcptoolkit-refactor/stage2/work/native/task-helper.c`（与上表 C 源文件 SHA-256 相同）
- `/root/vcptoolkit-refactor/stage2/work/native/build-helper.cjs`（与上表构建脚本 SHA-256 相同）
- 历史成品：`/root/vcptoolkit-refactor/stage2/build-env/bin/v2/vcp-task-helper`

以上来源均已封存在完整历史备份 `/root/vcptoolkit-archive/cleanup-001/workspace-before.tar.gz` 中。

## 指纹

| 对象 | SHA-256 |
|---|---|
| `task-helper.c` | `05834986c789e382b8ea8d230003e4b0209320da41f7501bef9fee06a15ed542` |
| `build-helper.cjs` | `70a9d8eb24fb9f82072e9841758d1c9d2152cb171a623fdc7ee56ce5ce178241` |
| 历史成品 `vcp-task-helper` | `361d9d9e0e9e5955cd67866ba5973771ba57b46f58aa752ccedbc6b68c66e82c` |
| 现用 `native/vcp-task-helper` | `361d9d9e0e9e5955cd67866ba5973771ba57b46f58aa752ccedbc6b68c66e82c` |

历史成品与现用成品的 SHA-256 一致；这只能证明两个二进制逐字节相同，不能证明本目录源码能重建出该二进制。

## 历史构建记录的限制

`historical-build.json` 记录了编译器、libsystemd 版本、systemd 版本、`ldd`、成品 `binary_sha256` 与构建时间，但 **未登记源码指纹**（没有 `task-helper.c` / `build-helper.cjs` 的 SHA-256）。因此该记录无法单独证明“这份源码对应这个成品”。

本目录的源码与脚本指纹，来自本次整理对旧工作区的只读核对，不来自历史构建记录。

## 本轮没有做的事

- 没有编译验证：本轮未运行 `build-helper.cjs`，未调用编译器，未生成任何新 helper。
- 没有替换现用 helper：`native/vcp-task-helper` 保持原文件与权限（mode 700）不变。
- 没有声明可重现构建：本目录材料是 **候选**，不是已经证明可重建的发布源码。
- 没有修改工具业务逻辑、协议或测试断言。

## 将来构建的隔离要求

将来若尝试重建 helper：

1. 只能把输出写到隔离目录（例如插件外的临时构建目录），不得直接输出到正式 `native/`。
2. 必须先固定并记录源码、脚本、编译器、libsystemd、systemd 的版本与指纹。
3. 必须先在隔离环境比较新旧二进制的协议行为、收据/日志结果与真实平台生命周期。
4. 通过验证前，不得用新产物替换现用 `native/vcp-task-helper`，也不得改写现用哈希侧车来“配合”检查。
