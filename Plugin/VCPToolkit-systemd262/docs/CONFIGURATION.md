# 配置与运行边界

[返回首页](../README.md)

## 配置来源

宿主 `Plugin.js` 读取插件目录的 `config.env`，按 manifest 的 `configSchema` 合并配置，再传给插件初始化函数。插件级配置优先于同名全局项。业务入口不是一个自动加载 dotenv 的独立 CLI；仅设置 shell 环境变量并直接执行入口文件，不能代替宿主初始化。

本插件的 `config.env` 按本人授权纳入源码交付，不另造一份可能漂移的模板。以下是本次整理保留的有效值：

| 键 | 交付值 | 作用 |
|---|---|---|
| `taskController.enabled` | `true` | 启用新任务管家 |
| `taskController.installId` | `vcp-toolkit-systemd262` | 账本安装身份，不可随意修改 |
| `taskController.unitPrefix` | `vcp-task-` | systemd unit 前缀 |
| `taskController.dataDir` | `state/tasks` | SQLite 账本与锁 |
| `taskController.helperReceiptDir` | `state/task-receipts` | helper 收据目录 |
| `taskController.helperPath` | `native/vcp-task-helper` | 配套 helper |
| `budget.maxBytes` | `224KB` | 单次正文读取字节预算（未配置时静默回退 `50KB`，`budgetSource=default`） |
| `budget.maxLines` | `5540` | 单次正文读取行数预算（未配置时静默回退 `2000` 行，大文件 `pagesNeeded` 会显著膨胀） |
| `taskController.retentionDays` | `7` | 任务记录保留天数（动态接入：计算 `tasks.expires_at`；未设则保底默认 7 天） |
| `taskController.requestRetentionDays` | `30` | 请求墓碑保留天数（动态接入：透传至 `policy.requestRetentionDays`） |
| `taskController.expirySweepIntervalMs` | `3600000` | 到期清扫间隔毫秒（动态接入：驱动 `scheduleExpirySweep` 定时器周期；未设则保底 1 小时） |
| `taskController.cursorSecret` | `<随机 64 位十六进制>` | 游标 HMAC-SHA256 密钥（同时注入 controller 铸造与 reader 解码；未设时按插件目录路径确定性派生，变更并重启仅使重启前未读尽的旧游标失效） |

> **保留与清扫键生效机制（2026-11-28 已接通）**：以上 3 个键已通过 `plugin-manifest.json`（`configSchema`）与 `VCPToolkit.js::createConfiguredTaskController` 统一校验并注入 `policy`。其中 `retentionDays` 动态参与 `tasks.expires_at` 到期时间戳计算，`expirySweepIntervalMs` 动态控制后台垃圾清扫发条节拍，若未配置或填空则安全回退至代码默认值（7 天 / 1 小时）。

相对路径以插件目录为基准解析。初始化将任务后端所需路径转换为绝对路径。不要用进程当前工作目录推断这些配置的落点。

其他公开配置包括 `taskController.memoryMaxBytes`、`taskController.cpuPercent`、`taskController.slice`；类型与说明以 [manifest](../plugin-manifest.json) 为准，具体拒收与资源验证逻辑位于 `runtime/tasks/spec.js`（过渡项 `taskController.legacyShell` 与 `VCPToolkitMapEnabled` 符号地图开关已于 2026-12-02 移除）。

## 原生依赖与 Shell 门禁

- 新任务管家依赖 `fs-ext` 与 `better-sqlite3`。初始化会真实探测依赖，不仅检查包名是否存在。
- 原生依赖不可用时，三个 Shell 工具会关闭执行门并返回 `DEPENDENCY_UNAVAILABLE`；不会静默降级到旧 Shell。
- Shell 门禁为严格的二态（`deterministic` / `gated`）：过渡性 `taskController.legacyShell` 路径已移除；当 `taskController.enabled!==true` 或装配失败时，直接关闭 Shell 执行门并返回 `DEPENDENCY_UNAVAILABLE`，不影响 `ReadFile`、`WriteFile`、`EditFile` 与 `Search`。

ABI 不匹配时，先确认宿主解释器及 `process.versions.modules`，再用同一兼容 Node 运行。不要对正常安装执行 `npm rebuild`；依赖确实未安装时，才在正确解释器下安装。

helper 的平台要求和缺失源码限制见 [原生文件说明](../native/README.md)。

## 状态与迁移

`installId` 是账本身份，已有数据库会核对它；只修改配置而保留旧账本可能导致拒绝打开。生产迁移需要先停止任务入口并按宿主运维流程停止相关进程，确保 SQLite/WAL、收据与身份配置的一致性，再备份迁移。

- 新安装：源码包不附旧 `state/`，由运行时按配置建立新状态。
- 原实例恢复：不要删除、覆盖或从旧源码备份恢复正在使用的账本。
- 同机并行副本：不得直接同时启用相同身份/前缀的副本；先规划隔离的 installId、unitPrefix 与状态路径。

源码包保留私人配置；这不意味着可以把运行账本当成源码，或把高权限工具作为面向不可信用户的沙箱。
