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
3. 正式源码与当前规则以 `/mnt/backup/VCPToolBox/Plugin/VCPToolkit-systemd262` 内的活动代码、`docs/protocol/` 与 `plugin-manifest.json` 为准。
4. 本轮没有对文档做语义重构，也没有判断哪一篇应当废弃；后续如需精简，另开任务。
5. 完整旧工作区（含本目录未复制的代码、测试、日志、数据库与 `.git`）封存在 `/root/vcptoolkit-archive/cleanup-001/workspace-before.tar.gz`。

## 文件去向

逐文件来源、目标与动作见 `/root/vcptoolkit-archive/cleanup-001/inventory/workspace-before.json` 与干净工作区中的 `整理记录/文件去向.csv`。
