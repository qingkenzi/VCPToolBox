# 源码整理记录（cleanup-001）

- 执行日期：2026-10-31
- 执行范围：旧工作区 `/root/vcptoolkit-refactor` → 正式插件 `/mnt/backup/VCPToolBox/Plugin/VCPToolkit-systemd262`
- 记录目录：`/root/vcptoolkit-archive/cleanup-001`
- 原则：正式插件是唯一工作源码；旧材料只按固定映射提取，不整套复制；不修改工具业务逻辑与测试断言；不重建、不替换现用 native 文件。

## 一、结果摘要

| 项目 | 结果 |
|---|---|
| 依赖/占用审计 | 通过：无进程、服务、定时任务或正式配置依赖旧工作区 |
| 旧工作区完整备份 | 已生成并解包逐文件核对，0 差异 |
| 正式插件整理前备份 | 已生成并解包逐文件核对，0 差异（排除 `state/`、`node_modules/`、`dist/`） |
| 提取文件 | 50 个（9 个固定文件 + 41 篇工作文档），逐字节校验一致 |
| 正式插件业务代码/配置/锁/二进制 | 未修改 |
| 整理前基线 | `check`、273 项常规测试、14 项合同测试全部通过 |
| 新源码交付包 | `dist/VCPToolkit-systemd262-0.1.0-source-cleanup001.tar.gz`（172 文件；空目录解包检查通过） |

## 二、正式插件边界

- 正式源码：`/mnt/backup/VCPToolBox/Plugin/VCPToolkit-systemd262`
- 宿主通过 bind mount 以 `/opt/VCPToolBox/Plugin/VCPToolkit-systemd262` 访问同一物理目录（同 inode）。
- 本次不修改 `VCPToolkit.js`、`plugin-manifest.json`、`package.json`、`package-lock.json`、`config.env`、`native/rg`、`native/vcp-task-helper`，也不清空 `state/`、`node_modules/`。
- 旧工作区的 stage1/stage2/stage3 代码、测试、数据库、依赖目录没有整套迁入正式插件。

## 三、提取的固定文件（9 个）

| 旧工作区来源（相对 `/root/vcptoolkit-refactor`） | 正式插件目标 | SHA-256 |
|---|---|---|
| `stage3/native/task-helper.c` | `native/source-candidates/helper-v2/task-helper.c` | `05834986c789e382b8ea8d230003e4b0209320da41f7501bef9fee06a15ed542` |
| `stage3/native/build-helper.cjs` | `native/source-candidates/helper-v2/build-helper.cjs` | `70a9d8eb24fb9f82072e9841758d1c9d2152cb171a623fdc7ee56ce5ce178241` |
| `stage2/build-env/bin/v2/helper-build.json` | `native/source-candidates/helper-v2/historical-build.json` | `bf569debb0abe48afdb2e261c5883a9bf6e84a8ff1cab8ba2b42e038a93b7cad` |
| `stage3/框架协议.md` | `docs/protocol/框架协议.md` | `736f550b397c46dcf498832fe4a8857f96b08c4443b847c987c264c3fd83b06b` |
| `stage3/CODE-SNAPSHOT-NOTICE.md` | `docs/history/refactor/CODE-SNAPSHOT-NOTICE.md` | 见文件去向清单 |
| `E-9缺陷材料-SQLite原生码映射落空.md` | `docs/reference/refactor-root/E-9缺陷材料-SQLite原生码映射落空.md` | 见文件去向清单 |
| `U5结案-宿主重启后终态不丢.md` | `docs/reference/refactor-root/U5结案-宿主重启后终态不丢.md` | 见文件去向清单 |
| `evidence/b45-live-20261010-005110/summary.md` | `docs/history/refactor/evidence/b45-live-20261010-005110/summary.md` | 见文件去向清单 |
| `evidence/journal-e2e-20261010-003050/summary.md` | `docs/history/refactor/evidence/journal-e2e-20261010-003050/summary.md` | 见文件去向清单 |

逐文件指纹与动作：`/root/vcptoolkit-archive/cleanup-001/inventory/workspace-before.json`、`extract-report.json`。

## 四、工作文档（41 篇）

- 来源：`/root/vcptoolkit-refactor/stage3/work/` 下全部普通 `.md` 文件。
- 目标：`docs/reference/refactor-work/`，保留来源相对路径；本批为平铺文件。
- 未复制同目录的 `.gitignore`、`plugin-manifest.json` 及其他代码文件。
- 未合并正文、未删除看似重复的文档、未自动标记为现行规则。
- 使用边界见 `docs/reference/README.md`。

## 五、helper 候选材料

- 位置：`native/source-candidates/helper-v2/`（源码、构建脚本、历史构建记录、说明）。
- 历史成品 `stage2/build-env/bin/v2/vcp-task-helper` 与现用 `native/vcp-task-helper` SHA-256 一致：
  `361d9d9e0e9e5955cd67866ba5973771ba57b46f58aa752ccedbc6b68c66e82c`。
- `historical-build.json` 未登记源码指纹。
- 本轮未编译、未替换现用 helper，未证明可重建。详见该目录 `README.md`。

## 六、备份与封存

| 产物 | 路径 | SHA-256 |
|---|---|---|
| 完整旧工作区 | `/root/vcptoolkit-archive/cleanup-001/workspace-before.tar.gz` | `4d9819605ecd6c4a431d1f4e28c94f22854907b5c91079846b6127603c811779` |
| 正式插件整理前 | `/root/vcptoolkit-archive/cleanup-001/plugin-before.tar.gz` | `b2d425fc5c440c57acebb4843b19b41adee9236289db24babfdd6e77c61c2562` |

- 旧工作区备份包含隐藏文件、3 个 `.git` 目录与符号链接；备份解包后与整理前清单逐文件比较，0 差异。
- 插件备份排除 `state/`、`node_modules/`、`dist/`；解包后与整理前清单比较，0 差异。
- 摘要文件：`/root/vcptoolkit-archive/cleanup-001/SHA256SUMS`。

> **2026-12-07 现状说明**：`/root/vcptoolkit-archive/` 经本机实查已不存在，且未纳入 `2026-11-19` 插件全量备份包（`vcp-systemd262-full-20261119.tar.zst`）；早期未提取进插件的原件核心结论以 [框架协议.md](protocol/框架协议.md) 修订头与附录 D 为准，本轮提取的 44 篇 `docs/reference/` 参考文档已恢复并保留在仓内。

## 七、验证结果

### 整理前基线（P03）

| 命令 | 退出码 | 结果 | 日志 |
|---|---|---|---|
| `npm run check` | 0 | 23 个必需文件；90 个 JS/CJS、4 个 JSON；配置/哈希/链接通过 | `logs/baseline-check.log` |
| `npm test` | 0 | 273 通过，0 失败，0 跳过 | `logs/baseline-test.log` |
| `npm run test:contract` | 0 | 14 通过，0 失败，0 跳过 | `logs/baseline-contract.log` |

### 整理后验证（P06）

| 命令 | 退出码 | 结果 | 日志 |
|---|---|---|---|
| `npm run check` | 0 | 23 个必需文件；91 个 JS/CJS、5 个 JSON；配置/哈希/链接通过 | `logs/final-check.log` |
| `npm test` | 0 | 273 通过，0 失败，0 跳过 | `logs/final-test.log` |
| `npm run test:contract` | 0 | 14 通过，0 失败，0 跳过 | `logs/final-contract.log` |

与整理前相比，语法检查文件数因新增候选脚本 `build-helper.cjs` 与历史 JSON `historical-build.json` 各增加 1；测试项数不变，无新增失败或跳过。

## 八、交付包

本轮固定包名（位于正式插件 `dist/`）：

- `VCPToolkit-systemd262-0.1.0-source-cleanup001.tar.gz`
- `VCPToolkit-systemd262-0.1.0-source-cleanup001.tar.gz.sha256`

包内容：172 个文件、201 个条目（含 29 个目录），单一顶层目录 `VCPToolkit-systemd262/`。包含 `config.env`、`package-lock.json`、`native/rg`、`native/vcp-task-helper`、helper 源码候选与本次归档文档；排除 `node_modules/`、`state/`、`dist/`。

验证结果：

| 项目 | 结果 |
|---|---|
| 解包目录与正式插件逐文件比较 | 201/201 条目，0 缺失、0 多余、0 差异 |
| 排除目录 | `node_modules/`、`state/`、`dist/` 均不存在 |
| 必需内容 | `config.env`、锁文件、两份现用 native、候选材料、文档均存在 |
| native 权限 | `rg`=755，`vcp-task-helper`=700，均可执行 |
| 解包目录 `npm run check`（未安装依赖） | 退出码 0；91 JS/CJS、5 JSON |
| 归档 SHA-256 | 以 `dist/` 下同名 `.sha256` 为准 |

旧交付包 `VCPToolkit-systemd262-0.1.0-source.tar.gz` 及其 `.sha256` 已移入 `/root/vcptoolkit-archive/cleanup-001/previous-delivery/`；`dist/` 下的 `before-source-cleanup.tar.gz` 与 `verification/` 未移动、未删除。

说明：包内本文件无法记录自身归档的 SHA-256（自引用），请以 `dist/` 下同名 `.sha256` 为准。首次打包后为把最终交付路径写入本记录，重新生成过一次包；首版包与摘要保留在 `/root/vcptoolkit-archive/cleanup-001/package-attempt-1/`，未覆盖任何既有交付包。

## 九、本轮没有做的事

- 没有重建 helper，没有运行 `npm ci` / `npm install` / `npm rebuild`。
- 没有替换现用 `rg`、`vcp-task-helper` 或任何 `.node` 文件。
- 没有重启服务、结束任务或执行真实平台压力测试。
- 没有适配旧测试、重构文档语义或删除旧代码/旧测试。
- 没有清空正式插件的 `state/`、`node_modules/`。
