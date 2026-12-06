# 源码交付记录

[返回首页](../README.md)

## 交付边界

- 范围仅为 `Plugin/VCPToolkit-systemd262/`，本人专用；私有 `config.env` 保留在磁盘但不纳入版本控制，源码交付包含脱敏模板 `config.env.example`。
- 形式是 **JS 源码、锁文件、测试、文档、helper 源码与构建链及现有 native 二进制**（`vcp-task-helper` 已于 2026-12-04 补齐可验证源码与构建链；`rg` 仍为随包二进制）。
- 不包含机器运行状态 `state/`、已安装依赖 `node_modules/`、交付产物目录 `dist/`。它们在原工作目录保留，没有作为垃圾删除。
- 不改变插件入口、manifest 身份或工具业务逻辑，不重启宿主，不执行真实平台压力测试。

## 本次整理

1. 以现有 manifest 的 `0.1.0` 为准，对齐 package 与 lockfile 的顶层版本；没有修改依赖版本，也不将整理冒充功能版本升级。包标记为 `private`，防止误发 npm。
2. 将修正执行包、阶段一验收包、改名记录归入 `docs/history/`，原文及冻结测试保持不变。活动源码中的相关导航注释同步新路径。
3. 新增根 README、配置/测试/交付说明、历史索引和原生文件说明。移除配置注释里不可执行的 helper 重建指引，实际配置值不变。
4. 修正 Git 忽略规则：保留个人配置与 native 分发文件；忽略依赖、账本和生成产物。
5. 新增只读 `npm run check` 以及 `npm run test:contract`，归档之后仍可运行阶段一合同。

## 交付产物

插件根目录的 `dist/` 用于存放：

- `VCPToolkit-systemd262-0.1.0-source.tar.gz`：干净交付包，解包有同名插件顶层目录，包含私人配置与两个原生文件。
- `VCPToolkit-systemd262-0.1.0-source.tar.gz.sha256`：交付包摘要。
- `before-source-cleanup.tar.gz`：整理前源码备份（包含当时配置/native/历史材料；不含 state/node_modules）。
- `verification/`：整理前基线、最终检查、回归、历史合同、门禁收集及解包验证日志。

这些是本次生成产物，不递归纳入源码包。`dist/` 内资料建议另行备份；源码包本身不包含本次回退包和机器账本。

手工重建源码包（在插件根目录，先确保 dist 中没有需要保留的同名包）：

```bash
npm run check
mkdir -p dist
# GNU tar；显式白名单，避免把未来新增的私人运行产物意外带入。
tar --transform='s,^,VCPToolkit-systemd262/,' \
  -czf dist/VCPToolkit-systemd262-0.1.0-source.tar.gz \
  .gitignore README.md VCPToolkit.js plugin-manifest.json \
  package.json package-lock.json config.env.example Kernel runtime tools native queries scripts tests docs
(cd dist && sha256sum VCPToolkit-systemd262-0.1.0-source.tar.gz \
  > VCPToolkit-systemd262-0.1.0-source.tar.gz.sha256)
```

首次取用应先验包的 SHA-256，再解包到**空目录**执行 `npm run check`。不要将 npm 的 `npm pack` 当作此源码包的等价替代：npm 默认不收录 `package-lock.json`。

## 验证记录

> 本节数字属于上一轮交付记录，不是 cleanup-001 的结果。最新整理记录、提取清单与最终验证见 [源码整理记录](CLEANUP-REPORT.md)。

本轮（2026-12-06）P0/P1/P2 收口复核：`npm run check` 通过；`npm test` **340/340**；`npm run test:contract` **14/14**；`/tmp` 隔离目录冷安装后三连门禁全部通过。详见 [验证与测试](TESTING.md)。

整理前基线：273 项常规测试通过，0 失败。

| 验证 | 本次结果 | 日志（`dist/verification/` 下） |
|---|---|---|
| 只读交付检查 | 通过；90 个 JS/CJS、4 个 JSON；配置/哈希/链接通过 | `source-check.log` |
| 常规回归 | 273 通过，0 失败，0 跳过 | `final-tests.log` |
| 阶段一合同 | 14 通过，0 失败，0 跳过 | `contract-tests.log` |
| 全量套件收集（清除平台授权变量） | 273 通过，0 失败，12 跳过 | `all-tests.log` |
| 整理前后文件对比 | 原有 109 个文件全部保留，16 个历史文件逐字节归档；实际配置和依赖锁图不变 | `source-comparison.log` |
| 压缩包/空目录验证 | 包成员与工作区字节比对、依赖与状态排除、解包只读检查 | `archive-check.log`、`extracted-check.log` |

`test:all` 中的常规回归项与常规套件重复，不能累加成额外测试；平台跳过不计通过。测试使用宿主同版 Node 24；原生依赖只剩 `better-sqlite3`，锁由 `native/vcp-task-helper lock` 承担。

## 回退与迁移

`dist/before-source-cleanup.tar.gz` 内的条目路径相对插件根目录。回退时先解到隔离目录进行比较，再按需还原；它不包含账本，也不能替代一致性数据库备份。直接覆盖不会自动移除本次新增文件，不能把覆盖解压当成完整回滚。

现有 `state/` 与 `node_modules/` 原地保留；生产状态迁移必须单独停机/隔离并保持 installId、SQLite/WAL 与收据一致。详见 [配置与状态说明](CONFIGURATION.md)。

## 未覆盖事项

- `rg` 上游源码、完整第三方许可/来源证明及 helper 重建纪律：[原生交付边界](../native/README.md)。
- 本次已在 `/tmp` 隔离目录（排除 `node_modules/`、`state/`，隔离 npm cache）用宿主同版 Node 完成冷安装与三连门禁验证；结果见本轮交付记录。
- 本次没有重新验收真实 systemd 262 平台行为。相关套件保留，但未开门执行，不以跳过冒充通过。
