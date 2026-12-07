# 框架协议（原文归档）

本目录的 `框架协议.md` 由 2026-10-31 源码整理（cleanup-001）从旧工作区 **逐字节复制** 而来：

- 来源：`/root/vcptoolkit-refactor/stage3/框架协议.md`
- 目标：`Plugin/VCPToolkit-systemd262/docs/protocol/框架协议.md`
- 整理前后 SHA-256 一致，正文未改。

## 使用边界

1. 本文件是此次提取的现行协议原文；整理过程没有重新解释、删改或合并正文。
2. **当前正式源码位置是正式插件目录** `/data/VCPToolBox/Plugin/VCPToolkit-systemd262`（2026-11 宿主机目录迁移后生效；历史归档中提及的 `/mnt/backup/VCPToolBox/Plugin/VCPToolkit-systemd262` 与 `/opt/VCPToolBox/Plugin/VCPToolkit-systemd262` 已下线，仅作历史路径参考）。
3. 文档中出现的旧开发路径（如 `/root/vcptoolkit-refactor/stage1-20260920/`、`stage2/`、`stage3/`）是历史施工记录的一部分，**不得被当成新的施工目录**。
4. 不应在旧工作区重新创建第二套源码；原记录指向的 `/root/vcptoolkit-archive/cleanup-001/workspace-before.tar.gz` 经 2026-12-07 实查已不在本机（亦未纳入 `2026-11-19` 插件备份包），早期未提取原件的核心结论以 `框架协议.md` 修订头与附录 D 为准；已提取的 44 篇参考材料（含 `阶段总索引.md`）见 `../reference/`，现行设计不变量与后续演进见 `../ARCHITECTURE-INVARIANTS.md`。

## 校验

```bash
sha256sum docs/protocol/框架协议.md
```

当前 SHA-256：`736f550b397c46dcf498832fe4a8857f96b08c4443b847c987c264c3fd83b06b`
