# 改名交付记录：VCPToolkit-Ubuntu24 → **VCPToolkit-systemd262**

> 生成：2026-10-04 ｜ 授权：主审「同意」（另出干净交付版 + 目录与 manifest 都改 + 文档归档 + 修正 displayName）
> 性质：**已执行并部署生产**。本文随交付版同行（故置于插件根目录）。

---

## §0 交付物

| 项 | 值 |
|---|---|
| **新目录** | `/opt/VCPToolBox/Plugin/VCPToolkit-systemd262` |
| **`manifest.name`** | `VCPToolkit-systemd262` |
| **`commandIdentifier`** | `VCPToolkit-systemd262` |
| **`displayName`** | **VCP 内核 · 7 工具 · systemd 262** |
| **体积** | **8.5M**（原 73M） |

**命名依据（实测）**：本机 `systemd 262`、`Ubuntu 26.04.1 LTS`、内核 `7.0.0-34`。
旧名里的「Ubuntu**24**」与实际不符；新名抓 **systemd 262**（准确）。

---

## §1 交付版内容（**只含运行必需**）

```
VCPToolkit.js          ← entryPoint
runtime/  Kernel/  tools/   ← 代码
node_modules/          ← better-sqlite3 / dbus-next / fs-ext（2.5M）
native/                ← vcp-task-helper + rg（5.3M）
queries/               ← repomap 查询（16K）
plugin-manifest.json  config.env  package.json
阶段一验收包/           ← 生产契约测试（验收标准）
state/                 ← 【插件自建的空库】，非携带
RENAME-RECORD.md       ← 本文
```

**按主裁【不带】**：`state/`（旧历史，1.8M）、`ts-install/`（构建残留，62M）、86 份过程 `.md`、调试残留。
> 注：`state/` 现存在，是**插件启动时自建的空库**（`tasks` 表 **0 行**），符合"从空开始"。

---

## §2 改了哪些名字（共 6 类）

| # | 位置 | 处数 |
|---|---|---|
| 1 | `plugin-manifest.json` `name` / `commandIdentifier` / 描述示例 | 3 |
| 2 | `plugin-manifest.json` `displayName` | 1（修正为「7 工具 · systemd 262」） |
| 3 | `config.env` 首行注释 | 1 |
| 4 | `package.json` `name` / `description` | 2 |
| 5 | 日志目录硬编码 `tmp/VCPToolkit-Ubuntu24` → `tmp/VCPToolkit-systemd262` | 3（`tools/ShellRun.js`、`tools/ShellRun.archive.js`、`Kernel/output-accumulator.js`） |
| 6 | stage3 测试脚本（随改名更新） | 2 |

**验证**：交付版内**旧名残留 = 0**（`node_modules` 之外）。

---

## §3 旧目录处置

| 项 | 位置 |
|---|---|
| **旧目录（完整、含 `state`）** | `/root/vcptoolkit-refactor/retired-VCPToolkit-Ubuntu24-20261004-111058/`（**964 文件**） |
| **全量备份（改名前的原样）** | `/root/vcptoolkit-refactor/rename-backup-20261004-111005/`（**73M / 964 文件**） |

**为什么移出 `Plugin/`**：宿主扫描 `Plugin/*` 并按 `manifest.name` 去重；**两个目录并存会导致"同一批工具注册两次"或"加载哪个不确定"**。移出后宿主扫不到，**干净**。

---

## §4 验证证据

### 4.1 宿主加载
```
[PluginManager] Loaded manifest: VCP 内核 · 7 工具 · systemd 262 (VCPToolkit-systemd262, Type: hybridservice)
```
- ✅ **新名加载成功**
- ✅ **旧名出现次数 = 0**

### 4.2 生产 e2e（真实宿主 HTTP）
| 场景 | 结果 |
|---|---|
| **新名**调用 ReadFile | ✅ `success`、`protocolVersion:1`、`complete:true` |
| **旧名**调用 | ✅ 正确拒绝（`Plugin "VCPToolkit-Ubuntu24" not found`）⇒ **改名确实生效** |

### 4.3 自动化
- 全量回归 → **396/396 pass, 0 fail**
- 生产契约 → **CONTRACT 14/14 exit=0**

### 4.4 独立冒烟（交付版自包含）
`initialize` → `ReadFile` / `WriteFile` / `Search` → `shutdown` **全部通过**。

---

## §5 ⚠️ 破坏性变更（**必须知悉**）

**`commandIdentifier` 变了** ⇒ 所有**调用方**必须改用新名：

```
旧：tool_name:「始」VCPToolkit-Ubuntu24「末」,
新：tool_name:「始」VCPToolkit-systemd262「末」,
```

**影响**：任何**历史提示词、工作流、外部脚本**里写旧名的地方**将失效**。
**处置**：`ToolConfigs/*.json` 与 `PlaceholderExplorer` 的索引是宿主**自动生成**的，重启后已自动重建；**人工维护的提示词需自行替换**。

---

## §6 遗留 / 注意

1. **旧 `state` 未迁移**（按主裁："不带"）⇒ **旧 handle 不再可查**（291 条历史任务留在退休目录）。
2. **占位目录**：`Plugin/VCPToolkit-Ubuntu24/`（**空目录**，含一份说明）—— 系本会话工具的工作目录需要，**无 manifest ⇒ 宿主不会加载**（已核实 `Plugin.js:885-894`：读 manifest 失败即跳过）。**可随时删除**。
3. **`tools/ShellRun.archive.js`** 也一并改了名（它是历史存档，不在运行路径）。

---

*记录：2026-10-04 ｜ 对象：插件改名与交付版构建 ｜ 状态：已部署生产并验证*
