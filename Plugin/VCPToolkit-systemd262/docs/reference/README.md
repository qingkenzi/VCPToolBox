# 旧工作区参考材料

本目录保存 2026-10-31 源码整理（cleanup-001）从旧开发工作区提取的参考文档。所有文件均保留原文、按原文复制，未合并、未改写、未删除看似重复的材料。

## 目录

| 子目录 | 内容 | 来源 |
|---|---|---|
| `refactor-work/` | 41 篇阶段三工作文档（仅 `.md`） | `/root/vcptoolkit-refactor/stage3/work/` |
| `refactor-root/` | 2 篇旧工作区根目录结案/缺陷材料 | `/root/vcptoolkit-refactor/` |

`refactor-work/` 保留来源目录内的相对结构；来源同目录下的 `.js`、`.json` 等代码未复制。

## 使用边界

1. 这些文件来自旧工作区，是 **参考材料**，不等于“全部仍然生效”。
2. 正文中的旧路径、旧命令、旧测试结论只反映当时现场；不得凭其中旧命令覆盖正式代码、配置或测试。
3. 正式源码与当前规则以 `/data/VCPToolBox/Plugin/VCPToolkit-systemd262` 内的活动代码、`docs/ARCHITECTURE-INVARIANTS.md`、`docs/protocol/` 与 `plugin-manifest.json` 为准（原 `/mnt/backup/...` 路径已随 2026-11 目录迁移下线）。
4. 本轮没有对文档做语义重构，也没有判断哪一篇应当废弃；本目录已于 2026-12-07 从 `dee5066e~1` 恢复并加入 `.rgignore` 保持日常 `Search` 检索静音。
5. 原记录指向的 `/root/vcptoolkit-archive/cleanup-001/workspace-before.tar.gz` 经 2026-12-07 实查已不在本机（亦未纳入 `2026-11-19` 插件全量备份包）；早期未提取原件的核心结论以 `docs/protocol/框架协议.md` 修订头与附录 D 为准。

## 文件去向

本机现存逐文件去向清单见 `/root/vcptoolkit-refactor/整理记录/文件去向.csv`（原 `/root/vcptoolkit-archive/cleanup-001/inventory/workspace-before.json` 已不在本机）。
